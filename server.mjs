// Runware -> 方舟 Seedance 协议网关 (单端口 HTTP 服务, 零依赖).
//
// 对外说方舟 Seedance 协议, 内部转成 Runware videoInference.
// 鉴权 (中转模式):
//   1) 客户端用 Authorization: Bearer <SERVICE_API_KEY> 鉴权 (方舟/OpenAI 标准; 兼容旧 X-API-Key).
//   2) 服务端用 env RUNWARE_API_KEY 转发到上游 (客户端不接触上游 key).
//   3) 兜底: 服务端未配 RUNWARE_API_KEY 时, 允许 BYOK (X-Runware-Key 透传).
// 计费: 服务本身不发任何生成请求; 只有带服务 key 的创建端点才会转发(调用方主动触发).
// 端点:
//   GET  /health
//   POST /v1/preview                          本地纯转换预览(零成本, 不连上游)
//   POST /v1/contents/generations/tasks       创建任务(需 Bearer) -> {id}
//   GET  /v1/contents/generations/tasks/:id   查询任务(需 Bearer) -> canonical task
//   POST /api/v3/contents/generations/tasks   创建任务(方舟原生路径别名, 同上 handler)
//   GET  /api/v3/contents/generations/tasks/:id 查询任务(方舟原生路径别名)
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
// 默认真实上游; UPSTREAM_URL 仅供本地 mock 测试覆盖, 生产 env 不设则为官方地址.
const UPSTREAM = String(process.env.UPSTREAM_URL || 'https://api.runware.ai/v1').trim();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '1.2.0';
const WEB_DIR = path.join(__dirname, 'web');

// 面板展示用的模型元数据(只读). 与 convert.mjs 的 MODEL_ALIASES/MODEL_LIMITS 对齐,
// 手写一份是刻意的: 面板是"宣传面", 改能力矩阵应显式同步, 不静默跟着常量漂移.
const MODEL_CATALOG = [
  { key: 'seedance-2-5', name: 'Seedance 2.5', air: 'bytedance:seedance@2.5',
    media: 'video', resolutions: ['480p', '720p', '1080p', '4k'], durMax: 30,
    images: 30, videos: 10, audios: 10, audioSetting: true, operation: true,
    note: '字节即梦同款；支持首尾帧、全模态参考、可关闭音频' },
  { key: 'minimax-h3-lite', name: 'MiniMax H3 Lite', air: 'minimax:h3@lite',
    media: 'video', resolutions: ['480p', '768p'], durMax: 15,
    images: 9, videos: 6, audios: 3, audioSetting: false, operation: false,
    note: '全模态轻量档；声音同步生成、不可关闭，无 operation 字段' },
  { key: 'minimax-h3', name: 'MiniMax H3', air: 'minimax:h3@0',
    media: 'video', resolutions: ['480p', '768p'], durMax: 15,
    images: 9, videos: 6, audios: 3, audioSetting: false, operation: false,
    note: '全模态标准档；声音同步生成、不可关闭，无 operation 字段' },
];

// 服务端持有的密钥 (env 注入, 不落代码/日志/证据).
const SERVICE_API_KEY = String(process.env.SERVICE_API_KEY || '').trim();
const UPSTREAM_KEY = String(process.env.RUNWARE_API_KEY || '').trim();

// 任务台账: id -> 完整记录(创建时间/真实状态/上游返回原文). 仅内存; 服务重启归零.
// 上游侧按 taskUUID 保留, 本台账缺失时 ctxFor 用默认, 不编造历史.
// 记录结构: { createdAt, updatedAt, clientModelName, status, source, submitUpstream,
//             lastUpstream, lastResult, lastError } —— 上游原文经 scrubSecrets 脱敏后保存.
const jobs = new Map();
const webhookLog = new Map();

// 运行期计数(仅内存, 服务重启归零; 面板据此显示, 绝不伪造历史).
const counters = { submitted: 0, submitFailed: 0, queries: 0, webhooks: 0, startedAt: nowSec() };

