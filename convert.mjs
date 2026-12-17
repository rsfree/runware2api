// Runware <-> 方舟 Seedance 协议转换层 (纯 JS 版, 供在线服务使用).
// 与 src/convert.ts 行为一致; server/ 用 .mjs 是为了不依赖沙盒的 TS 运行时版本.
// 纪律: 差异只在映射层; 默认值不主动下发; 删除优于留空; usage 不许伪造; 产物闸门必过.

export const RUNWARE_SEEDANCE = 'bytedance:seedance@2.5';

// canonical model 名 → Runware AIR ID. 未命中即拒绝, 不猜、不静默改回默认.
export const MODEL_ALIASES = {
  'seedance-2-5': 'bytedance:seedance@2.5',
  'bytedance:seedance@2.5': 'bytedance:seedance@2.5',
  'minimax-h3-lite': 'minimax:h3@lite',
  'minimax:h3@lite': 'minimax:h3@lite',
  'minimax-h3': 'minimax:h3@0',
  'minimax:h3@0': 'minimax:h3@0',
  // Kling 4.5 Preview: 仅帧图/文生视频, 无参考素材/operation; duration 3-45, 480p|1080p
  'kling-video@4.5-preview': 'klingai:kling-video@4.5-preview',
  'klingai:kling-video@4.5-preview': 'klingai:kling-video@4.5-preview',
  // HappyWan (Wan4.0): 全模态 50/10/10, operation edit|extend|reference; duration 2-45, 480/720/1080
  // 2026-12-17: happywan 改为不支持参考视频(视频生视频/edit/extend) — 上游对视频输入不结算/不可用,
  // 业务要求直接拒掉: videos=0 + operation=false(不再下发 settings.operation).
  'happywan@0': 'alibaba:happywan@0',
  'alibaba:happywan@0': 'alibaba:happywan@0',
};

// 各模型族上限与能力, 按各自官方文档; 不搞一刀切.
// images=参考图上限(不含首帧); videos/audios=参考视频/音频上限; durMin/durMax=时长秒.
const MODEL_LIMITS = {
  seedance: { family: 'seedance', images: 30, videos: 10, audios: 10, durMin: 4, durMax: 30,
              resolutions: ['480p', '720p', '1080p', '4k'], audioSetting: true, operation: true,
              refVideos: true, refAudios: true },
  minimax:  { family: 'minimax', images: 9, videos: 6, audios: 3, durMin: 4, durMax: 15,
              resolutions: ['480p', '768p'], audioSetting: false, operation: false,
              refVideos: true, refAudios: true, strictResolutionFrame: true },
  kling:    { family: 'kling', images: 0, videos: 0, audios: 0, durMin: 3, durMax: 45,
              resolutions: ['480p', '1080p'], audioSetting: false, operation: false,
              refVideos: false, refAudios: false },
  // HappyWan (Wan4.0): 全模态 50图/10音(参考视频 2026-12-17 关闭: videos=0, 不再支持 edit/extend/reference 视频输入)
  happywan: { family: 'happywan', images: 50, videos: 0, audios: 10, durMin: 2, durMax: 45,
              resolutions: ['480p', '720p', '1080p'], audioSetting: false, operation: false,
              refVideos: false, refAudios: true },
};

// AIR ID 前缀 → 族, 显式映射; 不再用 startsWith('minimax:') 的二选一硬编码.
const AIR_FAMILY = {
  'bytedance:seedance@': 'seedance',
  'minimax:': 'minimax',
  'klingai:': 'kling',
  'alibaba:happywan@': 'happywan',
};
function familyOf(air) {
  for (const [prefix, fam] of Object.entries(AIR_FAMILY))
    if (air.startsWith(prefix)) return fam;
  throw new ConvertReject('InvalidParameter.Model', 'model', `无法识别 AIR ID 族: ${air}`);
}

export function resolveModel(name) {
  const key = String(name || '').trim();
  const air = MODEL_ALIASES[key];
  if (!air)
    throw new ConvertReject('InvalidParameter.Model', 'model',
      `未知模型 ${key || '(空)'}; 可选: ${Object.keys(MODEL_ALIASES).join(', ')}`);
  return { air, limits: MODEL_LIMITS[familyOf(air)] };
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

// Runware 对 klingai:kling-video@4.5-preview 的 t2v 只接受这 12 组固定像素对.
// 只有 480p / 1080p 两档, 无 720p; 1080p 非标准值(16:9 是 1888x1072 非 1920x1080).
// 通用 RES_TO_WH 自由缩放算出的 854x480 / 1280x720 / 1920x1080 全部会被上游 400 拒绝.
const KLING_WH = {
  '480p': {
    '21:9': [976, 416], '16:9': [848, 480], '4:3': [720, 544],
    '1:1': [640, 640], '3:4': [544, 720], '9:16': [480, 848],
  },
  '1080p': {
    '21:9': [2176, 928], '16:9': [1888, 1072], '4:3': [1648, 1248],
    '1:1': [1440, 1440], '3:4': [1248, 1648], '9:16': [1072, 1888],
  },
};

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

    if (limits.family === 'kling') {
      // Kling 4.5 尺寸是官方固定白名单, 不是自由缩放: resolution × ratio 直接查表.
      // 无 resolution 时按 480p 查(而非通用的 720p 默认), 避免算出 1280x720 被上游拒.
      const res = req.resolution ?? '480p';
      if (!limits.resolutions.includes(res))
        throw new ConvertReject('InvalidParameter', 'resolution',
          `resolution=${res} 不被 ${model} 支持; 可选: ${limits.resolutions.join(', ')}`);
      const wh = KLING_WH[res][req.ratio];
      if (!wh)
        throw new ConvertReject('InvalidParameter', 'ratio',
          `ratio=${req.ratio} 在 ${model} ${res} 下无对应白名单尺寸; 可选: ${Object.keys(KLING_WH[res]).join(', ')}`);
      [width, height] = wh;
      warnings.push(`kling 白名单: ${res}/${req.ratio} → ${width}x${height} (官方固定像素对, 无有损换算)`);
    } else {
      const res = req.resolution ?? '720p';
      const base = RES_TO_WH[res] ?? RES_TO_WH['720p'];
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
