// Runware -> 方舟 Seedance 协议网关 (单端口 HTTP 服务, 零依赖).
//
// 对外说方舟 Seedance 协议, 内部转成 Runware videoInference.
// 鉴权 (中转模式):
//   1) 客户端用 X-API-Key: <SERVICE_API_KEY> 鉴权 (服务端 env 配置, 不落代码/日志/证据).
//   2) 服务端用 env RUNWARE_API_KEY 转发到上游 (客户端不接触上游 key).
//   3) 兜底: 服务端未配 RUNWARE_API_KEY 时, 允许 BYOK (X-Runware-Key 透传).
// 计费: 服务本身不发任何生成请求; 只有带服务 key 的创建端点才会转发(调用方主动触发).
// 端点:
//   GET  /health
//   POST /v1/preview                          本地纯转换预览(零成本, 不连上游)
//   POST /v1/contents/generations/tasks       创建任务(需 X-API-Key) -> {id}
//   GET  /v1/contents/generations/tasks/:id   查询任务(需 X-API-Key) -> canonical task
//   GET  /v1/tasks/:id                        查询任务别名
//   POST /v1/webhook                          webhook 回调接收(仅记录, 幂等)

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  toRunware, toCreateResponse, fromPollResponse, toErrorEnvelope,
  ConvertReject, RUNWARE_SEEDANCE, MODEL_ALIASES,
} from './convert.mjs';

const PORT = Number(process.env.PORT) || 3000;
const UPSTREAM = 'https://api.runware.ai/v1';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.1.0';

// 服务端持有的密钥 (env 注入, 不落代码/日志/证据).
const SERVICE_API_KEY = String(process.env.SERVICE_API_KEY || '').trim();
const UPSTREAM_KEY = String(process.env.RUNWARE_API_KEY || '').trim();

// 任务台账: id -> { createdAt, clientModelName }. 仅内存; 沙盒重启后客户端仍可用同一 id 查
// (Runware 侧按 taskUUID 保留), 缺失时用默认 ctx, 不编造.
const jobs = new Map();
const webhookLog = new Map();

function nowSec() { return Math.floor(Date.now() / 1000); }

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'X-API-Key, X-Runware-Key, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function json(res, status, obj) {
  cors(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new ConvertReject('InvalidParameter', 'body', '请求体过大(>4MB)');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ConvertReject('invalid_request', '', 'body 不是合法 JSON'); }
}

// 客户端鉴权: X-API-Key 必须等于服务端 SERVICE_API_KEY.
function clientAuth(req) {
  if (!SERVICE_API_KEY)
    return { ok: false, code: 'SERVICE_KEY_UNSET', message: '服务端未配置 SERVICE_API_KEY' };
  const supplied = String(req.headers['x-api-key'] || '').trim();
  if (!supplied) return { ok: false, code: 'MISSING_SERVICE_KEY', message: '缺少 X-API-Key 请求头' };
  if (supplied !== SERVICE_API_KEY) return { ok: false, code: 'INVALID_SERVICE_KEY', message: 'X-API-Key 无效' };
  return { ok: true };
}

function authError(res, a) {
  return json(res, 401, {
    error: { code: 'upstream_authentication_failed', type: 'Unauthorized',
      message: a.message, reason: a.code },
  });
}

// 上游 key: 服务端 env 优先 (中转模式); 未配时回退 BYOK 头 (本地/兼容).
function upstreamKey(req) {
  if (UPSTREAM_KEY) return UPSTREAM_KEY;
  return String(req.headers['x-runware-key'] || '').trim();
}

function httpCodeForError(code) {
  if (code === 'upstream_authentication_failed' || code === 'AccountOverdueError') return 401;
  if (code === 'RateLimitExceeded.EndpointRPMExceeded') return 429;
  if (typeof code === 'string' && code.startsWith('InvalidParameter')) return 400;
  if (code === 'MissingParameter' || code === 'invalid_request') return 400;
  return 500;
}

// 转发到 Runware. key 只从入参来, 不打印、不落盘.
async function callUpstream(tasks, key, timeoutMs = 120000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(tasks),
      signal: ctl.signal,
    });
    let payload;
    try { payload = await r.json(); }
    catch { payload = { data: [], errors: [{ code: 'BAD_JSON', message: `upstream HTTP ${r.status}, 非 JSON 响应` }] }; }
    return { httpStatus: r.status, payload };
  } catch (e) {
    const name = e?.name === 'AbortError' ? 'UpstreamTimeout' : 'UpstreamUnreachable';
    return {
      httpStatus: 502,
      payload: { data: [], errors: [{ code: name, message: String(e?.message ?? e).slice(0, 300) }] },
    };
  } finally {
    clearTimeout(timer);
  }
}

