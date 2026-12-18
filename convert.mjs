// Runware <-> 方舟 Seedance 协议转换层 (纯 JS 版, 供在线服务使用).
// 与 src/convert.ts 行为一致; server/ 用 .mjs 是为了不依赖沙盒的 TS 运行时版本.
// 纪律: 差异只在映射层; 默认值不主动下发; 删除优于留空; usage 不许伪造; 产物闸门必过.

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ===== 模型能力声明: 数据外置 (models.json), 改配置热重载, 不用发版 =====
// 路径优先级: 环境变量 MODELS_CONFIG > 同目录 models.json (容器里是 /app/models.json, 可挂载热改).
const __dir = path.dirname(fileURLToPath(import.meta.url));
export const MODELS_CONFIG_PATH = String(process.env.MODELS_CONFIG || path.join(__dir, 'models.json')).trim();

let _cfg = null; // { path, mtimeMs, loadedAt, aliases, families, models, defaultModel }

function buildConfig(raw, src) {
  const families = {};
  for (const [name, f] of Object.entries(raw.families || {})) {
    for (const k of ['images', 'videos', 'audios', 'durMin', 'durMax', 'resolutions']) {
      if (f[k] === undefined) throw new Error(`${src}: family "${name}" 缺字段 ${k}`);
    }
    if (!Array.isArray(f.resolutions) || !f.resolutions.length)
      throw new Error(`${src}: family "${name}" resolutions 必须是非空数组`);
    families[name] = { ...f, family: name, airPrefixes: f.airPrefixes || [] };
  }
  const aliases = {};
  const models = [];
  for (const m of raw.models || []) {
    const fam = families[m.family];
    if (!fam) throw new Error(`${src}: 模型 ${m.id} 引用未知 family "${m.family}"`);
    if (!fam.airPrefixes.some((p) => m.air.startsWith(p)))
      throw new Error(`${src}: 模型 ${m.id} air=${m.air} 与 family "${m.family}" 的 airPrefixes ${JSON.stringify(fam.airPrefixes)} 不匹配`);
    for (const a of [m.id, ...(m.aliases || [])]) {
      if (aliases[a] && aliases[a] !== m.air)
        throw new Error(`${src}: 别名 "${a}" 冲突 (${aliases[a]} vs ${m.air})`);
      aliases[a] = m.air;
    }
    models.push({ ...m, limits: fam });
  }
  if (!models.length) throw new Error(`${src}: models 为空`);
  const defaultModel = raw.defaultModel || models[0].id;
  if (!models.some((x) => x.id === defaultModel))
    throw new Error(`${src}: defaultModel "${defaultModel}" 不在 models 中`);
  return { aliases, families, models, defaultModel };
}

function loadConfig() {
  let st;
  try { st = statSync(MODELS_CONFIG_PATH); }
  catch (e) { throw new Error(`模型配置读取失败 ${MODELS_CONFIG_PATH}: ${e.message}`); }
  // 热重载: mtime 变了就重新读 (改 models.json 即生效, 不重启容器).
  if (_cfg && _cfg.path === MODELS_CONFIG_PATH && _cfg.mtimeMs === st.mtimeMs) return _cfg;
  let cfg;
  try {
    const raw = JSON.parse(readFileSync(MODELS_CONFIG_PATH, 'utf8'));
    cfg = buildConfig(raw, MODELS_CONFIG_PATH);
  } catch (e) {
    // 热重载遇到坏配置: 保留上一份好配置继续服务, 记下错误 (健康检查可见), 不让一次误编辑打挂服务.
    // 启动时还没有上一份配置 → 直接抛, 拒绝带病启动.
    if (!_cfg) throw e;
    _cfg.lastLoadError = String(e.message || e).slice(0, 300);
    _cfg.lastLoadErrorAt = Math.floor(Date.now() / 1000);
    return _cfg;
  }
  cfg.path = MODELS_CONFIG_PATH;
  cfg.mtimeMs = st.mtimeMs;
  cfg.loadedAt = Math.floor(Date.now() / 1000);
  _cfg = cfg;
  return cfg;
}

