/* ============================================================================
   runware2api 控制台
   纯静态、无构建步骤：hash 路由 + 模板字符串渲染 + 事件委托（沿用 jimeng2api 面板语言）。
   数据只来自 /panel/api/*（概览/模型/文档/密钥）与 /v1/*（预览/提交/查询）。
   所有写操作显式提示后果；请求/密钥明文一律不落 localStorage 之外。
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
  const LS_KEY = 'r2a_key';
  const LS_THEME = 'r2a_theme';

  const S = {
    key: '', view: 'overview', loaded: false, busy: false,
    overview: null, models: null, docs: null, keys: null,
    taskId: '', lastResult: null, lastKind: '',
    autoTimer: null,
    playground: { sample: 't2v', body: '' },
  };

  // ------------------------------------------------------------------ 工具
  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const num = (v) => (v == null || v === '') ? '—' : Number(v).toLocaleString('zh-CN');
  const pad = (n) => String(n).padStart(2, '0');

  function fmtTime(ts, withSec = false) {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes()) + (withSec ? ':' + pad(d.getSeconds()) : '');
    return sameDay ? hm : (pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + hm);
  }
  // 任务台账时间: 一律完整年月日时分秒, 不省略日期(飞哥要求).
  function fmtDateTime(ts) {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' '
      + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  // canonical status -> 中文徽章; tone 对应 CSS 语义色.
  const STATUS_META = {
    succeeded: { label: '成功', tone: 'ok' },
    failed: { label: '失败', tone: 'bad' },
    running: { label: '运行中', tone: 'warn' },
    queued: { label: '排队中', tone: 'mute' },
    cancelled: { label: '已取消', tone: 'mute' },
    expired: { label: '已过期', tone: 'mute' },
    submitted: { label: '已提交', tone: 'mute' },
  };
  function statusPill(status) {
    const m = STATUS_META[status] || { label: esc(String(status || '未知')), tone: 'mute' };
    return `<span class="pill ${m.tone}"><span class="dot"></span>${m.label}</span>`;
  }
  function rel(ts) {
    if (!ts) return '—';
    const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  }
  function uptime(s) {
    if (!s && s !== 0) return '—';
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm' + pad(s % 60) + 's';
    return Math.floor(s / 3600) + 'h' + pad(Math.floor(s % 3600 / 60)) + 'm';
  }

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; }, 3600);
    setTimeout(() => el.remove(), 3950);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast('已复制', 'ok'); }
    catch { toast('复制失败，请手动选择', 'bad'); }
  }

  // -------------------------------------------------------------------- API
  // 面板 API 与 v1 API 统一用 Authorization: Bearer(服务级 key).
  async function api(path, opts = {}) {
    const headers = { 'Authorization': 'Bearer ' + S.key };
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, {
      method: opts.method || 'GET', headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      const msg = data && ((data.error && (data.error.message || data.error.code)) || data.message)
        || ('HTTP ' + res.status);
      const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
      err.status = res.status;
      throw err;
    }
    return data;
  }
  // 免鉴权直连(预览/健康检查), 不需要 key.
  async function apiOpen(path, opts = {}) {
    const headers = {};
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, {
      method: opts.method || 'GET', headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { data = { raw: await res.text().catch(() => '') }; }
    return { ok: res.ok, status: res.status, data };
  }

  // ------------------------------------------------------------------- 登录
  function applyTheme() {
    const theme = localStorage.getItem(LS_THEME) || 'dark';
    document.documentElement.dataset.theme = theme;
  }
  function toggleTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(LS_THEME, next);
    document.documentElement.dataset.theme = next;
  }
  function showGate(msg = '') {
    $('#app').hidden = true;
    $('#gate').hidden = false;
    $('#gateErr').textContent = msg;
    setTimeout(() => $('#gateKey').focus(), 30);
  }
  function hideGate() {
    $('#gate').hidden = true;
    $('#app').hidden = false;
  }
  async function login(key) {
    key = (key || '').trim();
    if (!key) { $('#gateErr').textContent = '请输入服务 Key'; return; }
    $('#gateErr').textContent = '';
    try {
      const res = await fetch('/panel/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key },
        body: JSON.stringify({ key }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error((d.error && d.error.message) || '服务 Key 无效');
      }
      S.key = key;
      localStorage.setItem(LS_KEY, key);
      hideGate();
      if (!location.hash) location.hash = '#overview';
      await refresh(true);
      startAuto();
    } catch (e) {
      $('#gateErr').textContent = e.message || '登录失败';
    }
  }
  function logout() {
    localStorage.removeItem(LS_KEY);
    S.key = '';
    stopAuto();
    showGate('');
  }
  function boot() {
    applyTheme();
    const saved = localStorage.getItem(LS_KEY);
    if (saved) login(saved);
    else showGate('');
  }

  // ------------------------------------------------------------------ 路由
  const ROUTES = {
    overview: { title: '概览', sub: '服务、模型与运行状态的实时快照', render: renderOverview },
    tasks: { title: '任务中心', sub: '本进程内存台账；服务重启后归零', render: renderTasks },
    models: { title: '模型与档位', sub: '由本地注册表派生的能力矩阵', render: renderModels },
    playground: { title: '转换预览', sub: '方舟 Seedance 请求 → Runware 任务；零成本、不连上游', render: renderPlayground },
    docs: { title: '接口文档', sub: '对外协议面与鉴权口径', render: renderDocs },
    keys: { title: '访问密钥', sub: '服务级 Key 鉴权；上游 key 由服务端持有', render: renderKeys },
  };
  function currentRoute() {
    const name = (location.hash || '#overview').replace(/^#\/?/, '');
    return ROUTES[name] ? name : 'overview';
  }
  function setChrome() {
    const name = currentRoute();
    const r = ROUTES[name];
    $('#pageTitle').textContent = r.title;
    $('#pageSub').textContent = r.sub;
    $$('.nav-i a').forEach((a) => a.classList.toggle('on', a.dataset.view === name));
    $('#topActions').innerHTML = topActions(name);
  }
  function topActions(name) {
    if (name === 'models') return `<button class="btn" data-act="goto-playground">转换预览</button>`;
    if (name === 'tasks') return `<button class="btn" data-act="goto-playground">新建任务</button>`;
    return '';
  }

  async function refresh(force = false) {
    if (!S.key) return;
    const name = currentRoute();
    if (S.busy && !force) return;
    S.busy = true;
    try {
      if (name === 'overview') {
        S.overview = await api('/panel/api/overview');
        $('#navTaskCount').textContent = S.overview.counters.trackedJobs || '';
        $('#navVersion').textContent = 'v' + (S.overview.service.version || '—');
      } else if (name === 'tasks') {
        S.overview = await api('/panel/api/overview');
        $('#navTaskCount').textContent = S.overview.counters.trackedJobs || '';
      } else if (name === 'models') {
        S.models = await api('/panel/api/models');
      } else if (name === 'docs') {
        S.docs = await api('/panel/api/docs');
      } else if (name === 'keys') {
        S.keys = await api('/panel/api/keys');
      } else if (name === 'playground') {
        if (!S.models) { try { S.models = await api('/panel/api/models'); } catch { S.models = null; } }
      }
      S.loaded = true;
      renderView();
    } catch (e) {
      if (e.status === 401 || e.status === 403) { logout(); return; }
      toast(e.message || '加载失败', 'bad');
    } finally {
      S.busy = false;
    }
  }
  function renderView() {
    ROUTES[currentRoute()].render();
    setChrome();
  }
  function startAuto() {
    stopAuto();
    S.autoTimer = setInterval(() => {
      if (document.hidden) return;
      if (['overview', 'tasks'].includes(currentRoute())) refresh(false);
    }, 6000);
  }
  function stopAuto() {
    if (S.autoTimer) clearInterval(S.autoTimer);
    S.autoTimer = null;
  }

  // --------------------------------------------------------------- 组件
  function stats(items) {
    return `<div class="stats">${items.map((s) => `
      <div class="stat ${s.tone || ''}"><div class="v">${s.value}</div><div class="k">${s.label}</div></div>`).join('')}</div>`;
  }
  function empty(title, sub) {
    return `<div class="empty"><div class="big">${title}</div>${sub || ''}</div>`;
  }
  function areaChart(rows) {
    if (!rows || !rows.length) return empty('暂无趋势数据');
    const w = 640, h = 168, padL = 30, padR = 26, padB = 22, padT = 12;
    const max = Math.max(1, ...rows.map((r) => r.total));
    const stepX = rows.length > 1 ? (w - padL - padR) / (rows.length - 1) : 0;
    const y = (v) => padT + (h - padT - padB) * (1 - v / max);
    const pts = rows.map((r, i) => [padL + i * stepX, y(r.total)]);
    const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
    const area = line + ` L ${pts[pts.length - 1][0].toFixed(1)} ${h - padB} L ${padL} ${h - padB} Z`;
    const grid = [0, 0.5, 1].map((f) => {
      const yy = (padT + (h - padT - padB) * f).toFixed(1);
      return `<line class="grid" x1="${padL}" y1="${yy}" x2="${w - padR}" y2="${yy}"></line>`;
    }).join('');
    return `<svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img">
      ${grid}
      <path class="area" d="${area}"></path>
      <path class="line" d="${line}"></path>
      ${pts.map((p, i) => {
        const anchor = i === 0 ? 'start' : (i === pts.length - 1 ? 'end' : 'middle');
        return `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.6" fill="var(--accent)"></circle>
        <text class="axis" x="${p[0].toFixed(1)}" y="${h - 6}" text-anchor="${anchor}">${rows[i].date}</text>`;
      }).join('')}
    </svg>`;
  }
  function hbars(items) {
    if (!items.length) return empty('暂无数据');
    const max = Math.max(1, ...items.map((x) => Number(x.n) || 0));
    return `<div class="hbars">${items.map((x) => `
      <div class="hbar">
        <span class="label" title="${esc(x.label)}">${esc(x.label)}</span>
        <span class="track"><span class="fill" style="width:${Math.max(2, (Number(x.n) || 0) / max * 100)}%"></span></span>
        <span class="val">${num(x.n)}</span>
      </div>`).join('')}</div>`;
  }
  function methodTag(m) {
    const tone = m === 'POST' ? 'accent' : (m === 'GET' ? 'ok' : 'mute');
    return `<span class="tag ${tone}">${m}</span>`;
  }

  // --------------------------------------------------------------- 概览
  function renderOverview() {
    const d = S.overview;
    if (!d) { $('#view').innerHTML = empty('加载中…'); return; }
    const svc = d.service, c = d.counters;
    const alerts = [];
    if (!svc.upstreamKeyConfigured) alerts.push({ level: 'warn', text: '上游 key 未配置：当前为 BYOK 回退，客户端需带 X-Runware-Key' });
    if (!svc.serviceKeyConfigured) alerts.push({ level: 'bad', text: '服务 Key 未配置：客户端鉴权不可用' });
    const byModel = Object.entries(d.byModel || {}).map(([k, v]) => ({ label: k, n: v }));
    $('#view').innerHTML = `
      ${alerts.length ? `<div class="alertbar ${alerts.some((x) => x.level === 'bad') ? 'bad' : ''}">
        <span class="dot pulse"></span><span class="text">${alerts.map((x) => esc(x.text)).join(' · ')}</span></div>` : ''}
      ${stats([
        { label: '服务版本', value: 'v' + svc.version, tone: 'accent' },
        { label: '可用模型', value: num(d.models.count) },
        { label: '已提交任务', value: num(c.submitted), tone: 'good' },
        { label: '提交失败', value: num(c.submitFailed), tone: c.submitFailed ? 'bad' : '' },
        { label: '查询次数', value: num(c.queries) },
        { label: 'Webhook 回调', value: num(c.webhooks) },
        { label: '台账任务', value: num(c.trackedJobs) },
        { label: '运行时长', value: uptime(svc.uptime) },
      ])}
      <div class="split">
        <div class="box">
          <header><h3>近 7 天任务<span class="hint">本进程内存台账</span></h3>
            <span class="grow"></span><span class="note">${num(d.trend.reduce((s, r) => s + r.total, 0))} 条</span></header>
          <div class="pad">${areaChart(d.trend)}</div>
        </div>
        <div class="box">
          <header><h3>运行状态</h3><span class="grow"></span>
            <span class="pill ok"><span class="dot pulse"></span>网关在线</span></header>
          <div class="pad">
            <dl class="kv">
              <dt>上游</dt><dd>${esc(svc.upstream)}</dd>
              <dt>鉴权</dt><dd>${esc(svc.authMode)}</dd>
              <dt>服务 Key</dt><dd>${svc.serviceKeyConfigured ? '<span class="pos">已配置</span>' : '<span class="neg">未配置</span>'}</dd>
              <dt>上游 Key</dt><dd>${svc.upstreamKeyConfigured ? '<span class="pos">已配置</span>' : '<span class="neg">未配置</span>'}</dd>
              <dt>上游模式</dt><dd>${esc(svc.upstreamKeyMode)}</dd>
              <dt>能力表</dt><dd>${num(d.models.count)} 个模型 · ${esc(d.models.source)}</dd>
            </dl>
            <div class="divider"></div>
            <div class="row">
              <button class="btn xs" data-act="goto-playground">转换预览</button>
              <button class="btn xs" data-act="goto-models">查看模型</button>
              <button class="btn xs" data-act="refresh">刷新</button>
            </div>
          </div>
        </div>
      </div>
      <div class="split">
        <div class="box">
          <header><h3>按模型分布<span class="hint">已提交</span></h3></header>
          <div class="pad">${hbars(byModel)}</div>
        </div>
        <div class="box">
          <header><h3>最近提交</h3><span class="grow"></span>
            <button class="btn xs" data-act="goto-tasks">全部任务</button></header>
          ${d.recent.length ? `<div class="table-wrap"><table class="tbl">
            <thead><tr><th>时间</th><th>模型</th><th>任务 id</th></tr></thead>
            <tbody>${d.recent.map((t) => `<tr>
              <td class="nowrap num">${fmtTime(t.created_at)}</td>
              <td class="nowrap">${esc(t.model)}</td>
              <td><code title="${esc(t.id)}">${esc(t.id.slice(0, 8))}…</code></td>
            </tr>`).join('')}</tbody></table></div>`
            : empty('还没有提交记录', '去「转换预览」构造一条请求。')}
        </div>
      </div>`;
  }

  // --------------------------------------------------------------- 任务中心
  function renderTasks() {
    const d = S.overview;
    if (!d) { $('#view').innerHTML = empty('加载中…'); return; }
    const items = d.recent;
    $('#view').innerHTML = `
      <div class="alertbar"><span class="dot"></span><span class="text">
        任务台账只存在于本进程内存（记录创建时间/真实状态/上游返回原文），服务重启后归零；任务本体在 Runware 侧按 taskUUID 保留。状态由提交后首次轮询、手动查询或 webhook 回写更新。
      </span></div>
      <div class="box">
        <header><h3>提交记录<span class="hint">共 ${num(d.counters.trackedJobs)} 条台账</span></h3>
          <span class="grow"></span><button class="btn xs" data-act="refresh">刷新状态</button>
          <button class="btn xs" data-act="goto-playground">新建任务</button></header>
        ${items.length ? `<div class="table-wrap"><table class="tbl">
          <thead><tr><th>创建时间</th><th>模型</th><th>任务 id</th><th>状态</th><th>来源</th><th></th></tr></thead>
          <tbody>${items.map((t) => {
            const detail = {
              状态: t.status, 来源: t.source,
              创建时间: fmtDateTime(t.created_at), 更新时间: fmtDateTime(t.updated_at),
              提交响应: t.submit_upstream, 最近上游返回: t.last_upstream,
              canonical结果: t.last_result, 错误: t.last_error,
            };
            const detailJson = esc(JSON.stringify(detail, null, 2));
            return `<tr>
            <td class="nowrap num">${fmtDateTime(t.created_at)}</td>
            <td class="nowrap">${esc(t.model)}</td>
            <td><code title="${esc(t.id)}">${esc(t.id.slice(0, 8))}…</code></td>
            <td>${statusPill(t.status)}</td>
            <td class="nowrap"><span class="tag">${esc(t.source || 'submit')}</span></td>
            <td class="nowrap">
              ${t.has_detail ? `<button class="btn xs" data-act="task-detail" data-detail="${detailJson}">详情</button>` : ''}
              <button class="btn xs" data-act="task-query" data-id="${esc(t.id)}">查询</button>
            </td>
          </tr><tr class="detail-row" data-detail-for="${esc(t.id)}" hidden>
            <td colspan="6"><pre class="code" style="max-height:340px">${detailJson}</pre></td>
          </tr>`;
          }).join('')}</tbody></table></div>`
          : empty('还没有提交记录', '在「转换预览」里提交一条真实生成任务后出现（会计费）。')}
      </div>`;
  }

  // --------------------------------------------------------------- 模型
  function renderModels() {
    const d = S.models;
    if (!d) { $('#view').innerHTML = empty('加载中…'); return; }
    $('#view').innerHTML = `
      <div class="box">
        <header><h3>能力表<span class="hint">${esc(d.source)}</span></h3>
          <span class="grow"></span><span class="pill ok"><span class="dot"></span>${d.models.length} 个模型</span></header>
        <div class="table-wrap"><table class="tbl">
          <thead><tr><th>模型</th><th>AIR ID</th><th>分辨率</th><th class="num">时长上限</th>
            <th class="num">图/视/音参考</th><th>音频开关</th><th>operation</th></tr></thead>
          <tbody>${d.models.map((m) => `<tr>
            <td><div class="cell-2"><span class="strong">${esc(m.name)}</span>
              <span class="s"><code>${esc(m.key)}</code>${m.key === d.defaultModel ? ' · 默认' : ''}</span></div></td>
            <td><code class="s">${esc(m.air)}</code></td>
            <td>${m.resolutions.map((r) => `<span class="tag">${esc(r)}</span>`).join(' ')}</td>
            <td class="num">${m.durMax}s</td>
            <td class="num">${m.images}/${m.videos}/${m.audios}</td>
            <td>${m.audioSetting ? '<span class="tag ok">支持</span>' : '<span class="tag mute">同步生成</span>'}</td>
            <td>${m.operation ? '<span class="tag ok">支持</span>' : '<span class="tag mute">无</span>'}</td>
          </tr>`).join('')}</tbody></table></div>
      </div>
      <div class="box">
        <header><h3>模型说明</h3></header>
        <div class="pad">${d.models.map((m) => `
          <div class="hint-card" style="margin-bottom:8px"><b>${esc(m.name)}</b> — ${esc(m.note)}</div>
        `).join('')}</div>
      </div>`;
  }

  // --------------------------------------------------------------- 转换预览
  const SAMPLES = {
    t2v: { model: 'seedance-2-5', content: [{ type: 'text', text: '一只橘猫在阳光下的窗台上打盹，镜头缓慢推进' }], resolution: '720p', ratio: '16:9', duration: 5, generate_audio: true },
    i2v: { model: 'seedance-2-5', content: [{ type: 'text', text: '让这张图片动起来，微微摇头' }, { type: 'image_url', image_url: { url: 'https://example.com/cat.png' }, role: 'first_frame' }], resolution: '720p', duration: 5 },
    edit: { model: 'seedance-2-5', content: [{ type: 'text', text: '把视频里的猫换成一只狗' }, { type: 'video_url', video_url: { url: 'https://example.com/src.mp4' }, role: 'reference_video' }], omni_reference_task_type: 'edit', resolution: '720p' },
    mm_t2v: { model: 'minimax-h3-lite', content: [{ type: 'text', text: 'a cinematic slow-motion shot of the ocean at sunrise, camera gently pushing in' }], resolution: '480p', duration: 5 },
    mm_ff: { model: 'minimax-h3-lite', content: [{ type: 'text', text: 'transition smoothly between the two frames' }, { type: 'image_url', image_url: { url: 'https://example.com/first.png' }, role: 'first_frame' }, { type: 'image_url', image_url: { url: 'https://example.com/last.png' }, role: 'last_frame' }], resolution: '768p', duration: 8 },
    mm_omni: { model: 'minimax-h3-lite', content: [{ type: 'text', text: 'use <Picture 1> as identity, <Video 1> for performance, <Audio 1> as dialogue with lip sync' }, { type: 'image_url', image_url: { url: 'https://example.com/face.png' }, role: 'reference_image' }, { type: 'video_url', video_url: { url: 'https://example.com/perf.mp4' }, role: 'reference_video' }, { type: 'audio_url', audio_url: { url: 'https://example.com/voice.mp3' }, role: 'reference_audio' }], resolution: '480p', duration: 8 },
  };
  const SAMPLE_LABELS = {
    t2v: '文生视频', i2v: '首帧生视频', edit: '视频编辑',
    mm_t2v: 'H3 Lite 文生视频', mm_ff: 'H3 Lite 首尾帧', mm_omni: 'H3 Lite 全模态',
  };
  function ensurePlaygroundBody() {
    if (!S.playground.body) S.playground.body = JSON.stringify(SAMPLES[S.playground.sample], null, 2);
  }
  function loadSample(name) {
    S.playground.sample = name;
    S.playground.body = JSON.stringify(SAMPLES[name] || SAMPLES.t2v, null, 2);
    const ta = $('#reqBody');
    if (ta) ta.value = S.playground.body;
    $$('.btn-group .btn[data-sample]').forEach((b) => b.classList.toggle('on', b.dataset.sample === name));
  }
  function syncBody() { const ta = $('#reqBody'); if (ta) S.playground.body = ta.value; }
  function showResult(ok, status, data) {
    S.lastResult = data; S.lastKind = ok ? 'ok' : 'bad';
    const box = $('#resultBox');
    if (!box) return;
    box.innerHTML = `<div class="row" style="margin-bottom:8px">
        <span class="pill ${ok ? 'ok' : 'bad'}"><span class="dot"></span>${ok ? 'OK' : 'ERR'} ${status}</span>
        <span class="grow"></span>
        <button class="btn xs" data-act="copy-result">复制结果</button>
      </div><pre class="code" style="max-height:none">${esc(JSON.stringify(data, null, 2))}</pre>`;
  }
  function renderPlayground() {
    ensurePlaygroundBody();
    $('#view').innerHTML = `
      <div class="split">
        <div class="box">
          <header><h3>方舟 Seedance 请求<span class="hint">canonical</span></h3></header>
          <div class="pad">
            <div class="btn-group" style="margin-bottom:12px">
              ${Object.keys(SAMPLES).map((k) => `<button class="btn ${S.playground.sample === k ? 'on' : ''}" data-sample="${k}">${SAMPLE_LABELS[k]}</button>`).join('')}
            </div>
            <textarea class="textarea" id="reqBody" style="min-height:360px;font-family:var(--mono);font-size:12px">${esc(S.playground.body)}</textarea>
            <div class="row" style="margin-top:12px">
              <button class="btn primary" data-act="preview">转换预览（零成本）</button>
              <button class="btn danger" data-act="submit">提交任务（会计费）</button>
            </div>
            <div class="hint-card" style="margin-top:12px">
              预览只做本地协议转换，<b>不连上游、不计费</b>；提交会真实调用 Runware 生成，产生费用。请确认余额充足后再提交。
            </div>
          </div>
        </div>
        <div class="box">
          <header><h3>结果</h3><span class="grow"></span>
            <span class="note" id="resultMeta">—</span></header>
          <div class="pad" id="resultBox">
            ${S.lastResult ? `<div class="row" style="margin-bottom:8px">
              <span class="pill ${S.lastKind === 'ok' ? 'ok' : 'bad'}"><span class="dot"></span>${S.lastKind === 'ok' ? 'OK' : 'ERR'}</span>
              <span class="grow"></span><button class="btn xs" data-act="copy-result">复制结果</button></div>
              <pre class="code" style="max-height:none">${esc(JSON.stringify(S.lastResult, null, 2))}</pre>`
              : `<div class="empty"><div class="big">尚无结果</div>点「转换预览」看协议转换结果。</div>`}
          </div>
          <div class="foot">
            <input class="input" id="queryId" placeholder="任务 id（查询用）" style="flex:1" value="${esc(S.taskId)}">
            <button class="btn xs" data-act="query">查询</button>
          </div>
        </div>
      </div>`;
  }
  async function doPreview() {
    syncBody();
    let body;
    try { body = JSON.parse(S.playground.body); }
    catch (e) { showResult(false, 'LOCAL', { error: '请求 JSON 解析失败: ' + e.message }); return; }
    const r = await apiOpen('/v1/preview', { method: 'POST', body });
    showResult(r.ok, r.status, r.data);
    $('#resultMeta') && ($('#resultMeta').textContent = 'POST /v1/preview');
  }
  async function doSubmit() {
    syncBody();
    let body;
    try { body = JSON.parse(S.playground.body); }
    catch (e) { showResult(false, 'LOCAL', { error: '请求 JSON 解析失败: ' + e.message }); return; }
    if (!S.key) { toast('请先登录', 'bad'); return; }
    if (!confirm('确认提交真实生成任务？这会产生 Runware 费用（当前账户需余额 ≥ $5 或已绑卡）。')) return;
    try {
      const data = await api('/v1/contents/generations/tasks', { method: 'POST', body });
      showResult(true, 200, data);
      if (data.id) {
        S.taskId = data.id;
        const qi = $('#queryId'); if (qi) qi.value = data.id;
        toast('任务已提交：' + data.id.slice(0, 8) + '…', 'ok');
        if (S.overview) refresh(true);
      }
      $('#resultMeta') && ($('#resultMeta').textContent = 'POST /v1/contents/generations/tasks');
    } catch (e) {
      showResult(false, e.status || 0, { error: { code: e.status, message: e.message } });
      $('#resultMeta') && ($('#resultMeta').textContent = 'POST /v1/contents/generations/tasks');
    }
  }
  async function doQuery() {
    const id = ($('#queryId') ? $('#queryId').value : S.taskId).trim();
    if (!id) { toast('请填任务 id', 'warn'); return; }
    S.taskId = id;
    try {
      const data = await api('/v1/contents/generations/tasks/' + encodeURIComponent(id));
      showResult(true, 200, data);
    } catch (e) {
      showResult(false, e.status || 0, { error: { code: e.status, message: e.message } });
    }
    $('#resultMeta') && ($('#resultMeta').textContent = 'GET /v1/contents/generations/tasks/{id}');
  }

  // --------------------------------------------------------------- 接口文档
  function renderDocs() {
    const d = S.docs;
    if (!d) { $('#view').innerHTML = empty('加载中…'); return; }
    $('#view').innerHTML = `
      <div class="box">
        <header><h3>鉴权口径</h3></header>
        <div class="pad">
          <dl class="kv">
            <dt>请求头</dt><dd><code>${esc(d.auth.header)}: &lt;服务KEY&gt;</code></dd>
            <dt>说明</dt><dd>${esc(d.auth.note)}</dd>
            <dt>免鉴权</dt><dd><code>GET /health</code> · <code>POST /v1/preview</code></dd>
          </dl>
        </div>
      </div>
      <div class="box">
        <header><h3>端点<span class="hint">${d.endpoints.length} 项</span></h3></header>
        <div class="table-wrap"><table class="tbl">
          <thead><tr><th>方法</th><th>路径</th><th>鉴权</th><th>说明</th><th>请求体</th></tr></thead>
          <tbody>${d.endpoints.map((e) => `<tr>
            <td>${methodTag(e.method)}</td>
            <td><code>${esc(e.path)}</code></td>
            <td>${e.auth ? '<span class="tag warn">需要</span>' : '<span class="tag ok">免鉴权</span>'}</td>
            <td>${esc(e.desc)}</td>
            <td class="muted">${esc(e.body)}</td>
          </tr>`).join('')}</tbody></table></div>
      </div>
      <div class="box">
        <header><h3>调用示例</h3><span class="grow"></span>
          <button class="btn xs" data-act="copy-curl">复制 curl</button></header>
        <div class="pad"><pre class="code">${esc(curlSample())}</pre></div>
      </div>`;
  }
  function curlSample() {
    return `curl.exe -X POST "https://runwareai.1task.cn/v1/contents/generations/tasks" ^\n  -H "Authorization: Bearer <服务KEY>" ^\n  -H "Content-Type: application/json" ^\n  -d "{\\"model\\":\\"seedance-2-5\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"一只橘猫在窗台上打盹\\"}],\\"resolution\\":\\"720p\\",\\"duration\\":5}"`;
  }

  // --------------------------------------------------------------- 访问密钥
  function renderKeys() {
    const d = S.keys;
    if (!d) { $('#view').innerHTML = empty('加载中…'); return; }
    $('#view').innerHTML = `
      <div class="alertbar"><span class="dot"></span><span class="text">面板永不显示密钥明文；下方只给出尾 4 位掩码。完整密钥在服务端 <code>.env</code>。</span></div>
      <div class="box">
        <header><h3>服务级 Key<span class="hint">客户端持有</span></h3></header>
        <div class="pad">
          <dl class="kv">
            <dt>模式</dt><dd>${esc(d.mode)}</dd>
            <dt>服务 Key</dt><dd><code>${esc(d.serviceKey || '未配置')}</code></dd>
            <dt>请求头</dt><dd><code>Authorization: Bearer &lt;服务KEY&gt;</code></dd>
            <dt>用途</dt><dd>客户端调用本网关的创建/查询接口；面板登录也用它</dd>
          </dl>
        </div>
      </div>
      <div class="box">
        <header><h3>上游 Key<span class="hint">服务端持有</span></h3></header>
        <div class="pad">
          <dl class="kv">
            <dt>上游 Key</dt><dd><code>${esc(d.upstreamKey || '未配置')}</code></dd>
            <dt>模式</dt><dd>${esc(d.upstreamMode)}</dd>
            <dt>存储</dt><dd>服务端环境变量 <code>RUNWARE_API_KEY</code>（.env, mode 600）</dd>
          </dl>
          <div class="hint-card" style="margin-top:12px">${esc(d.note)}</div>
        </div>
      </div>`;
  }

  // --------------------------------------------------------------- 事件
  document.addEventListener('click', (e) => {
    const nav = e.target.closest('.nav-i a[data-view]');
    if (nav) { location.hash = '#' + nav.dataset.view; return; }
    const sample = e.target.closest('.btn-group .btn[data-sample]');
    if (sample) { loadSample(sample.dataset.sample); return; }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'refresh') refresh(true);
    else if (act === 'goto-playground') location.hash = '#playground';
    else if (act === 'goto-models') location.hash = '#models';
    else if (act === 'goto-tasks') location.hash = '#tasks';
    else if (act === 'preview') doPreview();
    else if (act === 'submit') doSubmit();
    else if (act === 'query') doQuery();
    else if (act === 'task-query') {
      location.hash = '#playground';
      setTimeout(() => { const qi = $('#queryId'); if (qi) { qi.value = btn.dataset.id; S.taskId = btn.dataset.id; } }, 50);
    }
    else if (act === 'task-detail') {
      // 详情行已经内嵌在 DOM, 点一下切换显示, 不再额外请求.
      const tr = btn.closest('tr');
      const next = tr ? tr.nextElementSibling : null;
      if (next && next.classList.contains('detail-row')) {
        next.hidden = !next.hidden;
        btn.textContent = next.hidden ? '详情' : '收起';
      }
    }
    else if (act === 'copy-result') copyText(JSON.stringify(S.lastResult, null, 2));
    else if (act === 'copy-curl') copyText(curlSample());
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'reqBody') S.playground.body = e.target.value;
    if (e.target.id === 'queryId') S.taskId = e.target.value;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'queryId') doQuery();
  });
  $('#gateForm').addEventListener('submit', (e) => { e.preventDefault(); login($('#gateKey').value); });
  $('#btnTheme').addEventListener('click', toggleTheme);
  $('#btnLogout').addEventListener('click', logout);
  $('#btnRefresh').addEventListener('click', () => refresh(true));
  window.addEventListener('hashchange', async () => { renderView(); await refresh(true); });

  boot();
})();