function ctxFor(id, modelHint) {
  const job = jobs.get(id);
  return {
    clientModelName: job?.clientModelName || modelHint || 'seedance-2-5',
    taskUUID: id,
    createdAt: job?.createdAt ?? nowSec(),
    artifactStrict: false,
  };
}

// ---------- 路由 ----------
async function handlePreview(req, res) {
  const body = await readBody(req);
  try {
    const { value, warnings } = toRunware(body);
    // 预览: 注入一个示例 taskUUID, 仅展示, 不提交.
    const preview = { ...value, taskUUID: '<由网关生成的 UUID v4>', deliveryMethod: 'async', includeCost: true };
    return json(res, 200, { ok: true, canonicalEcho: { model: body.model }, runwareTask: preview, warnings });
  } catch (e) {
    if (e instanceof ConvertReject) {
      const err = toErrorEnvelope(e);
      return json(res, httpCodeForError(err.code), { ok: false, error: err });
    }
    throw e;
  }
}

async function handleCreate(req, res) {
  const auth = clientAuth(req);
  if (!auth.ok) return authError(res, auth);
  const key = upstreamKey(req);
  if (!key)
    return json(res, 401, {
      error: { code: 'upstream_authentication_failed', type: 'Unauthorized',
        message: '服务端未配置 RUNWARE_API_KEY，且请求未提供 X-Runware-Key' },
    });

  const body = await readBody(req);
  let converted;
  try {
    converted = toRunware(body);
  } catch (e) {
    if (e instanceof ConvertReject) {
      const err = toErrorEnvelope(e);
      return json(res, httpCodeForError(err.code), { error: err });
    }
    throw e;
  }

  // 二次鉴权: 参数校验通过后再验证 key 非空格式, 防止无 key 探测参数细节.
  if (key.length < 8)
    return json(res, 401, {
      error: { code: 'upstream_authentication_failed', type: 'Unauthorized', message: 'RUNWARE_API_KEY 格式非法' },
    });

  const id = randomUUID();
  const task = {
    ...converted.value,
    taskUUID: id,
    deliveryMethod: 'async',
    includeCost: true,
  };

  jobs.set(id, { createdAt: nowSec(), clientModelName: String(body.model || 'seedance-2-5') });

  const { httpStatus, payload } = await callUpstream([task], key);
  // 上游信封闸门: 必须有 data[]/errors[] 之一; 否则是鉴权/网关错误, 不能当受理成功.
  const hasEnvelope = Array.isArray(payload?.data) || Array.isArray(payload?.errors);
  const upstreamErr = Array.isArray(payload?.errors) ? payload.errors.find((e) => e.taskUUID === id || !e.taskUUID) : undefined;
  if (!hasEnvelope || upstreamErr || httpStatus >= 400) {
    const { mapRunwareError } = await import('./convert.mjs');
    const err = upstreamErr
      ? mapRunwareError(upstreamErr, 'submit', httpStatus)
      : mapRunwareError(
          { code: 'BAD_ENVELOPE', message: payload?.error?.message || payload?.message || `upstream HTTP ${httpStatus}` },
          'submit', httpStatus,
        );
    return json(res, httpCodeForError(err.code), { error: err });
  }
  return json(res, 200, { ...toCreateResponse(id), warnings: converted.warnings });
}

async function handleQuery(req, res, id) {
  const auth = clientAuth(req);
  if (!auth.ok) return authError(res, auth);
  const key = upstreamKey(req);
  if (!key)
    return json(res, 401, {
      error: { code: 'upstream_authentication_failed', type: 'Unauthorized',
        message: '服务端未配置 RUNWARE_API_KEY，且请求未提供 X-Runware-Key' },
    });
  if (!/^[0-9a-f-]{8,}$/i.test(id))
    return json(res, 400, { error: { code: 'InvalidParameter', type: 'BadRequest', message: 'task id 格式非法', param: 'id' } });

  const modelHint = new URL(req.url, 'http://x').searchParams.get('model') || undefined;
  const ctx = ctxFor(id, modelHint);
  const { httpStatus, payload } = await callUpstream([{ taskType: 'getResponse', taskUUID: id }], key);
  if (httpStatus >= 400 && !payload?.data?.length) {
    const e = payload?.errors?.[0];
    if (e) {
      const { mapRunwareError } = await import('./convert.mjs');
      const err = mapRunwareError(e, 'observe', httpStatus);
      return json(res, httpCodeForError(err.code), { error: err });
    }
  }
  const taskObj = fromPollResponse(payload, ctx);
  return json(res, 200, taskObj);
}