/** 启动校验: 立即加载并校验 models.json; 坏配置在此抛错 (server.mjs 在 listen 前调用, 拒绝带病启动). */
export function primeConfig() { return loadConfig(); }

/** 模型配置元信息 (健康检查/日志用). */
export function modelsConfigInfo() {
  const c = loadConfig();
  return { path: c.path, models: c.models.length, families: Object.keys(c.families),
           loadedAt: c.loadedAt, mtimeMs: c.mtimeMs,
           lastLoadError: c.lastLoadError || null, lastLoadErrorAt: c.lastLoadErrorAt || null };
}

/** 默认模型 (canonical 名, 如 seedance-2-5). */
export function getDefaultModel() { return loadConfig().defaultModel; }

/** 全部可用 canonical 别名 (含 AIR ID 直传). */
export function listModelAliases() { return Object.keys(loadConfig().aliases); }

/** 面板用模型目录 (models.json 里 panel !== false 的项, 补上 family 的 limits 字段). */
export function listPanelModels() {
  const c = loadConfig();
  return c.models.filter((m) => m.panel !== false).map((m) => {
    const L = m.limits;
    return {
      key: m.id, name: m.name, air: m.air, media: m.media || 'video',
      resolutions: L.resolutions, durMax: L.durMax,
      images: L.images, videos: L.videos, audios: L.audios,
      audioSetting: Boolean(L.audioSetting), operation: Boolean(L.operation),
      note: m.note || '',
    };
  });
}

export function resolveModel(name) {
  const cfg = loadConfig();
  const key = String(name || '').trim();
  const air = cfg.aliases[key];
  if (!air)
    throw new ConvertReject('InvalidParameter.Model', 'model',
      `未知模型 ${key || '(空)'}; 可选: ${Object.keys(cfg.aliases).join(', ')}`);
  const entry = cfg.models.find((m) => m.air === air);
  if (!entry)
    throw new ConvertReject('InvalidParameter.Model', 'model', `模型 ${key} 的 AIR ${air} 未注册到 models`);
  return { air, limits: entry.limits };
}

const RES_TO_WH = {
  '480p': [854, 480],
  '720p': [1280, 720],
  '768p': [1344, 768],
  '1080p': [1920, 1080],
  '4k': [3840, 2160],
};

const RATIO_TO_WH = {
  '21:9': [21, 9],
  '16:9': [16, 9],
  '4:3': [4, 3],
  '1:1': [1, 1],
  '3:4': [3, 4],
  '9:16': [9, 16],
};

// 固定像素对白名单表已外置到 models.json 的 family.dimsTable (如 kling 的 480p/1080p 尺寸表):
// Runware 对 klingai:kling-video@4.5-preview 的 t2v 只接受固定像素对; 通用自由缩放会被上游 400.

export class ConvertReject extends Error {
  constructor(code, param, message) {
    super(message);
    this.name = 'ConvertReject';
    this.code = code;
    this.param = param;
  }
}

/** 参数双载体归一: 从 text 项尾部剥离 --rs/--rt/--dur 等后缀 (§3.2). */
function foldPromptSuffixes(content, warnings) {
  const suffixMap = {
    '--rs': 'resolution', '--resolution': 'resolution',
    '--rt': 'ratio', '--ratio': 'ratio',
    '--dur': 'duration', '--duration': 'duration',
  };
  return content.map((item) => {
    if (item.type !== 'text') return item;
    let text = item.text;
    const found = [];
    for (;;) {
      const m = text.match(/\s+--([a-z]+)\s+(\S+)\s*$/i);
      if (!m) break;
      const key = `--${m[1].toLowerCase()}`;
      if (!(key in suffixMap)) break;
      found.unshift(`${key} ${m[2]}`);
      text = text.slice(0, m.index);
    }
    if (found.length) warnings.push(`剥离 prompt 后缀并忽略(强校验优先): ${found.join(', ')}`);
    return { type: 'text', text: text.trimEnd() };
  });
}