function nowSec() { return Math.floor(Date.now() / 1000); }

// 脱敏: 任何已知 key 字面量替换成 ***, 防止上游原文里意外夹带密钥被面板回显.
function scrubSecrets(value) {
  const secrets = [SERVICE_API_KEY, UPSTREAM_KEY].filter((s) => s && s.length >= 6);
  if (!secrets.length) return value;
  let text;
  try { text = JSON.stringify(value); } catch { return '[unserializable]'; }
  for (const s of secrets) text = text.split(s).join('***');
  try { return JSON.parse(text); } catch { return text; }
}

// 更新台账记录(合并写, 自动打 updatedAt). status 用 canonical: queued/running/succeeded/failed/cancelled/expired,
// submit 阶段失败记 'failed'; 'submitted' 仅表示已受理尚未观测, 由首次 poll 立刻推进.
function touchJob(id, patch) {
  const prev = jobs.get(id);
  if (!prev) return;
  jobs.set(id, { ...prev, ...patch, updatedAt: nowSec() });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-API-Key, X-Runware-Key, Content-Type');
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

// 客户端鉴权: Authorization: Bearer <SERVICE_API_KEY> (方舟/OpenAI 标准).
// 兼容裸 Authorization: <key> 与旧 X-API-Key, 让既有调用方平滑过渡; 对外口径统一 Bearer.
function clientAuth(req) {
  if (!SERVICE_API_KEY)
    return { ok: false, code: 'SERVICE_KEY_UNSET', message: '服务端未配置 SERVICE_API_KEY' };
  const authHeader = String(req.headers['authorization'] || '').trim();
  let supplied = '';
  if (authHeader) {
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    supplied = (m ? m[1] : authHeader).trim();
  }
  if (!supplied) supplied = String(req.headers['x-api-key'] || '').trim();
  if (!supplied) return { ok: false, code: 'MISSING_SERVICE_KEY', message: '缺少 Authorization: Bearer <服务KEY> 请求头' };
  if (supplied !== SERVICE_API_KEY) return { ok: false, code: 'INVALID_SERVICE_KEY', message: 'Authorization Bearer 服务KEY 无效' };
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

// 后台刷新单个 job 状态: poll 上游并回写 canonical task + 上游原文. getResponse 不计费.
async function refreshJobOnce(id, key) {
  const ctx = ctxFor(id);
  const { httpStatus, payload } = await callUpstream([{ taskType: 'getResponse', taskUUID: id }], key);
  const taskObj = fromPollResponse(payload, ctx);
  touchJob(id, {
    status: taskObj.status,
    source: 'poll',
    lastUpstream: scrubSecrets({ httpStatus, payload }),
    lastResult: scrubSecrets(taskObj),
    lastError: taskObj.error ? scrubSecrets(taskObj.error) : null,
  });
  return taskObj;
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

  jobs.set(id, {
    createdAt: nowSec(), updatedAt: nowSec(),
    clientModelName: String(body.model || 'seedance-2-5'),
    status: 'submitted', source: 'submit',
    submitUpstream: null, lastUpstream: null, lastResult: null, lastError: null,
  });

  const { httpStatus, payload } = await callUpstream([task], key);
  // 上游信封闸门: 必须有 data[]/errors[] 之一; 否则是鉴权/网关错误, 不能当受理成功.
  const hasEnvelope = Array.isArray(payload?.data) || Array.isArray(payload?.errors);
  const upstreamErr = Array.isArray(payload?.errors) ? payload.errors.find((e) => e.taskUUID === id || !e.taskUUID) : undefined;
  if (!hasEnvelope || upstreamErr || httpStatus >= 400) {
    counters.submitFailed++;
    const { mapRunwareError } = await import('./convert.mjs');
    const err = upstreamErr
      ? mapRunwareError(upstreamErr, 'submit', httpStatus)
      : mapRunwareError(
          { code: 'BAD_ENVELOPE', message: payload?.error?.message || payload?.message || `upstream HTTP ${httpStatus}` },
          'submit', httpStatus,
        );
    touchJob(id, {
      status: 'failed', source: 'submit',
      submitUpstream: scrubSecrets({ httpStatus, payload }),
      lastUpstream: scrubSecrets({ httpStatus, payload }),
      lastError: scrubSecrets(err),
    });
    return json(res, httpCodeForError(err.code), { error: err });
  }
  counters.submitted++;
  touchJob(id, {
    submitUpstream: scrubSecrets({ httpStatus, payload }),
    lastUpstream: scrubSecrets({ httpStatus, payload }),
  });
  // 提交成功后后台主动 poll 一次, 让任务中心立刻显示真实状态而非"已提交"(getResponse 不计费).
  refreshJobOnce(id, key).catch(() => {});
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
  counters.queries++;
  const taskObj = fromPollResponse(payload, ctx);
  touchJob(id, {
    status: taskObj.status,
    source: 'query',
    lastUpstream: scrubSecrets({ httpStatus, payload }),
    lastResult: scrubSecrets(taskObj),
    lastError: taskObj.error ? scrubSecrets(taskObj.error) : null,
  });
  return json(res, 200, taskObj);
}

function handleWebhook(req, res) {
  // 收到 {data[], errors[]}, 按 id+status 幂等落内存(仅演示). key 不在此端点.
  return (async () => {
    const body = await readBody(req);
    const items = Array.isArray(body?.data) ? body.data : [];
    counters.webhooks += items.length;
    for (const d of items) {
      if (!d.taskUUID) continue;
      const prev = webhookLog.get(d.taskUUID);
      const status = d.status || 'success';
      if (!prev || prev.status !== 'succeeded') webhookLog.set(d.taskUUID, { status, at: nowSec() });
      // 同步回写任务台账(webhook 携带的上游原文即当前 item, 脱敏保存).
      const canonical = status === 'success' || status === 'succeeded' ? 'succeeded'
        : status === 'failed' || status === 'error' ? 'failed' : 'running';
      touchJob(d.taskUUID, {
        status: canonical, source: 'webhook',
        lastUpstream: scrubSecrets({ payload: { data: [d] } }),
        lastResult: scrubSecrets({ status: canonical, video_url: d.videoURL || null, raw_status: status }),
        lastError: canonical === 'failed' ? scrubSecrets({ message: d.message || d.error || 'webhook 报失败' }) : null,
      });
    }
    return json(res, 200, { ok: true, received: items.length });
  })();
}

async function serveIndex(res) {
  try {
    const html = await readFile(path.join(WEB_DIR, 'index.html'), 'utf8');
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(html);
  } catch {
    cors(res);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>Runware → Seedance Gateway</h1><p>web/index.html 缺失</p></body></html>');
  }
}

// 面板静态资源: 只放行白名单文件, 防目录穿越.
const ASSET_TYPES = {
  'styles.css': 'text/css; charset=utf-8',
  'app.js': 'application/javascript; charset=utf-8',
};
async function serveAsset(res, name) {
  if (!(name in ASSET_TYPES))
    return json(res, 404, { error: { code: 'NotFound', message: `未知静态资源 ${name}` } });
  try {
    const buf = await readFile(path.join(WEB_DIR, name));
    cors(res);
    res.writeHead(200, { 'Content-Type': ASSET_TYPES[name], 'Cache-Control': 'no-cache' });
    res.end(buf);
  } catch {
    return json(res, 404, { error: { code: 'NotFound', message: `静态资源缺失 ${name}` } });
  }
}

// 面板图标: 内联 SVG, 免鉴权.
function serveFavicon(res) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#4a6ae8"/><path d="M7 21.5l5-11 3.2 7 3.2-7 5 11h-3.2l-1.6-3.8h-2.2l-1.6 3.8H10z" fill="#fff"/><circle cx="25" cy="10" r="2.2" fill="#7de2b8"/></svg>';
  cors(res);
  res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
  res.end(svg);
}

// -------------------------------------------------------- 面板 API (需 Authorization: Bearer)
// 面板统一用 Authorization: Bearer(与 API 同口径), 前端存 localStorage, 每次请求带上.
function panelAuth(req, res) {
  const auth = clientAuth(req);
  if (!auth.ok) { authError(res, auth); return false; }
  return true;
}

function panelOverview() {
  const jobList = [...jobs.values()];
  const byModel = {};
  for (const j of jobList) byModel[j.clientModelName] = (byModel[j.clientModelName] || 0) + 1;
  // 近 7 天趋势: 按 createdAt 落桶(仅内存台账, 服务重启归零).
  const days = [];
  const today = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const label = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const start = Math.floor(d.getTime() / 1000);
    const total = jobList.filter((j) => j.createdAt >= start && j.createdAt < start + 86400).length;
    days.push({ date: label, total });
  }
  return {
    service: {
      version: VERSION,
      uptime: nowSec() - counters.startedAt,
      upstream: UPSTREAM,
      authMode: 'Authorization: Bearer (service-level)',
      serviceKeyConfigured: Boolean(SERVICE_API_KEY),
      upstreamKeyConfigured: Boolean(UPSTREAM_KEY),
      upstreamKeyMode: UPSTREAM_KEY ? '服务端持有' : 'BYOK 回退(客户端 X-Runware-Key)',
    },
    counters: {
      submitted: counters.submitted,
      submitFailed: counters.submitFailed,
      queries: counters.queries,
      webhooks: counters.webhooks,
      trackedJobs: jobs.size,
    },
    models: { count: MODEL_CATALOG.length, source: '本地注册表' },
    trend: days,
    byModel,
    recent: [...jobs.entries()].slice(-8).reverse().map(([id, j]) => ({
      id, model: j.clientModelName,
      created_at: j.createdAt, updated_at: j.updatedAt ?? j.createdAt,
      status: j.status || 'submitted', source: j.source || 'submit',
      has_detail: Boolean(j.submitUpstream || j.lastUpstream || j.lastResult || j.lastError),
      submit_upstream: j.submitUpstream ?? null,
      last_upstream: j.lastUpstream ?? null,
      last_result: j.lastResult ?? null,
      last_error: j.lastError ?? null,
    })),
  };
}