function handleWebhook(req, res) {
  // 收到 {data[], errors[]}, 按 id+status 幂等落内存(仅演示). key 不在此端点.
  return (async () => {
    const body = await readBody(req);
    const items = Array.isArray(body?.data) ? body.data : [];
    for (const d of items) {
      if (!d.taskUUID) continue;
      const prev = webhookLog.get(d.taskUUID);
      const status = d.status || 'success';
      if (!prev || prev.status !== 'succeeded') webhookLog.set(d.taskUUID, { status, at: nowSec() });
    }
    return json(res, 200, { ok: true, received: items.length });
  })();
}

async function serveIndex(res) {
  try {
    const html = await readFile(path.join(__dirname, 'index.html'), 'utf8');
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  } catch {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>Runware → Seedance Gateway</h1><p>index.html 缺失</p></body></html>');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return await serveIndex(res);
    if (req.method === 'GET' && p === '/health')
      return json(res, 200, {
        ok: true, version: VERSION, models: Object.keys(MODEL_ALIASES),
        defaultModel: RUNWARE_SEEDANCE, upstream: UPSTREAM,
        auth: 'API_KEY', keyHeader: 'X-API-Key',
        serviceKeyConfigured: Boolean(SERVICE_API_KEY), upstreamKeyConfigured: Boolean(UPSTREAM_KEY),
      });

    // 诊断: 只回布尔值, 绝不回显任何 key 明文或密文.
    if (req.method === 'GET' && p === '/v1/debug')
      return json(res, 200, {
        hasApiKey: Boolean(req.headers['x-api-key']),
        hasXRunwareKey: Boolean(req.headers['x-runware-key']),
        hasAuthorization: Boolean(req.headers['authorization']),
        note: '客户端鉴权用 X-API-Key; 上游 key 由服务端 env 持有',
      });

    // 登录校验: 只需 X-API-Key, 零成本、不连上游. 供控制台进入时探测.
    if (req.method === 'GET' && p === '/v1/verify') {
      const auth = clientAuth(req);
      if (!auth.ok) return authError(res, auth);
      return json(res, 200, { ok: true, authenticated: true });
    }

    if (req.method === 'POST' && p === '/v1/preview') return await handlePreview(req, res);
    if (req.method === 'POST' && p === '/v1/contents/generations/tasks') return await handleCreate(req, res);
    if (req.method === 'POST' && p === '/v1/webhook') return await handleWebhook(req, res);

    const mQuery = p.match(/^\/v1\/contents\/generations\/tasks\/([^/]+)$/);
    const mAlias = p.match(/^\/v1\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && (mQuery || mAlias))
      return await handleQuery(req, res, decodeURIComponent((mQuery || mAlias)[1]));

    return json(res, 404, { error: { code: 'NotFound', type: 'NotFound', message: `未知端点 ${req.method} ${p}` } });
  } catch (e) {
    if (e instanceof ConvertReject) {
      const err = toErrorEnvelope(e);
      return json(res, httpCodeForError(err.code), { error: err });
    }
    return json(res, 500, { error: { code: 'InternalServiceError', type: 'InternalServerError', message: String(e?.message ?? e).slice(0, 300) } });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[runware-video-gateway] v${VERSION} listening on 0.0.0.0:${PORT}`);
  console.log(`  models  : ${Object.keys(MODEL_ALIASES).join(', ')}`);
  console.log(`  default : ${RUNWARE_SEEDANCE}`);
  console.log(`  upstream: ${UPSTREAM}`);
  console.log(`  auth    : API_KEY (service=${SERVICE_API_KEY ? 'set' : 'UNSET'}, upstream=${UPSTREAM_KEY ? 'set' : 'BYOK-fallback'})`);
});