/** ①+② canonical 请求 → Runware videoInference 任务 (纯函数). */
export function toRunware(req) {
  const warnings = [];

  if (!req || typeof req !== 'object') throw new ConvertReject('invalid_request', '', 'body 不是对象');
  const rawContent = req.content;
  if (!Array.isArray(rawContent) || rawContent.length === 0)
    throw new ConvertReject('MissingParameter', 'content', 'content 缺失或为空');

  const content = foldPromptSuffixes(rawContent, warnings).filter(
    (c) => !(c.type === 'text' && c.text.trim() === ''),
  );
  if (content.length === 0)
    throw new ConvertReject('MissingParameter', 'content', 'content 归一化后为空');

  if (!req.model || !String(req.model).trim())
    throw new ConvertReject('MissingParameter', 'model', 'model 缺失或空白');
  const { air: model, limits } = resolveModel(req.model);

  const hasFrame = content.some(
    (c) => c.type === 'image_url' && (c.role === 'first_frame' || c.role === 'last_frame'),
  );
  const hasRef = content.some(
    (c) => c.type !== 'text' && c.type !== 'draft_task' && typeof c.role === 'string' && c.role.startsWith('reference_'),
  );
  if (hasFrame && hasRef)
    throw new ConvertReject(
      'InvalidParameter.TaskTypeConstraint', 'content[].role', '首帧/首尾帧与全模态参考不可混用',
    );

  const omni = req.omni_reference_task_type;
  if (omni === 'auto') warnings.push('omni=auto → 不下发 settings.operation (由 prompt 判定)');

  // 参考视频 / edit|extend 在 videos=0 的族 (happywan, kling) 一律前置拒绝.
  // 必须在 `edit/extend 必须提供 reference_video` 之前判定, 否则缺视频时会报错成"必须提供 reference_video"误导.
  const hasVideoInput = content.some((c) => c.type === 'video_url');
  if (!limits.videos && (hasVideoInput || omni === 'edit' || omni === 'extend')) {
    const why = omni === 'edit' ? '不支持视频编辑(edit)' : omni === 'extend' ? '不支持视频延展(extend)' : '不支持参考视频(视频生视频)';
    throw new ConvertReject('InvalidParameter', 'content[]',
      `${model} ${why} (${limits.family} videos 上限 0); 可选: text / 首帧(first_frame) / 首尾帧 / 参考图(reference_image) / 参考音频(reference_audio)`);
  }

  if (omni === 'edit' || omni === 'extend') {
    const hasVideo = content.some((c) => c.type === 'video_url');
    if (!hasVideo)
      throw new ConvertReject(
        'InvalidParameter.TaskTypeConstraint', 'omni_reference_task_type', `${omni} 必须提供 reference_video`,
      );
  }

  let positivePrompt = content
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
  if (positivePrompt.length < 2 && !content.some((c) => c.type === 'draft_task')) {
    if (content.some((c) => c.type !== 'text')) {
      positivePrompt = 'animate the provided media';
      warnings.push('canonical 无文本但 Runware positivePrompt 必填 → 补最小占位 prompt (B 级有损)');
    } else {
      throw new ConvertReject('InvalidParameter', 'positivePrompt', 'positivePrompt 长度须 >= 2');
    }
  }

  const inputs = {};
  const images = content.filter((c) => c.type === 'image_url');
  const frameImages = [];
  const referenceImages = [];
  for (const img of images) {
    if (img.role === 'first_frame') frameImages.push({ image: img.image_url.url, frame: 'first' });
    else if (img.role === 'last_frame') frameImages.push({ image: img.image_url.url, frame: 'last' });
    else if (img.role === 'reference_image') referenceImages.push(img.image_url.url);
    else if (img.role === undefined) {
      // 无 role 图: 不支持参考图的族(kling images=0)只能当首帧, 否则清晰 400 无意义.
      if (limits.images === 0) {
        frameImages.push({ image: img.image_url.url, frame: 'first' });
        warnings.push(`${model} 不支持参考图, 无 role 图已按 first_frame 处理`);
      } else {
        referenceImages.push(img.image_url.url);
      }
    }
  }
  if (frameImages.length > 2)
    throw new ConvertReject('InvalidParameter', 'content[].role', 'frameImages 最多 2 张(first/last)');
  if (referenceImages.length > limits.images)
    throw new ConvertReject('InvalidParameter', 'content[]', `referenceImages 上限 ${limits.images} (${model})`);
  if (frameImages.length && referenceImages.length)
    throw new ConvertReject('InvalidParameter.TaskTypeConstraint', 'content[].role', '首帧与参考图不可混用');
  if (frameImages.length) inputs.frameImages = frameImages;
  if (referenceImages.length) inputs.referenceImages = referenceImages;

  const videos = content.filter((c) => c.type === 'video_url');
  if (videos.length > limits.videos)
    throw new ConvertReject('InvalidParameter', 'content[]', `referenceVideos 上限 ${limits.videos} (${model})`);
  if ((omni === 'edit' || omni === 'extend') && videos.length) {
    inputs.video = videos[0].video_url.url;
    if (videos.length > 1) warnings.push('edit/extend 只用第 1 个 reference_video 作为 inputs.video, 其余忽略');
  } else if (videos.length) {
    inputs.referenceVideos = videos.map((v) => v.video_url.url);
  }

  const audios = content.filter((c) => c.type === 'audio_url');
  if (audios.length > limits.audios)
    throw new ConvertReject('InvalidParameter', 'content[]', `referenceAudios 上限 ${limits.audios} (${model})`);
  if (audios.length) inputs.referenceAudios = audios.map((a) => a.audio_url.url);

  const drafts = content.filter((c) => c.type === 'draft_task');
  if (drafts.length) inputs.draftId = drafts[0].draft_task.id;
  if (drafts.length > 1) warnings.push('draft_task 只取第 1 个');

  let width;
  let height;
  if (req.ratio && req.ratio !== 'adaptive' && !hasFrame && !(omni === 'edit' || omni === 'extend')) {
    const ar = RATIO_TO_WH[req.ratio];
    if (!ar) throw new ConvertReject('InvalidParameter', 'ratio', `未知 ratio: ${req.ratio}`);

    if (limits.dimsTable) {
      // 固定像素对白名单 (models.json family.dimsTable), 不是自由缩放: resolution × ratio 直接查表.
      // 无 resolution 时用 family.defaultResolution (kling=480p, 避免拿到 1280x720 被上游拒).
      const res = req.resolution ?? limits.defaultResolution ?? limits.resolutions[0];
      if (!limits.resolutions.includes(res))
        throw new ConvertReject('InvalidParameter', 'resolution',
          `resolution=${res} 不被 ${model} 支持; 可选: ${limits.resolutions.join(', ')}`);
      const wh = limits.dimsTable[res]?.[req.ratio];
      if (!wh)
        throw new ConvertReject('InvalidParameter', 'ratio',
          `ratio=${req.ratio} 在 ${model} ${res} 下无对应白名单尺寸; 可选: ${Object.keys(limits.dimsTable[res] || {}).join(', ')}`);
      [width, height] = wh;
      warnings.push(`${limits.family} 白名单: ${res}/${req.ratio} → ${width}x${height} (官方固定像素对, 无有损换算)`);
    } else {
      const res = req.resolution ?? limits.defaultResolution ?? '720p';
      const base = RES_TO_WH[res] ?? RES_TO_WH[limits.defaultResolution ?? '720p'];
      const scale = Math.min(base[0] / ar[0], base[1] / ar[1]);
      width = Math.round((ar[0] * scale) / 2) * 2;
      height = Math.round((ar[1] * scale) / 2) * 2;
      warnings.push(`canonical ratio=${req.ratio} → Runware width/height=${width}x${height} (有损换算 B 级)`);
    }
  } else if (req.ratio) {
    warnings.push(`ratio=${req.ratio} 在该场景不适用, 已丢弃, 由上游跟随素材比例`);
  }

  let duration;
  if (req.duration !== undefined) {
    if (req.duration === -1) duration = 'auto';
    else if (req.duration < limits.durMin || req.duration > limits.durMax)
      throw new ConvertReject('InvalidParameter', 'duration', `duration 须在 [${limits.durMin},${limits.durMax}] 或 -1 (${model})`);
    else duration = req.duration;
  }

  const settings = {};
  if (req.generate_audio !== undefined) {
    if (limits.audioSetting) settings.audio = req.generate_audio;
    else warnings.push(`generate_audio 在 ${model} 不可映射(原生同步声音无法关闭), 已忽略`);
  }
  if (req.draft !== undefined) {
    if (limits.audioSetting) settings.draft = req.draft;
    else warnings.push(`draft 在 ${model} 不可映射, 已忽略`);
  }
  if (omni === 'edit' || omni === 'extend' || omni === 'reference') {
    if (limits.operation) settings.operation = omni;
    else warnings.push(`omni=${omni} 在 ${model} 无 operation 字段, 已忽略(改用 inputs 参考语义)`);
  }

  const extra = req.runware;
  if (extra && typeof extra === 'object') {
    if (extra.bitrateMode === 'standard' || extra.bitrateMode === 'high')
      settings.bitrateMode = extra.bitrateMode;
    if (extra.safety && typeof extra.safety === 'object')
      warnings.push('safety 配置原样透传给 Runware (canonical 无对应字段)');
  }

  // —— MiniMax 专属 Parameter Dependencies 对齐（官方文档四条硬依赖）——
  // 规则3: 给了 resolution 必须配 frameImages; 纯文生视频不能用 resolution 预设, 只能 width/height.
  // 注意: 这是 h3@lite 专属约束, seedance 不受限(纯文生视频可给 resolution), 必须按模型族限定.
  // 飞哥实测踩坑: content 里无 role 的 image_url 被归到 referenceImages, 带 resolution 直接 400.
  if (limits.strictResolutionFrame && req.resolution && !inputs.frameImages && !hasFrame) {
    // 分辨率合法性先校验: 降级分支绕过了 task 构造处的原校验, 非法值不能静默降级
    if (!limits.resolutions.includes(req.resolution))
      throw new ConvertReject('InvalidParameter', 'resolution',
        `resolution=${req.resolution} 不被 ${model} 支持; 可选: ${limits.resolutions.join(', ')}`);
    const rolelessImage = content.find((c) => c.type === 'image_url' && c.role === undefined);
    if (rolelessImage) {
      // 无 role 的单图默认按首帧处理(图生视频最常见意图), 满足 resolution 依赖
      inputs.frameImages = [{ image: rolelessImage.image_url.url, frame: 'first' }];
      warnings.push('上游依赖规则3: resolution 需配 frameImages, 无 role 图已按 first_frame 处理');
      if (inputs.referenceImages && inputs.referenceImages.length) {
        warnings.push(`上游依赖规则1: frameImages 与 referenceImages 互斥, 丢弃 ${inputs.referenceImages.length} 张参考图`);
        delete inputs.referenceImages;
      }
      if (inputs.referenceVideos) {
        warnings.push('上游依赖规则1: frameImages 与 referenceVideos 互斥, 已丢弃 referenceVideos');
        delete inputs.referenceVideos;
      }
      if (inputs.referenceAudios) {
        warnings.push('上游依赖规则1: frameImages 与 referenceAudios 互斥, 已丢弃 referenceAudios');
        delete inputs.referenceAudios;
      }
      // 规则2: 给了 frameImages 就不能给 width/height, 尺寸由帧图决定
      if (width && height) {
        warnings.push(`上游依赖规则2: frameImages 与 width/height 互斥, 已丢弃 ${width}x${height}`);
        width = undefined;
        height = undefined;
      }
    } else if (referenceImages.length) {
      // 显式 reference_image + resolution → 不能凭空造帧图, 给清晰报错而不是让上游 400
      throw new ConvertReject('InvalidParameter.TaskTypeConstraint', 'resolution',
        'reference_image 模式不支持 resolution(上游要求 resolution 必须配 frameImages); 请改用 width/height 或去掉 resolution');
    } else {
      // 纯文生视频 → resolution 降级为 width/height, 避免上游 400
      const base = RES_TO_WH[req.resolution];
      if (!base)
        throw new ConvertReject('InvalidParameter', 'resolution',
          `resolution=${req.resolution} 无对应尺寸且无法配 frameImages`);
      const ar = req.ratio && req.ratio !== 'adaptive' ? RATIO_TO_WH[req.ratio] : null;
      if (ar) {
        const scale = Math.min(base[0] / ar[0], base[1] / ar[1]);
        width = Math.round((ar[0] * scale) / 2) * 2;
        height = Math.round((ar[1] * scale) / 2) * 2;
      } else {
        // 未指定 ratio → 直接用分辨率标称尺寸, 不按 16:9 二次缩放(768p 应得 1344x768 而非 1344x756)
        width = base[0];
        height = base[1];
      }
      warnings.push(`上游依赖规则3: 纯文生视频不支持 resolution, 已降级为 width/height=${width}x${height}`);
    }
  }

  const task = {
    taskType: 'videoInference',
    taskUUID: '',
    model,
    positivePrompt,
  };
  if (width && height) { task.width = width; task.height = height; }
  else if (req.resolution) {
    if (!limits.resolutions.includes(req.resolution))
      throw new ConvertReject('InvalidParameter', 'resolution',
        `resolution=${req.resolution} 不被 ${model} 支持; 可选: ${limits.resolutions.join(', ')}`);
    task.resolution = req.resolution;
  }
  if (duration !== undefined) task.duration = duration;
  if (Object.keys(inputs).length) task.inputs = inputs;
  if (Object.keys(settings).length) task.settings = settings;
  if (req.callback_url) task.webhookURL = req.callback_url;

  // 方舟标准字段中 Runware 无对应能力者: 忽略并告警, 不硬拒.
  // 网关按方舟协议层会默认注入 watermark 等字段, 硬拒会让正常调用全 400(实测 happywan 踩坑).
  // 与上面 generate_audio/draft/omni 的策略统一: 不支持 → warning, 让请求能走到上游.
  for (const key of ['seed', 'camera_fixed', 'service_tier', 'frames', 'watermark', 'output_format']) {
    if (req[key] !== undefined)
      warnings.push(`canonical 字段 ${key} 在 ${model} 不可映射, 已忽略`);
  }

  return { value: task, warnings };
}