function panelModels() {
  return { models: MODEL_CATALOG, defaultModel: RUNWARE_SEEDANCE, source: '本地注册表 (与 convert.mjs 对齐)' };
}

function panelDocs() {
  return {
    base: '当前服务域名',
    auth: { header: 'Authorization: Bearer', note: '服务级 key (方舟/OpenAI 标准)；上游 Runware key 由服务端 env 持有' },
    endpoints: [
      { method: 'POST', path: '/v1/contents/generations/tasks', auth: true, desc: '创建任务 (计费) → {id}', body: 'canonical 请求 (方舟 Seedance 形态)' },
      { method: 'GET', path: '/v1/contents/generations/tasks/{id}', auth: true, desc: '查询任务 → canonical task', body: '—' },
      { method: 'POST', path: '/api/v3/contents/generations/tasks', auth: true, desc: '创建任务 (方舟原生路径别名, 同上)', body: 'canonical 请求' },
      { method: 'GET', path: '/api/v3/contents/generations/tasks/{id}', auth: true, desc: '查询任务 (方舟原生路径别名)', body: '—' },
      { method: 'POST', path: '/v1/preview', auth: false, desc: '纯转换预览 (零成本, 不连上游)', body: 'canonical 请求' },
      { method: 'POST', path: '/v1/webhook', auth: false, desc: 'webhook 回调接收 (幂等)', body: 'Runware {data[],errors[]}' },
      { method: 'GET', path: '/health', auth: false, desc: '健康检查 + 配置布尔状态', body: '—' },
    ],
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); return res.end(); }

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return await serveIndex(res);
    if (req.method === 'GET' && p === '/favicon.svg') return serveFavicon(res);
    if (req.method === 'GET' && p === '/panel/assets/styles.css') return await serveAsset(res, 'styles.css');
    if (req.method === 'GET' && p === '/panel/assets/app.js') return await serveAsset(res, 'app.js');

    // 面板 API: 统一 Authorization: Bearer 鉴权; /login 用 /v1/verify 同口径探测.
    if (p === '/panel/api/login' && req.method === 'POST') {
      const auth = clientAuth(req);
      if (!auth.ok) return authError(res, auth);
      return json(res, 200, { ok: true, version: VERSION });
    }
    if (req.method === 'GET' && p === '/panel/api/overview') {
      if (!panelAuth(req, res)) return;
      return json(res, 200, panelOverview());
    }
    if (req.method === 'GET' && p === '/panel/api/models') {
      if (!panelAuth(req, res)) return;
      return json(res, 200, panelModels());
    }
    if (req.method === 'GET' && p === '/panel/api/docs') {
      if (!panelAuth(req, res)) return;
      return json(res, 200, panelDocs());
    }
    if (req.method === 'GET' && p === '/panel/api/keys') {
      if (!panelAuth(req, res)) return;
      // 只回布尔与掩码尾 4 位, 绝不回显明文 key.
      const tail = (s) => s ? '••••' + s.slice(-4) : null;
      return json(res, 200, {
        mode: 'service-level',
        serviceKey: tail(SERVICE_API_KEY),
        upstreamKey: tail(UPSTREAM_KEY),
        upstreamMode: UPSTREAM_KEY ? '服务端持有 (env RUNWARE_API_KEY)' : 'BYOK 回退',
        note: '服务 key 用于客户端鉴权；上游 key 不经过客户端。密钥明文只在服务端 .env, 面板永不回显。',
      });
    }

    if (req.method === 'GET' && p === '/health')
      return json(res, 200, {
        ok: true, version: VERSION, models: Object.keys(MODEL_ALIASES),
        defaultModel: RUNWARE_SEEDANCE, upstream: UPSTREAM,
        auth: 'Bearer', keyHeader: 'Authorization',
        serviceKeyConfigured: Boolean(SERVICE_API_KEY), upstreamKeyConfigured: Boolean(UPSTREAM_KEY),
      });

    // 诊断: 只回布尔值, 绝不回显任何 key 明文或密文.
    if (req.method === 'GET' && p === '/v1/debug')
      return json(res, 200, {
        hasApiKey: Boolean(req.headers['x-api-key']),
        hasXRunwareKey: Boolean(req.headers['x-runware-key']),
        hasAuthorization: Boolean(req.headers['authorization']),
        note: '客户端鉴权用 Authorization: Bearer; 上游 key 由服务端 env 持有',
      });

    // 登录校验: 只需 Authorization: Bearer, 零成本、不连上游. 供控制台进入时探测.
    if (req.method === 'GET' && p === '/v1/verify') {
      const auth = clientAuth(req);
      if (!auth.ok) return authError(res, auth);
      return json(res, 200, { ok: true, authenticated: true });
    }

    if (req.method === 'POST' && p === '/v1/preview') return await handlePreview(req, res);
    // 创建/查询: 方舟原生 /api/v3 与通用 /v1 双挂载, 共用同一 handler (对齐 jimeng2api).
    if (req.method === 'POST' && (p === '/v1/contents/generations/tasks' || p === '/api/v3/contents/generations/tasks'))
      return await handleCreate(req, res);
    if (req.method === 'POST' && p === '/v1/webhook') return await handleWebhook(req, res);

    const mQuery = p.match(/^\/(?:v1|api\/v3)\/contents\/generations\/tasks\/([^/]+)$/);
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
  console.log(`  auth    : Bearer (service=${SERVICE_API_KEY ? 'set' : 'UNSET'}, upstream=${UPSTREAM_KEY ? 'set' : 'BYOK-fallback'})`);
});
