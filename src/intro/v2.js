// AgentDesk 开场 v2：纵横宇宙风格，约 10 秒。
// 角色镜头优先读 assets/clips/<名字>.mp4（完整画面）和 <名字>_matte.webm（抠出的透明角色，用于破框），
// 文件不存在时自动用立绘占位。render(t) 只依赖 t；seek(t) 额外等待视频跳帧完成，供逐帧导出。
//
// 嵌入程序（?embed=1&drive=host&bg=transparent）时由宿主决定结局：
//   宿主 → 动画  { type: 'agentdesk-intro-cmd', cmd: 'result', online } / 'status' {text, warn} / 'rewind' / 'skip' / 'freeze' {t}
//   动画 → 宿主  { type: 'agentdesk-intro', state: 'ready' | 'handoff' | 'done' | 'fail' | 'retry' | 'offline' | 'skip' }
// 7.6 秒分叉时还没有结果，就停在大小姐抬手的待机循环里等。成功结局在 9.3 秒穿过光环，
// 白光从画面中心向四周柔和散开，露出后面真正的程序界面（handoff），11.2 秒完全交给程序（done）。
// 时间轴单位是「动画秒」；实时播放按 SPEED 放慢（0.85 → 成功结局约 13.2 秒）。
(() => {
  const params = new URLSearchParams(location.search);
  const RENDER = params.has('render');
  const EMBED = params.has('embed');                       // 嵌入宿主页面：只播一次，和宿主通信
  const HOST = EMBED && params.get('drive') === 'host';    // 由宿主根据真实连接结果决定结局
  let VARIANT = HOST ? null : params.get('variant') === 'fail' ? 'fail' : 'success';  // null = 还不知道
  const BG = params.get('bg') || '#ffffff';                // 穿门后露出的背景；嵌入时用 transparent 露出程序界面
  const BRANCH = 7.6;                                      // 成功 / 失败的分叉点
  const WAIT_A = 6.95, WAIT_B = 7.25;                      // 等结果时，在这段之间来回循环
  const ENTER = 9.3, SKIP_TO = 8.9;                        // 成功：穿门时刻；跳过时跳到冲门前
  const OK_END = 11.2;                                     // 成功：白光散尽、完全交给程序
  const SPEED = 0.85;                                      // 实时播放整体放慢一点（导出视频不受影响）
  const SRC_FPS = 30;                                      // 素材帧率（60fps 原片转 30fps）
  const durationOf = (v) => (v === 'fail' ? 10 : OK_END);
  const DURATION = durationOf(VARIANT), FPS = 24, ON_TWOS = 12;
  const CHARS = 'assets/chars/';
  const CLIPS = 'assets/clips/';

  // ---------- 工具 ----------
  const $ = (s) => document.querySelector(s);
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const prog = (t, a, b) => clamp((t - a) / (b - a));
  const lerp = (a, b, x) => a + (b - a) * x;
  const outCubic = (x) => 1 - (1 - x) ** 3;
  const inCubic = (x) => x ** 3;
  const inOutSine = (x) => 0.5 - 0.5 * Math.cos(Math.PI * x);
  const outBack = (x, s = 1.8) => 1 + (s + 1) * (x - 1) ** 3 + s * (x - 1) ** 2;
  const outElastic = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : 2 ** (-10 * x) * Math.sin((x * 10 - 0.75) * (2 * Math.PI / 3)) + 1);
  const spike = (t, c, w) => Math.max(0, 1 - Math.abs(t - c) / w);
  const noise = (t, s) => Math.sin(t * 91.7 + s * 12.9) * Math.cos(t * 37.3 + s * 4.1);
  const rnd = (n) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };
  // 用 display 而不是 visibility：父元素 visibility:hidden 时，显式设成 visible 的子元素仍会显示
  const show = (el, on) => { el.style.display = on ? '' : 'none'; };
  const css = (el, o) => { for (const k in o) el.style[k] = o[k]; };
  const h = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; if (parent) parent.appendChild(e); return e; };
  const svgUse = (id, parent, cls) => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    u.setAttribute('href', id); s.appendChild(u); if (cls) s.setAttribute('class', cls); parent.appendChild(s); return s;
  };

  // ---------- 视频槽位：有视频用视频，没有用立绘 ----------
  const videos = []; // {el, t0, rate, active}
  function tryVideo(src) {
    return new Promise((res) => {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.onloadeddata = () => res(v);
      v.onerror = () => res(null);
      v.src = src;
    });
  }
  // layer: 一个定位盒子，里面放视频或占位立绘
  async function makeLayer(parent, { clip, file, matte, img, full }) {
    const box = h('div', 'layer' + (full ? ' full' : '') + (matte ? ' matte' : ''), parent);
    const v = await tryVideo(CLIPS + (matte ? `${clip}_matte.webm` : `${clip}.mp4`));
    if (v) {
      box.appendChild(v);
      const rec = { el: v, clip, active: false };
      videos.push(rec);
      return { box, video: rec, placeholder: false };
    }
    if (img) { const i = h('img', '', box); i.src = CHARS + img; }
    return { box, video: null, placeholder: true };
  }

  // ---------- 三联格配置 ----------
  const PANELS = [
    { clip: 'gemini', img: 'gemini.png', bg: 'bg-gemini', poly: [[40, 200], [700, 200], [580, 1040], [40, 1040]], box: [0, 40, 680, 1209],
      cap: 'GEMINI ｜ 哈基米', capPos: [70, 980], sfx: 'BLING☆', sc: '#ffe14d', sfxPos: [70, 760], sfxT: 1.3,
      bubble: '多模态全开～<br>喵！', bubCls: 'bl', bubPos: [300, 470], bubT: 1.6, from: [0, -1100] },
    { clip: 'gpt', img: 'gpt.png', bg: 'bg-gpt', poly: [[730, 200], [1290, 200], [1170, 1040], [610, 1040]], box: [610, 40, 680, 1209],
      cap: 'GPT ｜ 龙娘', capPos: [680, 980], sfx: 'WHOOSH!!', sc: '#7af5d0', sfxPos: [640, 780], sfxT: 1.85,
      bubble: '万事通，<br>起飞！', bubCls: 'br', bubPos: [960, 430], bubT: 2.15, from: [0, 1100] },
    { clip: 'grok', img: 'grok.png', bg: 'bg-grok', poly: [[1320, 200], [1880, 200], [1880, 1040], [1200, 1040]], box: [1220, 40, 680, 1209],
      cap: 'GROK ｜ Ani', capPos: [1290, 980], sfx: 'HEH~♪', sc: '#ffcf3a', sfxPos: [1250, 790], sfxT: 2.4,
      bubble: '规矩？那是什么，<br>能吃吗～', bubCls: 'br', bubPos: [1380, 450], bubT: 2.7, from: [1000, 0] },
  ];
  // 真视频的时间映射：时间轴 t → 素材时间 src + (t - t0) * rate（素材为 30fps）
  const TIMING = {
    gemini: { t0: 0.8, src: 0.4, rate: 1.25 },
    gpt: { t0: 0.8, src: 0.5, rate: 1.3 },
    grok: { t0: 0.8, src: 0.3, rate: 1.1 },
    claude_in: { t0: 4.8, src: 0.3, rate: 1.4 },
    claude_ok: { t0: 7.6, src: 1.2, rate: 2.0 },
    claude_ng: { t0: 7.6, src: 0.2, rate: 1.6 },
  };
  const vt = (clip, tq) => { const c = TIMING[clip]; return c ? c.src + (tq - c.t0) * c.rate : tq; };
  // 有真视频时，格子里的取景和字幕位置/时间按素材里的动作重新排
  const REAL = {
    gemini: { box: [20, -20, 700, 1241], sfxT: 2.0, bubT: 2.7, sfxPos: [60, 790], bubPos: [230, 600] },
    gpt: { box: [600, -20, 700, 1241], sfxT: 2.3, bubT: 3.0, sfxPos: [630, 790], bubPos: [880, 600] },
    // 抠像会把 Grok 正后方的教堂尖顶也当成角色，和斧头、头部分不开，所以她不做破框
    grok: { box: [1190, -20, 700, 1241], sfxT: 1.6, bubT: 2.3, sfxPos: [1240, 790], bubPos: [1400, 600], noBreak: true },
  };
  const panelsBox = $('#panels'), mattesBox = $('#mattes'), fxBox = $('#s2Fx');
  const borderSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  borderSvg.setAttribute('class', 'borders');

  async function buildPanels() {
    for (const p of PANELS) {
      const poly = p.poly.map(([x, y]) => `${x}px ${y}px`).join(',');
      p.el = h('div', 'panel', panelsBox);
      p.el.style.clipPath = `polygon(${poly})`;
      p.bgEl = h('div', 'bg ' + p.bg, p.el);
      p.lines = h('div', 'lines', p.el);
      const cx = (p.poly[0][0] + p.poly[1][0]) / 2;
      css(p.lines, { left: `${cx - 1200}px`, top: `${-600}px` });
      p.inner = await makeLayer(p.el, { clip: p.clip, img: p.img });
      if (!p.inner.placeholder) { p.bgEl.style.display = 'none'; Object.assign(p, REAL[p.clip]); }
      // 破框层：视频有对应抠像就用抠像，占位时用立绘本身。
      // 只在格子上沿以上露出（头、角、斧尖冲出格子），格子内部由 inner 负责。
      const xs = p.poly.map(([x]) => x), top = Math.min(...p.poly.map(([, y]) => y));
      p.mwrap = h('div', 'mwrap', mattesBox);
      css(p.mwrap, { position: 'absolute', inset: '0', clipPath: `polygon(${Math.min(...xs) - 40}px 0,${Math.max(...xs) + 40}px 0,${Math.max(...xs) + 40}px ${top + 8}px,${Math.min(...xs) - 40}px ${top + 8}px)` });
      // noBreak（Grok）不破框，也就不去加载它不存在的抠像。
      p.matte = p.noBreak ? null : p.inner.placeholder ? await makeLayer(p.mwrap, { img: p.img, matte: true, clip: '__none__' })
        : await makeLayer(p.mwrap, { clip: p.clip, matte: true });
      if (p.matte && !p.inner.placeholder && p.matte.placeholder) p.matte.box.remove(), (p.matte = null);
      for (const L of [p.inner, p.matte]) {
        if (!L) continue;
        const [x, y, w, hh] = p.box;
        css(L.box, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${hh}px` });
      }
      // 只让破框层露出格子外的部分：格子内由 inner 负责（两层像素一致，叠在一起无差别）
      p.poly2 = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      borderSvg.appendChild(p.poly2);

      p.capEl = h('div', 'cap', fxBox); p.capEl.textContent = p.cap;
      p.sfxEl = h('div', 'sfx', fxBox); p.sfxEl.textContent = p.sfx; p.sfxEl.style.setProperty('--sc', p.sc);
      p.bubEl = h('div', 'bubble ' + p.bubCls, fxBox); p.bubEl.innerHTML = p.bubble;
      css(p.capEl, { left: `${p.capPos[0]}px`, top: `${p.capPos[1]}px` });
      css(p.sfxEl, { left: `${p.sfxPos[0]}px`, top: `${p.sfxPos[1]}px` });
      css(p.bubEl, { left: `${p.bubPos[0]}px`, top: `${p.bubPos[1]}px` });
    }
    panelsBox.appendChild(borderSvg);
    // Gemini 掌心的四角星
    PANELS[0].stars = Array.from({ length: 7 }, (_, i) => {
      const s = svgUse('#star4', fxBox, 'fxstar');
      s.style.color = ['#a8f0ff', '#ffd6ff', '#fff59a', '#c9b3ff'][i % 4];
      return { el: s, ang: (i / 7) * Math.PI * 2, d: 140 + (i % 3) * 60 };
    });
  }

  // ---------- Claude 槽位 ----------
  const claudeSlot = $('#claudeSlot');
  const CL = {};
  async function buildClaude() {
    for (const clip of ['claude_in', 'claude_ok', 'claude_ng']) {
      const L = await makeLayer(claudeSlot, { clip, full: true });
      css(L.box, { left: '0', top: '0', width: '1920px', height: '1080px' });
      if (L.placeholder) {
        // 占位：图书馆背景 + 立绘
        L.box.textContent = '';
        const bg = h('div', 'bg-claude', L.box); css(bg, { position: 'absolute', inset: '0' });
        const im = h('img', '', L.box); im.src = CHARS + 'claude.png';
        css(im, { position: 'absolute', left: '1080px', top: '40px', width: '700px', height: 'auto', filter: 'var(--outline) var(--misreg)', transformOrigin: '50% 30%' });
        L.img = im;
      }
      CL[clip] = L;
    }
  }

  // ---------- 静态元素 ----------
  const s1 = $('#s1'), s2 = $('#s2'), s4 = $('#s4'), cam = $('#cam'), flash = $('#flash');
  const letter = $('#letter'), trail = $('#trail'), s1Text = $('#s1Text');
  const beams = ['#b1', '#b2', '#b3'].map($);
  const crash = $('#crash'), shardsBox = $('#shards');
  const SHARDS = Array.from({ length: 16 }, (_, i) => {
    const e = h('i', '', shardsBox);
    const w = 60 + rnd(i) * 140, hh = 30 + rnd(i + 9) * 90;
    css(e, { width: `${w}px`, height: `${hh}px`, clipPath: `polygon(0 ${rnd(i + 3) * 40}%,100% 0,${60 + rnd(i + 4) * 40}% 100%,${rnd(i + 5) * 30}% 80%)` });
    return { el: e, x: 960 + (rnd(i + 1) - 0.5) * 900, y: 540 + (rnd(i + 2) - 0.5) * 500, vx: (rnd(i + 6) - 0.5) * 2600, vy: -400 - rnd(i + 7) * 900, r: (rnd(i + 8) - 0.5) * 900 };
  });
  const sil = $('#silhouettes'), shMark = $('#shMark'), snap = $('#snap'), cSub = $('#cSub'), cBubble = $('#cBubble');
  const ransom = $('#ransom');
  const RANSOM = 'CLAUDE'.split('').map((ch, i) => {
    const s = h('span', '', ransom); s.textContent = ch;
    css(s, { background: ['#e8692e', '#111', '#fff', '#ffe14d', '#fff', '#e8692e'][i], color: ['#fff', '#ffb26b', '#111', '#111', '#e8692e', '#111'][i] });
    return s;
  });
  const portal = $('#portal'), ring = portal.querySelector('.ring'), core = portal.querySelector('.core');
  const letter2 = $('#letter2'), pixBox = $('#pixels');
  const PIX = Array.from({ length: 70 }, (_, i) => {
    const e = h('i', '', pixBox); e.style.background = ['#ffb26b', '#e8692e', '#fff', '#111', '#ff3b45'][i % 5];
    return { el: e, vx: (rnd(i) - 0.5) * 1400, vy: (rnd(i + 50) - 0.8) * 1100, r: rnd(i + 99) * 720 };
  });
  const tears = $('#tears');
  const TEARS = Array.from({ length: 10 }, () => h('i', '', tears));
  const TEAR_STYLES = ['grayscale(1) contrast(2.2)', 'invert(1) hue-rotate(180deg)', 'sepia(1) saturate(3) hue-rotate(-30deg)', 'hue-rotate(140deg) saturate(2)', 'contrast(3) brightness(1.3)'];
  const gR = $('#gR'), gB = $('#gB');
  const linkStart = $('#linkStart'), handoff = $('#handoff'), hRing = $('#hRing'), hostStatus = $('#hostStatus');
  const ngText = $('#ngText'), ngTitle = $('#ngTitle'), ngSub = $('#ngSub'), ngBtns = $('#ngBtns'), retry = $('#retry'), offline = $('#offline'), scan = $('#scan');

  const BEAM_ANGLES = [-160, -90, -20];
  // 关键节拍：占位时的默认值；载入真视频后按素材里的动作改（见 ready）
  let PORTAL_POS = [1420, 470], SNAP = 5.42, RAISE = 6.35, NG_HIT = 8.5;

  // ---------- 渲染 ----------
  function pop(el, t, t0, base = '', dur = 0.3) {
    const k = prog(t, t0, t0 + dur);
    css(el, { opacity: k > 0 ? 1 : 0, transform: `${base} scale(${outBack(k)})` });
  }

  function render(t) {
    // 镜头、推拉、转动都用连续时间，保证顺滑；只有抖动、故障这类「噪声」仍按一拍二取样（见各处 step）
    const tq = t;
    let shake = 0, flashA = 0, camT = '';
    for (const v of videos) v.active = false;
    // 结尾元素默认隐藏，由各自的分支在需要时打开
    for (const e of [linkStart, handoff, portal, ngText, tears, scan, letter2, pixBox]) show(e, false);
    const entered = VARIANT === 'success' && t >= ENTER + 0.02;  // 已穿过光环：后面直接是程序界面
    stage.style.background = entered ? BG : '#000';
    if (EMBED) for (const e of [document.documentElement, document.body]) e.style.background = entered ? BG : '#000';
    show(hostStatus, HOST && !!hostStatus.dataset.text && t >= 4.9 && !entered);

    // ===== S1 信号 0–0.8 =====
    show(s1, t < 0.9);
    if (t < 0.9) {
      const k = outCubic(prog(t, 0.05, 0.5));
      const x = lerp(-200, 900, k), y = 540 + Math.sin(k * Math.PI) * -90;
      css(letter, { transform: `translate(${x - 80}px,${y - 55}px) rotate(${lerp(-25, 0, k) + Math.sin(tq * 20) * 3}deg) scale(${1 + 0.5 * spike(t, 0.55, 0.1)})`, opacity: t < 0.58 ? 1 : 0 });
      css(trail, { width: `${Math.max(0, x)}px`, top: `${y - 10}px`, opacity: 1 - prog(t, 0.5, 0.7) });
      // 信笺在中央炸开成三束光，分别射向左上、正上、右上（对应三个格子）
      const bk = prog(t, 0.56, 0.78);
      beams.forEach((b, i) => css(b, { width: `${1400 * outCubic(bk)}px`, transform: `rotate(${BEAM_ANGLES[i]}deg)`, opacity: bk > 0 ? 1 : 0 }));
      s1Text.style.opacity = prog(t, 0.1, 0.25) * (1 - prog(t, 0.6, 0.75));
      s1.querySelector('.grid').style.transform = `perspective(600px) rotateX(55deg) translateY(${t * 300}px)`;
      flashA = Math.max(flashA, 0.9 * spike(t, 0.58, 0.07));
    }

    // ===== S2 三联 0.8–4.8 =====
    const s2On = t >= 0.78 && t < 4.85;
    show(s2, s2On);
    if (s2On) {
      const freeze = t >= 4.5;
      const conv = inCubic(prog(t, 4.2, 4.5)); // 三人扑向中央
      PANELS.forEach((p, i) => {
        const k = prog(t, 0.8 + i * 0.06, 1.08 + i * 0.06);
        const e = outBack(k, 1.2);
        const dx = lerp(p.from[0], 0, e) + (960 - (p.poly[0][0] + p.poly[1][0]) / 2) * conv * 0.45;
        const dy = lerp(p.from[1], 0, e);
        const sc = 1 - conv * 0.08;
        const panelT = `translate(${dx}px,${dy}px) scale(${sc})`;
        css(p.el, { transform: panelT, opacity: k > 0 ? 1 : 0, transformOrigin: '50% 50%' });
        p.lines.style.transform = `rotate(${tq * (i % 2 ? -18 : 18)}deg)`;
        p.bgEl.style.transform = `scale(${1 + 0.05 * prog(t, 0.8, 4.2)})`;

        // 角色动作（占位时模拟；真视频时只做推镜）
        let ax = 0, ay = 0, rot = 0, s = 1 + 0.06 * prog(tq, 0.8, 4.2);
        if (p.inner.placeholder) {
          if (i === 0) { ay = -70 * Math.sin(Math.PI * prog(tq, 1.1, 1.5)); rot = 4 * Math.sin(Math.PI * prog(tq, 1.1, 1.5)); }
          if (i === 1) { ay = 60 - 90 * outCubic(prog(tq, 1.6, 2.7)); s += 0.04 * prog(tq, 1.6, 2.7); }
          if (i === 2) { rot = -10 * Math.sin(Math.PI * prog(tq, 2.05, 2.4)); ax = 30 * spike(tq, 2.35, 0.15); }
          ay += Math.sin(tq * 3 + i) * 6;
        }
        ax += 380 * conv * (i === 0 ? 1 : i === 2 ? -1 : 0);
        ay -= conv * 60;
        const innerT = `translate(${ax}px,${ay}px) rotate(${rot}deg) scale(${s})`;
        p.inner.box.style.transform = innerT;
        // 破框层与格子同步移动（同一个变换原点：舞台中心）
        css(p.mwrap, { transform: panelT, transformOrigin: '50% 50%', opacity: k > 0 ? 1 : 0 });
        if (p.matte) p.matte.box.style.transform = innerT;
        const flt = !freeze ? '' : p.inner.placeholder ? 'brightness(0)' : 'grayscale(1) contrast(2.4) brightness(.75) sepia(.55)';
        p.inner.box.style.filter = flt;
        if (p.matte) p.matte.box.style.filter = freeze ? 'brightness(0) drop-shadow(6px 6px 0 #e8692e)' : '';
        p.bgEl.style.filter = freeze ? 'grayscale(1) brightness(1.6) contrast(.6) sepia(.6)' : '';
        if (p.inner.video) { p.inner.video.active = true; p.inner.video.t = vt(p.clip, tq); }
        if (p.matte?.video) { p.matte.video.active = true; p.matte.video.t = vt(p.clip, tq); }

        // 手绘感边框（每两帧抖一下）
        const step = Math.floor(t * ON_TWOS);
        const pts = p.poly.map(([x, y], j) => {
          const cx = 960 + (x - 960) * sc, cy = 540 + (y - 540) * sc;
          return `${cx + dx + noise(step, i * 4 + j) * 3},${cy + dy + noise(step, i * 4 + j + 20) * 3}`;
        }).join(' ');
        p.poly2.setAttribute('points', pts);
        p.poly2.style.opacity = k > 0 ? 1 : 0;

        pop(p.capEl, t, 0.95 + i * 0.06, `rotate(-3deg) translate(${dx}px,${dy}px)`);
        const sk = prog(t, p.sfxT, p.sfxT + 0.25);
        css(p.sfxEl, { opacity: sk > 0 && !freeze ? 1 : 0, transform: `translate(${dx}px,0) rotate(${-8 + i * 6}deg) scale(${lerp(3, 1, outBack(sk, 2.2)) * (1 + 0.04 * Math.sin(tq * 24))})` });
        pop(p.bubEl, t, p.bubT, `translate(${dx}px,0)`);
        if (conv > 0) { p.bubEl.style.opacity = 1 - conv; p.capEl.style.opacity = 1 - conv; }
        shake = Math.max(shake, 14 * spike(t, p.sfxT + 0.05, 0.15));
      });
      flashA = Math.max(flashA, 0.6 * spike(t, 1.02, 0.08));
      shake = Math.max(shake, 24 * spike(t, 1.02, 0.25));
      // Gemini 星星
      PANELS[0].stars.forEach((s, j) => {
        const k = prog(tq, 1.3 + j * 0.03, 1.9 + j * 0.03);
        const d = s.d * outCubic(k);
        css(s.el, { position: 'absolute', left: `${330 + Math.cos(s.ang) * d - 50}px`, top: `${560 + Math.sin(s.ang) * d * 0.8 - 50}px`,
          opacity: k > 0 && t < 4.2 ? 1 - prog(t, 3.6, 4.2) : 0, transform: `scale(${outElastic(k) * 0.9}) rotate(${tq * 120}deg)` });
      });
      $('#s2Head').style.transform = `rotate(-1.5deg) translateX(${lerp(-900, 0, outBack(prog(t, 0.85, 1.15)))}px)`;
      if (t > 4.2) camT = `scale(${1 + 0.1 * conv}) rotate(${-1.5 * conv}deg)`;
    }

    // ===== S3 撞碎 4.2–4.85 =====
    const ck = prog(t, 4.42, 4.62);
    show(crash, t >= 4.42 && t < 4.85);
    css(crash, { opacity: ck > 0 ? 1 - prog(t, 4.75, 4.85) : 0, transform: `rotate(-6deg) scale(${lerp(3.5, 1, outBack(ck, 2))})` });
    show(shardsBox, t >= 4.45 && t < 4.9);
    if (t >= 4.45) {
      const dt = t - 4.45;
      SHARDS.forEach((s) => css(s.el, { transform: `translate(${s.x + s.vx * dt}px,${s.y + s.vy * dt + 2400 * dt * dt}px) rotate(${s.r * dt}deg)` }));
    }
    flashA = Math.max(flashA, 0.8 * spike(t, 4.46, 0.06));
    shake = Math.max(shake, 34 * spike(t, 4.47, 0.3));

    // ===== S4 Claude 4.75–10 =====
    const s4On = t >= 4.72 && !(VARIANT === 'success' && t >= ENTER + 0.02);
    show(s4, s4On);
    if (s4On) {
      // 斜切擦入
      const wk = outCubic(prog(t, 4.72, 4.9));
      s4.style.clipPath = wk < 1 ? `polygon(0 0,${wk * 2300}px 0,${wk * 2300 - 500}px 1080px,0 1080px)` : 'none';
      const phase = t < 7.6 ? 'claude_in' : VARIANT === 'success' ? 'claude_ok' : 'claude_ng';
      for (const [name, L] of Object.entries(CL)) {
        const on = name === phase;
        show(L.box, on);
        if (L.video) { L.video.active = on; L.video.t = vt(name, tq); }
      }
      const L = CL[phase];
      // 镜头从台阶下推上去
      const push = prog(t, 4.75, 7.6);
      if (phase === 'claude_in') L.box.style.transform = `translateY(${lerp(90, 0, outCubic(push))}px) scale(${lerp(1.0, 1.1, push)})`;
      else L.box.style.transform = 'scale(1.1)';
      if (L.img) {
        let s = 1, x = 0, y = Math.sin(tq * 2.4) * 6, r = 0;
        if (phase === 'claude_in') { s += 0.04 * spike(tq, SNAP, 0.12); y -= 30 * outCubic(prog(tq, 5.9, 6.3)); }
        if (phase === 'claude_ng') { x = -40 * outCubic(prog(tq, 8.1, 8.5)); s = 1.03; r = -2 * prog(tq, 8.1, 8.5); }
        L.img.style.transform = `translate(${x}px,${y}px) rotate(${r}deg) scale(${s})`;
      }
      flashA = Math.max(flashA, 0.7 * spike(t, SNAP, 0.06));
      shake = Math.max(shake, 26 * spike(t, SNAP + 0.02, 0.25));

      const titlesOn = t < 7.6;
      show(sil, titlesOn); show(ransom, titlesOn); show(cSub, titlesOn); show(cBubble, titlesOn); show(snap, t >= SNAP - 0.02 && t < SNAP + 0.6);
      sil.style.transform = `translateY(${lerp(500, 0, outCubic(prog(t, 4.8, 5.1)))}px)`;
      const sm = prog(t, SNAP + 0.08, SNAP + 0.28);
      css(shMark, { opacity: sm > 0 ? 1 : 0, transform: `scale(${outElastic(sm)}) rotate(${Math.sin(tq * 30) * 6}deg)` });
      const sn = prog(t, SNAP - 0.02, SNAP + 0.13);
      css(snap, { opacity: 1 - prog(t, SNAP + 0.43, SNAP + 0.58), transform: `rotate(-8deg) scale(${lerp(2.6, 1, outBack(sn, 2.4))})` });
      RANSOM.forEach((s, i) => {
        const k = prog(t, SNAP + 0.18 + i * 0.05, SNAP + 0.38 + i * 0.05);
        css(s, { opacity: k > 0 ? 1 : 0, transform: `translateY(${lerp(-200, 0, outBack(k, 2))}px) rotate(${[-6, 4, -3, 7, -5, 3][i] + Math.sin(tq * 7 + i) * 1.5}deg)` });
      });
      const sb = prog(t, SNAP + 0.58, SNAP + 0.83);
      css(cSub, { opacity: sb > 0 ? 1 : 0, transform: `rotate(-2deg) scaleX(${outBack(sb)})` });
      pop(cBubble, t, RAISE);
      if (t > 7.3) { const f = 1 - prog(t, 7.3, 7.6); for (const e of [ransom, cSub, cBubble, sil]) e.style.opacity = f; }
      else { ransom.style.opacity = 1; sil.style.opacity = 1; }

      if (VARIANT === 'success') renderOk(t, tq, (v) => (flashA = Math.max(flashA, v)), (v) => (camT = v));
      else renderNg(t, tq, (v) => (shake = Math.max(shake, v)));
    } else s4.style.filter = '';

    if (VARIANT === 'success') { show(tears, false); show(ngText, false); show(scan, false); show(letter2, false); show(pixBox, false); }
    else { show(linkStart, false); show(portal, false); }
    if (VARIANT === 'success') renderEnter(t);

    flashA = Math.max(flashA, animeFx(t, tq));
    flash.style.opacity = flashA;
    const sh = shake ? `translate(${noise(t, 1) * shake}px,${noise(t, 2) * shake}px)` : '';
    cam.style.transform = `${sh} ${camT}`;
  }

  function renderOk(t, tq, addFlash, setCam) {
    const pk = prog(t, 7.75, 8.5);
    show(portal, CL.claude_ok.placeholder && t >= 7.7 && t < 9.3);
    css(portal, { transform: `translate(${PORTAL_POS[0]}px,${PORTAL_POS[1]}px) scale(${outBack(pk, 1.2) * (1 + 0.03 * Math.sin(tq * 16))})`, opacity: pk > 0 ? 1 : 0 });
    ring.style.transform = `rotate(${t * 140}deg)`;
    core.style.opacity = 0.6 + 0.4 * Math.sin(tq * 10);
    const lk = prog(t, 8.45, 8.95);
    show(linkStart, lk > 0 && t < 9.05);
    css(linkStart, { opacity: Math.min(1, lk * 5) * (1 - prog(t, 8.9, 9.05)), transform: `rotate(-4deg) scale(${lerp(0.3, 1.5, outCubic(lk))})` });
    // 镜头冲进传送门
    const rush = inCubic(prog(t, 8.95, 9.3));
    if (rush > 0 && t < 9.3) setCam(`translate(${(960 - PORTAL_POS[0]) * rush}px,${(540 - PORTAL_POS[1]) * rush}px) scale(${1 + 7 * rush})`);
    addFlash(spike(t, ENTER, 0.15) * 1.2);
  }

  // 穿过光环进入程序：白光填满画面，中心扩开一个带光边的圆洞，洞里就是后面真正的程序界面
  function renderEnter(t) {
    const on = t >= ENTER - 0.01 && t < OK_END;
    show(handoff, on);
    if (!on) return;
    // 白光从中心向四周扩散：洞的边缘是一大片渐变的柔光（越散越宽），白光整体也随之变淡，
    // 程序界面像从光里慢慢显出来，而不是被一个硬边圆圈切开。
    const k = inOutSine(prog(t, ENTER + 0.05, OK_END - 0.1));
    const R = lerp(0, 1150, k), F = 180 + 560 * k;
    const m = `radial-gradient(circle at 960px 540px,transparent ${R}px,rgba(0,0,0,.35) ${R + F * 0.35}px,rgba(0,0,0,.8) ${R + F * 0.7}px,#000 ${R + F}px)`;
    handoff.style.webkitMask = m; handoff.style.mask = m;
    handoff.style.opacity = 1 - prog(t, ENTER + 0.5, OK_END - 0.05) ** 1.6;
    css(hRing, { width: `${R * 2}px`, height: `${R * 2}px`, transform: 'translate(-50%,-50%)', opacity: R > 4 ? 0.7 * (1 - k) : 0 });
  }

  function renderNg(t, tq, addShake) {
    const step = Math.floor(t * ON_TWOS);
    // 信笺飘向她的手，指尖一碰就碎成像素
    const lk = prog(tq, 7.7, 8.5);
    show(letter2, CL.claude_ng.placeholder && t >= 7.7 && t < 8.55);
    css(letter2, { transform: `translate(${lerp(300, 1180, outCubic(lk))}px,${lerp(260, 470, lk) + Math.sin(tq * 6) * 20}px) rotate(${Math.sin(tq * 5) * 12}deg)`, opacity: lk > 0 ? 1 : 0 });
    show(pixBox, CL.claude_ng.placeholder && t >= 8.5);
    if (CL.claude_ng.placeholder && t >= 8.5) {
      const dt = tq - 8.5;
      PIX.forEach((p, i) => css(p.el, { transform: `translate(${1255 + (i % 10) * 8 + p.vx * dt}px,${520 + Math.floor(i / 10) * 8 + p.vy * dt + 900 * dt * dt}px) rotate(${p.r * dt}deg)`, opacity: 1 - prog(t, 9.2, 9.8) }));
    }
    // 多元宇宙撕裂
    const tearOn = t >= NG_HIT;
    const amt = tearOn ? lerp(30, 8, prog(t, NG_HIT, 10)) * (0.6 + 0.4 * Math.abs(noise(step, 1))) : 0;
    s4.style.filter = t >= NG_HIT && t < NG_HIT + 0.8 ? 'url(#glitch)' : t >= NG_HIT + 0.8 ? 'brightness(.55) saturate(.7)' : '';
    gR.setAttribute('dx', (noise(step, 3) * amt).toFixed(1));
    gB.setAttribute('dx', (-noise(step, 5) * amt).toFixed(1));
    show(tears, tearOn);
    if (tearOn) {
      TEARS.forEach((e, i) => {
        const y = rnd(step * 3 + i) * 1080, hh = 20 + rnd(step * 5 + i) * 160;
        css(e, { top: `${y}px`, height: `${hh}px`, backdropFilter: TEAR_STYLES[(i + step) % TEAR_STYLES.length],
          transform: `translateX(${(rnd(step * 7 + i) - 0.5) * amt * 8}px)`, opacity: i < 4 + Math.floor(amt / 6) ? 1 : 0,
          borderTop: i % 3 === 0 ? '3px solid #00e5ff' : i % 3 === 1 ? '3px solid #ff00a8' : 'none' });
      });
      addShake(4 + amt * 0.5 * (t < NG_HIT + 0.6 ? 1 : 0.3));
    }
    show(scan, t >= NG_HIT);
    show(ngText, t >= NG_HIT + 0.3);
    const tk = prog(t, NG_HIT + 0.3, NG_HIT + 0.5);
    css(ngTitle, { opacity: tk > 0 ? 1 : 0, transform: `translateX(${noise(step, 11) * 16}px) scale(${lerp(1.6, 1, outCubic(tk))})` });
    ngTitle.style.setProperty('--go', 1);
    ngTitle.style.setProperty('--gx', `${10 + noise(step, 13) * 10}px`);
    const sk = prog(t, NG_HIT + 0.5, NG_HIT + 0.7);
    css(ngSub, { opacity: sk, transform: `translateX(${lerp(-60, 0, outCubic(sk))}px)` });
    [retry, offline].forEach((b, i) => {
      const rk = prog(t, NG_HIT + 0.8 + i * 0.08, NG_HIT + 1.05 + i * 0.08);
      css(b, { opacity: rk > 0 ? 1 : 0, transform: `scale(${outBack(rk) * (i ? 1 : 1 + 0.03 * Math.sin(t * 9))})` });
    });
  }

  // ---------- 动漫特效：冲击帧、集中线、光晕、闪光、震惊竖线、玻璃裂、日式拟声字 ----------
  const bloom = $('#bloom'), focus = $('#focus'), gloom = $('#gloom'), crack = $('#crack'), sparkBox = $('#sparkles');
  const jpDon = $('#jpDon'), jpKira = $('#jpKira'), jpGaan = $('#jpGaan'), gogos = ['#go1', '#go2', '#go3', '#go4'].map($);
  const SPARKS = Array.from({ length: 22 }, (_, i) => {
    const s = svgUse('#star4', sparkBox);
    s.style.color = ['#fff8d6', '#ffe14d', '#ffffff', '#ffc27a'][i % 4];
    return { el: s, ang: rnd(i + 300) * Math.PI * 2, r: 0.55 + rnd(i + 400) * 0.5, ph: rnd(i + 500) * 6, sz: 0.4 + rnd(i + 600) * 0.8 };
  });
  // 玻璃裂纹：从碎裂点放射出去的折线
  const CRACK_AT = [880, 470];
  for (let i = 0; i < 14; i++) {
    const a = (i / 14) * Math.PI * 2 + rnd(i + 700) * 0.3;
    let x = CRACK_AT[0], y = CRACK_AT[1], d = `M${x},${y}`;
    for (let j = 0; j < 5; j++) {
      const len = 60 + rnd(i * 9 + j) * 140, aa = a + (rnd(i * 13 + j) - 0.5) * 0.6;
      x += Math.cos(aa) * len; y += Math.sin(aa) * len; d += ` L${x.toFixed(0)},${y.toFixed(0)}`;
    }
    for (const [w, c] of [[9, '#000'], [3, '#fff']]) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d); path.setAttribute('stroke', c); path.setAttribute('stroke-width', w);
      path.setAttribute('pathLength', '1'); path.style.strokeDasharray = '1'; crack.appendChild(path);
    }
  }
  const crackPaths = [...crack.querySelectorAll('path')];

  // 返回需要叠加的闪白强度
  function animeFx(t, tq) {
    const step = Math.floor(t * ON_TWOS), ok = VARIANT === 'success';
    let white = 0;

    // 冲击帧：关键节拍上插一拍黑白反转（失败的碎裂点改成红黑两拍交替）
    const hits = [1.02, 4.46, SNAP, ...(ok ? [8.5] : [])];
    let impact = hits.some((hh) => t >= hh && t < hh + 1 / ON_TWOS) ? 'invert(1) grayscale(1) contrast(4)' : '';
    if (!ok && t >= NG_HIT && t < NG_HIT + 3 / ON_TWOS)
      impact = step % 2 ? 'grayscale(1) contrast(5) brightness(.8) sepia(1) hue-rotate(-50deg) saturate(8)' : 'invert(1) grayscale(1) contrast(5)';
    cam.style.filter = impact;

    // 集中线
    const FOCUS = [
      { a: SNAP, b: SNAP + 0.45, x: 1000, y: 380, c: 'rgba(0,0,0,.8)', r: 360 },
      { a: RAISE - 0.05, b: RAISE + 0.5, x: 1060, y: 460, c: 'rgba(255,255,255,.9)', r: 420 },
      ...(ok ? [{ a: 8.45, b: 9.3, x: PORTAL_POS[0], y: PORTAL_POS[1], c: 'rgba(255,255,255,.95)', r: 260, rush: true }]
        : [{ a: NG_HIT, b: NG_HIT + 0.75, x: CRACK_AT[0], y: CRACK_AT[1], c: 'rgba(0,0,0,.85)', r: 300 }]),
    ];
    const f = FOCUS.find((e) => t >= e.a && t < e.b);
    show(focus, !!f);
    if (f) {
      const k = prog(t, f.a, f.b);
      focus.style.setProperty('--fc', f.c);
      focus.style.setProperty('--fr', `${f.rush ? lerp(420, 40, inCubic(k)) : f.r}px`);
      css(focus, { left: `${f.x}px`, top: `${f.y}px`, transform: `rotate(${rnd(step) * 360}deg)`, opacity: f.rush ? 0.4 + 0.6 * k : 1 - k * k });
    }

    // 成功：光环处的光晕、闪光粒子、キラッ☆
    show(bloom, ok && t >= 7.8 && t < 9.3);
    if (ok) css(bloom, { left: `${PORTAL_POS[0]}px`, top: `${PORTAL_POS[1]}px`, opacity: 0.85 * prog(t, 7.8, 8.9) * (0.85 + 0.15 * Math.sin(tq * 12)), transform: `scale(${lerp(0.4, 1.3, prog(t, 7.8, 9.2))})` });
    const sparkOn = ok && t >= 7.9;
    show(sparkBox, sparkOn);
    if (sparkOn) {
      const burst = t >= ENTER; // 穿门后：星星从中心向外炸开，跟着圆洞一起散开
      const [cx, cy, R] = burst ? [960, 540, lerp(300, 1300, outCubic(prog(t, ENTER, OK_END)))] : [PORTAL_POS[0], PORTAL_POS[1], 560];
      SPARKS.forEach((s, i) => {
        const tw = Math.abs(Math.sin(tq * 4 + s.ph));
        const a = s.ang + tq * 0.4 * (i % 2 ? 1 : -1);
        const gone = 1 - prog(t, OK_END - 0.6, OK_END - 0.1);
        css(s.el, { transform: `translate(${cx + Math.cos(a) * R * s.r - 35}px,${cy + Math.sin(a) * R * s.r * 0.8 - 35}px) scale(${tw * s.sz * prog(t, 7.9, 8.3) * gone * (burst ? 1.4 : 1)})` });
      });
    }
    show(jpKira, ok && t >= 8.05 && t < 8.9);
    if (ok) {
      const k = prog(t, 8.05, 8.3);
      css(jpKira, { left: `${PORTAL_POS[0] + 230}px`, top: `${PORTAL_POS[1] - 380}px`, transform: `rotate(12deg) scale(${outElastic(k)})`, opacity: 1 - prog(t, 8.7, 8.9) });
    }

    // 成功和失败共用：大小姐抬手时的「ドンッ！」
    show(jpDon, t >= RAISE && t < 7.5);
    const dk = prog(t, RAISE, RAISE + 0.2);
    css(jpDon, { transform: `rotate(-8deg) scale(${lerp(2.4, 1, outBack(dk, 2.2))})`, opacity: 1 - prog(t, 7.3, 7.5) });

    // 失败：玻璃裂、ガーン、震惊竖线、ゴゴゴ
    const ngOn = !ok && t >= NG_HIT;
    show(crack, ngOn);
    if (ngOn) {
      const k = outCubic(prog(t, NG_HIT, NG_HIT + 0.25));
      crackPaths.forEach((pp) => { pp.style.strokeDashoffset = 1 - k; });
      crack.style.opacity = 1 - 0.5 * prog(t, NG_HIT + 1, 10);
    }
    show(jpGaan, ngOn && t >= NG_HIT + 0.25);
    if (ngOn) {
      const k = prog(t, NG_HIT + 0.25, NG_HIT + 0.45);
      css(jpGaan, { transform: `rotate(-6deg) translateY(${lerp(-200, 0, outBack(k, 2))}px)`, opacity: k > 0 ? 1 : 0 });
    }
    show(gloom, ngOn);
    if (ngOn) gloom.style.height = `${lerp(0, 620, outCubic(prog(t, NG_HIT + 0.35, NG_HIT + 0.85)))}px`;
    gogos.forEach((g, i) => {
      const on = ngOn && t >= NG_HIT + 0.55 + i * 0.08;
      show(g, on);
      if (on) css(g, { transform: `translate(${noise(step, 30 + i) * 6}px,${noise(step, 40 + i) * 6}px) rotate(${-8 + i * 5}deg)`, opacity: 1 });
    });
    return white;
  }

  // ---------- 和宿主页面通信 ----------
  function emit(state) {
    const msg = { type: 'agentdesk-intro', state, variant: VARIANT };
    try { if (window.parent !== window) window.parent.postMessage(msg, '*'); } catch {}
    window.dispatchEvent(new CustomEvent('agentdesk-intro', { detail: msg }));
  }

  // ---------- 视频同步 ----------
  // 逐帧导出：每帧精确跳到对应的素材帧，并等跳帧完成
  async function syncVideos() {
    const waits = [];
    for (const v of videos) {
      if (!v.active) continue;
      const target = (Math.floor(clamp(v.t, 0, Math.max(0, v.el.duration - 0.1)) * SRC_FPS) + 0.5) / SRC_FPS;
      if (Math.abs(v.el.currentTime - target) < 0.001) continue;
      waits.push(new Promise((r) => { v.el.addEventListener('seeked', r, { once: true }); v.el.currentTime = target; }));
    }
    await Promise.all(waits);
  }
  // 实时播放：正常速度播放视频，只在偏差大时校正；等待循环里来回播时改成逐帧跳
  function syncLive(stepping) {
    for (const v of videos) {
      const el = v.el;
      if (!v.active) { if (!el.paused) el.pause(); continue; }
      const end = Math.max(0, el.duration - 0.05);
      const target = clamp(v.t, 0, end);
      if (stepping || target >= end) {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - target) > 1 / 24 && !el.seeking) el.currentTime = target;
        continue;
      }
      // 视频自己按原生速度播放；和时间轴的小偏差靠微调播放速度慢慢追上，偏差很大（如跳过）才跳帧，避免一卡一卡
      const drift = target - el.currentTime;
      if (Math.abs(drift) > 0.6) { if (!el.seeking) el.currentTime = target; }
      const rate = (TIMING[v.clip]?.rate || 1) * SPEED * (1 + clamp(drift * 0.8, -0.25, 0.25));
      if (Math.abs(el.playbackRate - rate) > 0.01) el.playbackRate = rate;
      if (el.paused) el.play().catch(() => {});
    }
  }

  // ---------- 启动 ----------
  const stage = $('#stage');
  // 预览时完整显示画面；嵌入程序时铺满窗口（多出的边裁掉），避免出现黑边
  const fit = () => {
    const sx = innerWidth / 1920, sy = innerHeight / 1080;
    stage.style.transform = `scale(${RENDER ? 1 : EMBED ? Math.max(sx, sy) : Math.min(sx, sy)})`;
  };
  addEventListener('resize', fit); fit();

  window.DURATION = DURATION;
  window.FPS = FPS;
  window.SPEED = SPEED;   // 导出视频按实际播放速度（render.mjs 读取）
  window.STILLS = { success: [7.0, 8.5, 9.3, 9.7, 10.2, 10.8], fail: [9.4, 9.95] };
  window.ready = (async () => {
    await buildPanels();
    await buildClaude();
    if (!CL.claude_in.placeholder) { SNAP = 5.12; RAISE = 6.7; css(cBubble, { left: '1330px', top: '90px' }); cBubble.className = 'bubble bl'; }
    if (!CL.claude_ok.placeholder) PORTAL_POS = [940, 540];
    if (!CL.claude_ng.placeholder) NG_HIT = 8.85;
    await Promise.all([...document.images].map((im) => im.decode().catch(() => {})));
    await document.fonts.ready;
    render(0);
    return true;
  })();
  window.seek = async (t) => { render(t); await syncVideos(); };

  if (!RENDER) {
    let t = 0, last = null, waitPhase = 0, ended = false, handed = false, frozen = false;
    const tick = (now) => {
      // 程序在下面同时启动，偶尔会占住主线程：按真实流逝时间推进（最多 0.25 秒），不让时间轴落后于正在播放的视频
      const dt = last === null ? 0 : Math.min(0.25, (now - last) / 1000) * SPEED;
      last = now;
      if (frozen) return requestAnimationFrame(tick);
      let stepping = false;
      if (VARIANT === null && t >= WAIT_A) {
        // 还不知道连没连上：在大小姐抬手的这一小段里来回循环
        waitPhase += dt;
        const span = WAIT_B - WAIT_A, p = waitPhase % (2 * span);
        t = WAIT_A + (p < span ? p : 2 * span - p);
        stepping = true;
      } else t += dt;
      const dur = durationOf(VARIANT);
      if (VARIANT === 'success' && t >= ENTER && !handed) { handed = true; emit('handoff'); }
      if (t >= dur) {
        if (!ended) { ended = true; emit(VARIANT === 'success' ? 'done' : 'fail'); }
        if (EMBED) t = dur;
        else if (t >= dur + 1.5) { t = 0; ended = handed = false; }  // 预览：结尾停 1.5 秒后重播
      }
      render(Math.min(t, dur));
      syncLive(stepping || Math.min(t, dur) !== t);
      requestAnimationFrame(tick);
    };
    window.ready.then(() => { emit('ready'); requestAnimationFrame(tick); });

    // 跳过：已知连上就跳到冲门前，仍然走完穿门衔接；失败直接到结尾；还不知道就先跳到等待循环
    const skip = () => {
      if (ended) return;
      const to = VARIANT === 'success' ? SKIP_TO : VARIANT === 'fail' ? durationOf('fail') - 0.01 : WAIT_A;
      if (t < to) { t = to; emit('skip'); }
    };
    window.skipIntro = skip;
    if (EMBED) {
      stage.addEventListener('dblclick', skip);
      addEventListener('keydown', (e) => {
        if (!['Escape', 'Enter', ' '].includes(e.key) || e.target.closest?.('#ngBtns')) return;
        e.preventDefault();
        skip();
      });
    } else stage.addEventListener('click', (e) => { if (!e.target.closest('#ngBtns')) { t = 0; ended = handed = false; } });
    retry.addEventListener('click', () => emit('retry'));
    offline.addEventListener('click', () => emit('offline'));

    // 宿主发来的指令
    addEventListener('message', (e) => {
      const m = e.data;
      if (!m || m.type !== 'agentdesk-intro-cmd') return;
      if (m.cmd === 'result' && t < BRANCH) VARIANT = m.online ? 'success' : 'fail';  // 过了分叉点就不再改结局
      else if (m.cmd === 'status') {
        hostStatus.dataset.text = m.text || '';
        hostStatus.querySelector('span').textContent = m.text || '';
        hostStatus.classList.toggle('warn', !!m.warn);
      } else if (m.cmd === 'rewind') {   // 重试：回到抬手的等待循环，重新等连接结果
        VARIANT = null; t = WAIT_A; waitPhase = 0; ended = handed = false;
      } else if (m.cmd === 'skip') skip();
      else if (m.cmd === 'freeze') { frozen = true; window.seek(Number(m.t) || 0); }
    });
  }
})();