export function toCreateResponse(taskUUID) {
  return { id: taskUUID };
}

const RUNWARE_STATUS_MAP = {
  processing: 'running', queued: 'queued', running: 'running',
  success: 'succeeded', succeeded: 'succeeded', failed: 'failed',
  cancelled: 'cancelled', expired: 'expired',
};

export function normalizeStatus(raw) {
  if (!raw) return { status: 'running', unnormalized: false };
  const hit = RUNWARE_STATUS_MAP[String(raw).toLowerCase()];
  if (hit) return { status: hit, unnormalized: false };
  return { status: 'running', unnormalized: true };
}

export function mapRunwareError(err, phase, httpStatus) {
  const vendor = { vendor: 'runware', code: err.code, message: String(err.message ?? '').slice(0, 500) };
  const msg = String(err.message ?? '').toLowerCase();

  if (phase === 'submit') {
    if (httpStatus === 401 || httpStatus === 403 || /auth|api key|unauthori/.test(msg))
      return { code: 'upstream_authentication_failed', type: 'InternalServerError', message: err.message, upstream: vendor };
    if (httpStatus === 402 || /credit|balance|quota|payment/.test(msg))
      return { code: 'AccountOverdueError', type: 'Forbidden', message: err.message, upstream: vendor };
    if (httpStatus === 429 || /rate.?limit|over.?cap|too many/.test(msg))
      return { code: 'RateLimitExceeded.EndpointRPMExceeded', type: 'TooManyRequests', message: err.message, upstream: vendor };
    if (/sensitive|nsfw|moderat|policy|blocked/.test(msg))
      return { code: 'InputVideoSensitiveContentDetected', type: 'BadRequest', message: err.message, upstream: vendor };
    if (/invalid|missing|must|required|unsupported|out of range/.test(msg))
      return { code: 'InvalidParameter', type: 'BadRequest', message: err.message, param: err.parameter, upstream: vendor };
    return { code: 'InternalServiceError', type: 'InternalServerError', message: err.message, upstream: vendor };
  }

  if (/sensitive|nsfw|moderat|policy|deepfake|privacy/.test(msg))
    return { code: 'OutputVideoSensitiveContentDetected', type: 'BadRequest', message: err.message, upstream: vendor };
  if (/task.?type|constraint|mismatch/.test(msg))
    return { code: 'InvalidParameter.TaskTypeConstraint', type: 'BadRequest', message: err.message, param: err.parameter, upstream: vendor };
  return { code: 'InternalServiceError', type: 'InternalServerError', message: err.message, upstream: vendor };
}

export function toCanonicalTask(item, err, ctx) {
  const now = ctx.now ?? Math.floor(Date.now() / 1000);
  const task = {
    id: ctx.taskUUID,
    model: ctx.clientModelName,
    status: 'running',
    created_at: ctx.createdAt,
    updated_at: now,
  };
  task.output_format = 'mp4';
  task.generate_audio = true;
  task.draft = false;
  task.priority = 0;

  if (err) {
    task.status = 'failed';
    task.error = mapRunwareError(err, 'runtime');
    return task;
  }
  if (!item) {
    task.status = 'running';
    return task;
  }

  const videoUrl = typeof item.videoURL === 'string' ? item.videoURL.trim() || undefined : undefined;
  const hasArtifact = Boolean(videoUrl || item.videoBase64Data || item.videoDataURI);
  const normalized = normalizeStatus(item.status);
  task.status_unnormalized = normalized.unnormalized || undefined;

  if (item.NSFWContent === true) {
    task.status = 'failed';
    task.error = {
      code: 'OutputVideoSensitiveContentDetected', type: 'BadRequest', message: 'Runware 标记 NSFWContent=true',
      upstream: { vendor: 'runware', code: 'NSFWContent', message: 'flagged by upstream' },
    };
    return task;
  }

  if (hasArtifact) {
    task.status = 'succeeded';
    task.content = { video_url: videoUrl ?? null };
    task.artifact_unverified = true;
  } else if (normalized.status === 'succeeded') {
    if (ctx.artifactStrict) {
      task.status = 'failed';
      task.error = {
        code: 'ArtifactMissing', type: 'InternalServerError',
        message: 'Runware 报成功但无 videoURL/base64/dataURI',
      };
    } else {
      task.status = 'running';
    }
  } else {
    task.status = normalized.status;
  }

  task.usage = { completion_tokens: 0, total_tokens: 0, runware_cost_usd: item.cost ?? null };
  if (item.cost === undefined) delete task.usage.runware_cost_usd;
  if (item.outputs && item.outputs.draftId) task.draft_task_id = item.outputs.draftId;
  return task;
}

export function toErrorEnvelope(e) {
  return { code: e.code, type: 'BadRequest', message: e.message, param: e.param || undefined };
}

export function fromPollResponse(resp, ctx) {
  const data = Array.isArray(resp?.data) ? resp.data : [];
  const errors = Array.isArray(resp?.errors) ? resp.errors : [];
  const mine = data.find((d) => d.taskUUID === ctx.taskUUID);
  const myErr = errors.find((e) => e.taskUUID === ctx.taskUUID || !e.taskUUID);
  return toCanonicalTask(mine, myErr, ctx);
}
