/* Суфлёр — интерфейс и логика слежения за речью. */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const now = () => performance.now();

  const LS_SETTINGS = 'tp.settings.v2';
  const LS_TEXT = 'tp.text.v2';

  const DEFAULTS = {
    fontSize: 56,
    lineHeight: 1.4,
    cols: 34,
    lead: 0.36,
    follow: 7,
    theme: 'dark',
    mirrorH: false,
    mirrorV: false,
    lang: 'both',
    engine: 'web',
    micLocal: null,
    micWeb: null
  };

  const LANG_LABEL = { ru: 'RU', en: 'EN', both: 'RU + EN', auto: 'Авто' };
  const WEB_LANGS = { ru: ['ru-RU'], en: ['en-US'], both: ['ru-RU', 'en-US'], auto: ['ru-RU', 'en-US'] };

  const SAMPLE = [
    'Добрый вечер, друзья! Спасибо, что нашли время и пришли сегодня.',
    'Меня зовут Алексей, и последние семь лет я занимаюсь системами распознавания речи. Сегодня я хочу поговорить о том, как технологии меняют нашу способность говорить и слушать друг друга.',
    'Начнём с простого вопроса: сколько раз за сегодняшний день вы разговаривали с машиной? Не набирали текст, а именно говорили — голосом. Уверен, что большинство из вас даже не заметило этого.',
    'Мы привыкли, что голосовой помощник понимает нас не идеально. Но за последние три года ошибка распознавания снизилась почти в пять раз, а скорость ответа уменьшилась до двухсот миллисекунд.',
    'Это значит, что диалог с компьютером становится по-настоящему естественным. И именно поэтому сегодня так важно говорить о качестве звука, о микрофонах и о том, как мы формулируем свои мысли.',
    'Now let me switch to English for a moment. Speech is the most natural interface we have. It carries emotion, intention, and context that no keyboard can reproduce.',
    'When a system can follow your voice in real time, the technology disappears. You stop thinking about the interface and start thinking about the idea you want to share.',
    'Вернёмся к практике. Завтра вы выйдете на сцену, включите микрофон и увидите, как текст сам поедет за вашей речью. Главное — не бояться пауз: суфлёр терпеливо ждёт и никогда не спешит.',
    'Спасибо за внимание. Если остались вопросы, я с удовольствием на них отвечу.'
  ].join('\n\n');

  /* -------------------------------- состояние -------------------------------- */

  let S = loadSettings();

  const st = {
    mode: 'setup',
    words: [],
    paras: [],
    els: [],
    wordY: null,
    wordH: null,
    contentH: 0,
    vh: 0,
    aligner: null,
    pos: 0,
    active: -1,
    scriptId: '',
    command: 0,
    readUpTo: -1,
    listening: false,
    paused: false,
    demo: false,
    engine: 'web',
    localAvailable: false,
    localInfo: null,
    engines: [],
    demoTimer: 0,
    y: 0,
    targetY: 0,
    bias: 0,
    lastMatchTs: 0,
    startTs: 0,
    lastKeys: Object.create(null),
    slideSeen: Object.create(null),
    slideAt: 0,
    slideJumpPos: null,
    rafId: 0,
    lastFrame: 0,
    hudTs: 0,
    wakeLock: null,
    toastTimer: 0,
    hideTimer: 0
  };

  const dom = {};

  /* --------------------------- синхронизация с клиентом --------------------------- */

  let syncWs = null;
  let syncRetry = 0;
  let syncTimer = 0;
  let syncThrottle = 0;
  let sentScriptId = '';
  let lastSyncAt = 0;

  function syncUrl() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host + '/ws/presenter';
  }

  function connectSync() {
    if (syncWs && (syncWs.readyState === 0 || syncWs.readyState === 1)) return;
    let ws;
    try {
      ws = new WebSocket(syncUrl());
    } catch (e) {
      scheduleSyncRetry();
      return;
    }
    syncWs = ws;
    ws.onopen = () => {
      syncRetry = 0;
      publishClientState(true);
    };
    ws.onclose = () => {
      if (syncWs === ws) syncWs = null;
      scheduleSyncRetry();
    };
    ws.onerror = () => {
      try { ws.close(); } catch (e) {}
    };
  }

  function scheduleSyncRetry() {
    clearTimeout(syncTimer);
    syncRetry++;
    syncTimer = setTimeout(connectSync, Math.min(5000, 400 * syncRetry));
  }

  function scriptId() {
    let h = 2166136261;
    const text = dom.script ? dom.script.value : '';
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function publishClientState(withScript) {
    if (st.mode !== 'read') return;
    const t = now();
    if (!withScript && t - lastSyncAt < 45) {
      clearTimeout(syncThrottle);
      syncThrottle = setTimeout(() => publishClientState(false), 50);
      return;
    }
    clearTimeout(syncThrottle);
    lastSyncAt = t;
    if (!syncWs || syncWs.readyState !== 1) return;

    const includeScript = !!withScript || sentScriptId !== st.scriptId;
    const state = {
      type: 'state',
      script_id: st.scriptId,
      active: st.active,
      playing: !!st.listening && !st.paused,
      command: st.command,
      ts: Date.now()
    };
    if (includeScript) {
      state.words = st.words.map((w) => w.raw);
      state.paras = st.paras;
    }
    try {
      syncWs.send(JSON.stringify(state));
      if (includeScript) sentScriptId = st.scriptId;
    } catch (e) {}
  }

  async function openClient() {
    const url = new URL('/client', location.href);
    window.open(url.href, '_blank', 'noopener');
    try {
      const info = await (await fetch('/api/info', { cache: 'no-store' })).json();
      const link = info.lan && info.ips && info.ips.length
        ? 'http://' + info.ips[0] + ':' + info.port + '/client'
        : url.href;
      toast('Клиент: ' + link);
    } catch (e) {
      toast('Клиент открыт в новой вкладке');
    }
  }

  /* --------------------------------- настройки -------------------------------- */

  function loadSettings() {
    try {
      const raw = localStorage.getItem(LS_SETTINGS);
      if (!raw) return Object.assign({}, DEFAULTS);
      const s = Object.assign({}, DEFAULTS, JSON.parse(raw));
      // Раньше слайдер фокуса сохранял проценты (36 вместо 0.36) — исправляем
      // уже сохранённые настройки, иначе строка фокуса уезжает за экран.
      s.lead = Number(s.lead);
      if (!isFinite(s.lead)) s.lead = DEFAULTS.lead;
      if (s.lead > 1) s.lead = s.lead / 100;
      s.lead = clamp(s.lead, 0.1, 0.7);
      return s;
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(LS_SETTINGS, JSON.stringify(S));
    } catch (e) {}
  }

  /* Путь к Python хранится на сервере в settings.json — его читают .bat-файлы. */

  let runtimeSettings = null;

  function showPythonSettings(data) {
    runtimeSettings = data;
    if (!dom.sPythonPath) return;
    dom.sPythonPath.value = data.python_path || '';
    if (dom.sPythonCurrent) dom.sPythonCurrent.textContent = data.current_python || '—';
    if (dom.sPythonStatus) {
      if (!data.python_path) dom.sPythonStatus.textContent = 'встроенный Python';
      else if (data.python_path_exists) dom.sPythonStatus.textContent = 'файл найден';
      else dom.sPythonStatus.textContent = 'файл не найден — будет встроенный';
    }
  }

  async function loadRuntimeSettings() {
    try {
      const data = await (await fetch('/api/settings', { cache: 'no-store' })).json();
      if (data.ok) showPythonSettings(data);
    } catch (e) {
      if (dom.sPythonStatus) dom.sPythonStatus.textContent = 'не удалось прочитать';
    }
  }

  async function saveRuntimePath(path) {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ python_path: path || '' })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || 'ошибка сохранения');
      showPythonSettings(data);
      toast(path ? 'Путь к Python сохранён — перезапустите через .bat' : 'Будет использоваться встроенный Python');
    } catch (e) {
      toast('Не удалось сохранить путь к Python');
    }
  }

  function applySettings() {
    const root = document.documentElement;
    root.style.setProperty('--fs', S.fontSize + 'px');
    root.style.setProperty('--lh', String(S.lineHeight));
    root.style.setProperty('--cols', String(S.cols));
    root.style.setProperty('--lead', String(S.lead));
    root.dataset.theme = S.theme;

    if (dom.stage) {
      dom.stage.classList.toggle('mirror-h', !!S.mirrorH);
      dom.stage.classList.toggle('mirror-v', !!S.mirrorV);
    }
    if (dom.marker) dom.marker.style.top = S.lead * 100 + '%';
    if (dom.langTag) dom.langTag.textContent = LANG_LABEL[S.lang] || 'RU + EN';
    if (dom.mirrorBtn) dom.mirrorBtn.classList.toggle('on', !!(S.mirrorH || S.mirrorV));
    syncInputs();
  }

  function persistText() {
    try {
      localStorage.setItem(LS_TEXT, dom.script.value);
    } catch (e) {}
  }

  /* ------------------------------ экран настройки ----------------------------- */

  function updateStats() {
    const { words } = TPAlign.tokenize(dom.script.value);
    const min = Math.max(1, Math.round(words.length / 130));
    dom.stats.textContent = words.length
      ? words.length + ' ' + plural(words.length, 'слово', 'слова', 'слов') + ' · ~' + min + ' мин'
      : '0 слов · ~0 мин';
  }

  function plural(n, one, few, many) {
    const n10 = n % 10;
    const n100 = n % 100;
    if (n10 === 1 && n100 !== 11) return one;
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
    return many;
  }

  function syncInputs() {
    if (!dom.script) return;
    if (dom.optFont) dom.optFont.value = String(S.fontSize);
    if (dom.fontValue) dom.fontValue.textContent = S.fontSize + ' px';
    if (dom.optMirror) dom.optMirror.checked = !!(S.mirrorH || S.mirrorV);
    if (dom.sFont) dom.sFont.value = String(S.fontSize);
    if (dom.sFontVal) dom.sFontVal.textContent = S.fontSize + ' px';
    if (dom.sLh) dom.sLh.value = String(S.lineHeight);
    if (dom.sLhVal) dom.sLhVal.textContent = S.lineHeight.toFixed(2);
    if (dom.sCols) dom.sCols.value = String(S.cols);
    if (dom.sColsVal) dom.sColsVal.textContent = String(S.cols);
    if (dom.sLead) dom.sLead.value = String(Math.round(S.lead * 100));
    if (dom.sLeadVal) dom.sLeadVal.textContent = Math.round(S.lead * 100) + '%';
    if (dom.sFollow) dom.sFollow.value = String(S.follow);
    if (dom.sFollowVal) dom.sFollowVal.textContent = followLabel(S.follow);
    if (dom.sMirrorH) dom.sMirrorH.checked = !!S.mirrorH;
    if (dom.sMirrorV) dom.sMirrorV.checked = !!S.mirrorV;
    if (dom.sLight) dom.sLight.checked = S.theme === 'light';
    $$('#themeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.theme === S.theme));
    $$('#langSeg button, #sLangSeg button').forEach((b) => b.classList.toggle('on', b.dataset.lang === S.lang));
    $$('#engineSeg button').forEach((b) => b.classList.toggle('on', b.dataset.engine === S.engine));
    if (dom.pauseTxt) dom.pauseTxt.textContent = st.paused ? 'Продолжить' : 'Пауза';
    if (dom.pauseIco) dom.pauseIco.textContent = st.paused ? '▶' : '❚❚';
  }

  function followLabel(v) {
    if (v <= 5) return 'плавно';
    if (v <= 9) return 'средне';
    if (v <= 13) return 'быстро';
    return 'мгновенно';
  }

  function setEngine(engine) {
    S.engine = engine;
    saveSettings();
    syncInputs();
    updateEngineHint();
  }

  function updateEngineHint() {
    const local = S.engine === 'local';
    if (local) {
      if (st.localAvailable) {
        const info = st.localInfo || {};
        const dev =
          info.device && info.device !== '-' && info.device !== 'idle' ? ' (' + info.device + ')' : '';
        let text =
          'Whisper на этом компьютере' + dev +
          '. Работает без интернета, аудио не покидает устройство.';
        if (info.device === 'cpu') {
          const heavy = /turbo|large/i.test(info.model || '');
          text += heavy
            ? ' Считает процессор — с этой моделью текст будет отставать. Запустите start-local.bat с --model small.'
            : ' Считает процессор.';
        }
        dom.engineHint.textContent = text;
      } else {
        dom.engineHint.textContent =
          'Локальный движок не запущен. Запустите start-local.bat — и страница подхватит его автоматически.';
      }
    } else {
      dom.engineHint.textContent =
        'Работает сразу в Edge или Chrome. Нужен интернет: звук распознаётся в облаке браузера.';
    }
    dom.engineBadge.textContent = S.engine === 'local' ? 'локально' : 'онлайн';
    dom.engineBadge.classList.toggle('ok', S.engine === 'local' && st.localAvailable);
  }

  function setLang(lang) {
    if (!LANG_LABEL[lang]) return;
    S.lang = lang;
    saveSettings();
    syncInputs();
    applySettings();
    if (st.listening && !st.demo) restartListening();
  }

  async function detectLocal() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (!res.ok) return;
      const info = await res.json();
      if (!info || !info.ok) return;
      st.localAvailable = true;
      st.localInfo = info;
      const localBtn = $('#engineSeg button[data-engine="local"]');
      if (localBtn) localBtn.disabled = false;
      if (!localStorage.getItem(LS_SETTINGS)) setEngine('local');
      updateEngineHint();
      refreshMicList(false);
    } catch (e) {
      /* статический сервер без API — остаёмся на онлайн-движке */
    }
  }

  /* --------------------------------- микрофон --------------------------------- */

  const micCache = { items: [], defaultLabel: '', mode: null };
  const micTest = { active: false, timer: 0, raf: 0, ctx: null, stream: null };

  function isLocalMicMode() {
    return !!st.localAvailable && S.engine === 'local';
  }

  function micValue() {
    if (isLocalMicMode()) return S.micLocal == null ? '' : 'local:' + S.micLocal;
    return S.micWeb ? 'web:' + S.micWeb : '';
  }

  async function refreshMicList(interactive) {
    const localMode = isLocalMicMode();
    let items = [];
    let defaultLabel = '';

    if (localMode) {
      try {
        const res = await fetch('/api/devices', { cache: 'no-store' });
        const data = await res.json();
        const list = data.devices || [];
        items = list.map((d) => ({
          value: 'local:' + d.index,
          label: d.name + (d.default ? ' · по умолчанию' : '')
        }));
        const def = list.find((d) => d.default);
        defaultLabel = def ? def.name : '';
      } catch (e) {
        items = [];
      }
    } else if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      let inputs = [];
      try {
        inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
      } catch (e) {}
      if (interactive && inputs.some((d) => !d.label) && navigator.mediaDevices.getUserMedia) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach((t) => t.stop());
        } catch (e) {
          toast('Доступ к микрофону не разрешён');
        }
        try {
          inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
        } catch (e) {}
      }
      items = inputs
        .filter((d) => d.deviceId && d.deviceId !== 'default')
        .map((d, i) => ({ value: 'web:' + d.deviceId, label: d.label || 'Микрофон ' + (i + 1) }));
    }

    micCache.items = items;
    micCache.defaultLabel = defaultLabel;
    micCache.mode = localMode ? 'local' : 'web';

    // Выбранное устройство пропало (отключили микрофон) — возвращаемся к системному.
    if (items.length) {
      const current = micValue();
      if (current && !items.some((i) => i.value === current)) {
        if (localMode) S.micLocal = null;
        else S.micWeb = null;
        saveSettings();
      }
    }

    fillMicSelects();
    updateMicHints();
  }

  function fillMicSelects() {
    const value = micValue();
    for (const sel of [dom.micSelect, dom.sMic]) {
      if (!sel) continue;
      const frag = document.createDocumentFragment();
      const first = document.createElement('option');
      first.value = '';
      first.textContent = isLocalMicMode() ? 'Системный по умолчанию' : 'Микрофон Windows по умолчанию';
      frag.appendChild(first);
      for (const it of micCache.items) {
        const o = document.createElement('option');
        o.value = it.value;
        o.textContent = it.label;
        frag.appendChild(o);
      }
      sel.replaceChildren(frag);
      sel.value = value;
      if (sel.value !== value) sel.value = '';
    }
  }

  function updateMicHints() {
    const localMode = isLocalMicMode();
    const chosen = micCache.items.find((i) => i.value === micValue());
    let text;
    if (localMode) {
      text = chosen
        ? 'Распознавание слушает: ' + chosen.label.replace(/ · /g, ', ') + '.'
        : 'Распознавание слушает микрофон Windows по умолчанию' +
          (micCache.defaultLabel ? ': ' + micCache.defaultLabel : '') +
          '.';
    } else if (S.micWeb) {
      text =
        'Выбрано: ' +
        (chosen ? chosen.label : 'устройство') +
        '. Браузер распознаёт речь с микрофона Windows по умолчанию — если это не он, назначьте выбранный устройством по умолчанию.';
    } else {
      text = 'Браузер распознаёт речь с микрофона Windows по умолчанию. Выбор ниже помогает проверить нужное устройство.';
    }
    if (dom.micHint) dom.micHint.textContent = text;
    if (dom.sMicHint) dom.sMicHint.textContent = text;
    if (dom.soundSettingsBtn) dom.soundSettingsBtn.hidden = localMode;
  }

  function onMicChange(value) {
    if (value.indexOf('local:') === 0) {
      const idx = parseInt(value.slice(6), 10);
      S.micLocal = Number.isFinite(idx) ? idx : null;
    } else if (value.indexOf('web:') === 0) {
      S.micWeb = value.slice(4);
    } else if (isLocalMicMode()) {
      S.micLocal = null;
    } else {
      S.micWeb = null;
    }
    saveSettings();
    fillMicSelects();
    updateMicHints();
    stopMicTest();
    if (st.listening && S.engine === 'local') {
      for (const e of st.engines) {
        if (e && e.setDevice) e.setDevice(S.micLocal);
      }
    }
  }

  function setMeter(v) {
    if (!dom.micMeter) return;
    const pct = Math.round(clamp(v, 0, 1) * 100);
    dom.micMeter.style.width = pct + '%';
  }

  // -60 дБ → 0%, 0 дБ → 100%: привычная шкала уровня записи.
  function rmsToLevel(rms) {
    if (!rms || rms <= 0) return 0;
    const db = 20 * Math.log10(rms);
    return clamp((db + 60) / 60, 0, 1);
  }

  function stopMicTest() {
    micTest.active = false;
    clearInterval(micTest.timer);
    clearTimeout(micTest.timer);
    micTest.timer = 0;
    if (micTest.raf) cancelAnimationFrame(micTest.raf);
    micTest.raf = 0;
    if (micTest.stream) {
      micTest.stream.getTracks().forEach((t) => t.stop());
      micTest.stream = null;
    }
    if (micTest.ctx) {
      try {
        micTest.ctx.close();
      } catch (e) {}
      micTest.ctx = null;
    }
    setMeter(0);
    if (dom.micTestBtn) {
      dom.micTestBtn.textContent = 'Проверить';
      dom.micTestBtn.classList.remove('on');
    }
  }

  async function toggleMicTest() {
    if (micTest.active) {
      stopMicTest();
      return;
    }
    if (!isLocalMicMode() && (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)) {
      toast('Браузер не даёт доступ к микрофону');
      return;
    }

    micTest.active = true;
    dom.micTestBtn.textContent = 'Остановить';
    dom.micTestBtn.classList.add('on');

    if (isLocalMicMode()) {
      const poll = async () => {
        if (!micTest.active) return;
        try {
          const q = S.micLocal == null ? '' : '?device=' + S.micLocal;
          const res = await fetch('/api/mic-level' + q, { cache: 'no-store' });
          const data = await res.json();
          if (!micTest.active) return;
          if (data.ok) {
            setMeter(rmsToLevel(data.rms));
          } else {
            setMeter(0);
            if (dom.sMicHint) dom.sMicHint.textContent = 'Микрофон не открылся: ' + (data.error || 'ошибка');
          }
        } catch (e) {}
        if (micTest.active) micTest.timer = setTimeout(poll, 350);
      };
      poll();
      return;
    }

    try {
      const constraints = S.micWeb ? { audio: { deviceId: { exact: S.micWeb } } } : { audio: true };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      if (!micTest.active) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micTest.stream = stream;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      micTest.ctx = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const tick = () => {
        if (!micTest.active) return;
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        setMeter(rmsToLevel(rms));
        micTest.raf = requestAnimationFrame(tick);
      };
      tick();
      refreshMicList(false);
    } catch (e) {
      stopMicTest();
      toast('Не удалось открыть микрофон: ' + (e && (e.name || e.message) ? e.name || e.message : 'ошибка'));
    }
  }

  /* ------------------------------- экран чтения ------------------------------- */

  function renderWords() {
    const frag = document.createDocumentFragment();
    const top = document.createElement('div');
    top.className = 'spacer top';
    frag.appendChild(top);

    for (const idxs of st.paras) {
      const p = document.createElement('p');
      p.className = 'para';
      if (!idxs.length) {
        p.classList.add('gap');
        frag.appendChild(p);
        continue;
      }
      for (const i of idxs) {
        const span = document.createElement('span');
        span.className = 'w';
        span.textContent = st.words[i].raw;
        span.dataset.i = String(i);
        p.appendChild(span);
        p.appendChild(document.createTextNode(' '));
        st.els[i] = span;
      }
      frag.appendChild(p);
    }

    const bottom = document.createElement('div');
    bottom.className = 'spacer bottom';
    frag.appendChild(bottom);

    dom.content.replaceChildren(frag);
  }

  function measure() {
    if (!st.els.length) return;
    const n = st.els.length;
    const lh = parseFloat(getComputedStyle(dom.content).lineHeight) || S.fontSize * S.lineHeight;
    st.wordY = new Float32Array(n);
    st.wordH = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const el = st.els[i];
      st.wordY[i] = el.offsetTop;
      st.wordH[i] = el.offsetHeight || lh;
    }
    st.contentH = dom.content.offsetHeight;
    st.vh = dom.stage.clientHeight;
  }

  function scheduleMeasure() {
    requestAnimationFrame(() => {
      measure();
      updateHud(true);
    });
  }

  function applyActive(idx) {
    if (!st.els.length) return;
    idx = clamp(idx, -1, st.words.length - 1);
    if (idx === st.active) return;
    const prev = st.active;
    st.active = idx;

    if (prev >= 0 && st.els[prev]) st.els[prev].classList.remove('cur');
    if (idx < 0) return;

    const upTo = idx - 1;
    if (upTo > st.readUpTo) {
      for (let i = st.readUpTo + 1; i < idx; i++) {
        if (st.els[i]) st.els[i].classList.add('read');
      }
    } else if (upTo < st.readUpTo) {
      for (let i = Math.max(0, idx); i <= st.readUpTo; i++) {
        if (st.els[i]) st.els[i].classList.remove('read');
      }
    }
    st.readUpTo = upTo;

    const el = st.els[idx];
    if (el) {
      el.classList.remove('read');
      el.classList.add('cur');
    }
    publishClientState(false);
  }

  function frame(ts) {
    if (st.mode !== 'read') {
      st.rafId = 0;
      return;
    }
    st.rafId = requestAnimationFrame(frame);
    const dt = Math.min(0.08, ((ts - (st.lastFrame || ts)) / 1000) || 0.016);
    st.lastFrame = ts;

    // В паузе текст двигается только вручную (колесо, стрелки, перетаскивание):
    // не подтягиваем его к активному слову, чтобы можно было выбрать место.
    if (st.paused) {
      if (ts - st.hudTs > 400) {
        st.hudTs = ts;
        updateHud();
      }
      return;
    }

    try {
    const vh = dom.stage.clientHeight;
    if (st.active >= 0 && st.wordY && st.active < st.wordY.length) {
      st.targetY = st.wordY[st.active] + (st.wordH[st.active] || 40) * 0.5 - vh * S.lead;
    } else {
      st.targetY = 0;
    }

    st.bias *= Math.exp(-dt * 1.5);
    const maxY = Math.max(0, st.contentH - vh * 0.45);
    const goal = clamp(st.targetY + st.bias, 0, maxY);
    const k = 1 - Math.exp(-dt * S.follow);
    st.y += (goal - st.y) * k;
    if (Math.abs(goal - st.y) < 0.15) st.y = goal;
    dom.content.style.transform = 'translate3d(0,' + (-st.y).toFixed(2) + 'px,0)';

    if (ts - st.hudTs > 400) {
      st.hudTs = ts;
      updateHud();
      if (st.active < 0) {
        dom.progressBar.style.width = '0%';
      }
    }
    } catch (err) {
      if (!st.frameError) {
        st.frameError = true;
        console.error('frame', err);
      }
    }
  }

  function startFrameLoop() {
    if (!st.rafId) {
      st.lastFrame = 0;
      st.rafId = requestAnimationFrame(frame);
    }
  }

  function updateHud(force) {
    const n = st.words.length || 1;
    const pct = Math.round((st.pos / n) * 100);
    dom.pct.textContent = pct + '%';
    dom.progressBar.style.width = pct + '%';
    const mins = st.startTs ? (now() - st.startTs) / 60000 : 0;
    const wpm = mins > 0.2 ? Math.round(st.pos / mins) : 0;
    dom.wpm.textContent = wpm ? wpm + ' сл/мин' : '— сл/мин';
  }

  function setStatus(kind, text) {
    dom.pill.dataset.state = kind;
    dom.pillText.textContent = text;
  }

  /* ------------------------------ движки распознавания ------------------------------ */

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  class BrowserRecognizer {
    constructor(cfg) {
      this.lang = cfg.lang;
      this.id = 'web:' + cfg.lang;
      this.cfg = cfg;
      this.running = false;
      this.fatal = false;
      this.delay = 350;
      this.restartTimer = 0;
      this.rotateTimer = 0;
      this.gen = 0;
      this.rec = null;
    }

    start() {
      this.running = true;
      this.fatal = false;
      if (!SR) {
        this.cfg.onStatus(this.id, 'error', 'Браузер не поддерживает Web Speech');
        return;
      }
      this.cfg.onStatus(this.id, 'starting');
      this._open();
    }

    _open() {
      if (!this.running) return;
      let rec;
      try {
        rec = new SR();
      } catch (e) {
        this.cfg.onStatus(this.id, 'error', 'Не удалось запустить распознавание');
        return;
      }
      this.rec = rec;
      this.gen++;
      rec.lang = this.lang;
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        this.delay = 350;
        this.cfg.onStatus(this.id, 'listening');
      };

      rec.onresult = (ev) => {
        const results = ev.results;
        if (!results || !results.length) return;
        let text = '';
        for (let i = 0; i < results.length; i++) {
          const alt = results[i][0];
          if (alt && alt.transcript) text += alt.transcript + ' ';
        }
        const last = results[results.length - 1];
        // Каждый сеанс распознавания начинается с чистого текста, поэтому
        // номер сеанса входит в источник — так счётчик команд не путается
        // между сеансами, когда браузер перезапускает распознаватель.
        this.cfg.onText(text.trim(), !!(last && last.isFinal), this.id + '#' + this.gen);
        if (results.length > 120) this._rotate(0);
      };

      rec.onerror = (ev) => {
        const err = ev.error;
        if (err === 'no-speech' || err === 'aborted') return;
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          this.fatal = true;
          this.running = false;
          this.cfg.onStatus(this.id, 'denied', 'Доступ к микрофону запрещён');
          return;
        }
        if (err === 'audio-capture') {
          this.fatal = true;
          this.running = false;
          this.cfg.onStatus(this.id, 'error', 'Микрофон не найден');
          return;
        }
        if (err === 'network') {
          this.cfg.onStatus(this.id, 'network', 'Нет сети');
          this.delay = Math.min(8000, Math.max(500, this.delay * 2));
          return;
        }
        this.cfg.onStatus(this.id, 'warn', String(err));
      };

      rec.onend = () => {
        this.rec = null;
        if (!this.running || this.fatal) return;
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this._open(), this.delay);
      };

      try {
        rec.start();
      } catch (e) {
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this._open(), 600);
        return;
      }
      this._rotate(90000);
    }

    _rotate(ms) {
      clearTimeout(this.rotateTimer);
      this.rotateTimer = setTimeout(() => {
        if (this.rec && this.running) {
          try {
            this.rec.stop();
          } catch (e) {}
        }
      }, ms);
    }

    stop() {
      this.running = false;
      this.fatal = false;
      clearTimeout(this.restartTimer);
      clearTimeout(this.rotateTimer);
      if (this.rec) {
        try {
          this.rec.abort();
        } catch (e) {}
        this.rec = null;
      }
    }
  }

  class LocalRecognizer {
    constructor(cfg) {
      this.cfg = cfg;
      this.id = 'local';
      this.running = false;
      this.retry = 0;
      this.timer = 0;
      this.ws = null;
    }

    start() {
      this.running = true;
      this.cfg.onStatus(this.id, 'starting');
      this._open();
    }

    _open() {
      if (!this.running) return;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const lang = encodeURIComponent(S.lang);
      const dev = S.micLocal == null ? '' : '&device=' + encodeURIComponent(S.micLocal);
      let ws;
      try {
        ws = new WebSocket(proto + '//' + location.host + '/ws?lang=' + lang + dev);
      } catch (e) {
        this.cfg.onStatus(this.id, 'error', 'Не удалось подключиться к локальному движку');
        return;
      }
      this.ws = ws;

      ws.onopen = () => {
        this.retry = 0;
        // на случай, если микрофон выбрали до подключения
        if (S.micLocal != null) this.setDevice(S.micLocal);
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch (e) {
          return;
        }
        if (msg.type === 'text' && msg.text) {
          this.cfg.onText(msg.text, !!msg.final, this.id);
        } else if (msg.type === 'status') {
          if (msg.state === 'listening') this.cfg.onStatus(this.id, 'listening');
          else if (msg.state === 'loading') this.cfg.onStatus(this.id, 'loading', msg.message || 'Загрузка модели…');
          else if (msg.state === 'error') this.cfg.onStatus(this.id, 'error', msg.message || 'Ошибка движка');
          else if (msg.state === 'paused') this.cfg.onStatus(this.id, 'paused');
        } else if (msg.type === 'model') {
          st.localInfo = Object.assign({}, st.localInfo, {
            device: msg.device,
            compute: msg.compute,
            model: msg.model
          });
          updateEngineHint();
        } else if (msg.type === 'hello') {
          st.localInfo = Object.assign({}, st.localInfo, {
            device: msg.device,
            compute: msg.compute,
            model: msg.model,
            input_device: msg.input_device
          });
          updateEngineHint();
        } else if (msg.type === 'device') {
          const applied = msg.device == null ? null : Number(msg.device);
          if (applied !== S.micLocal) {
            const hadChoice = S.micLocal != null;
            S.micLocal = applied;
            saveSettings();
            refreshMicList(false);
            if (hadChoice && applied == null) {
              toast('Микрофон недоступен — слушаю системный');
            }
          }
        }
      };

      ws.onclose = () => {
        this.ws = null;
        if (!this.running) return;
        this.retry++;
        this.cfg.onStatus(this.id, this.retry > 4 ? 'error' : 'network', 'Переподключение к движку…');
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this._open(), Math.min(5000, 400 * this.retry));
      };

      ws.onerror = () => {};
    }

    setDevice(index) {
      if (this.ws && this.ws.readyState === 1) {
        try {
          this.ws.send(JSON.stringify({ cmd: 'device', value: index == null ? null : index }));
        } catch (e) {}
      }
    }

    stop() {
      this.running = false;
      clearTimeout(this.timer);
      if (this.ws) {
        try {
          this.ws.close();
        } catch (e) {}
        this.ws = null;
      }
    }
  }

  /* --------------------------- статусы движков и запуск --------------------------- */

  const engineStatus = new Map();

  function onEngineStatus(id, kind, msg) {
    engineStatus.set(id, { kind, msg });
    refreshStatus();
  }

  function refreshStatus() {
    const list = Array.from(engineStatus.values());
    if (!list.length) {
      setStatus('idle', 'Готов');
      return;
    }
    const denied = list.find((s) => s.kind === 'denied');
    if (denied) {
      setStatus('error', 'Разрешите микрофон');
      return;
    }
    const errors = list.filter((s) => s.kind === 'error');
    const live = list.filter((s) => s.kind === 'listening');
    if (live.length) {
      const partial = errors.length || list.some((s) => s.kind === 'network');
      setStatus(partial ? 'warn' : 'listening', partial ? 'Слушаю · ' + LANG_LABEL[S.lang] : 'Слушаю · ' + LANG_LABEL[S.lang]);
      return;
    }
    const loading = list.find((s) => s.kind === 'loading');
    if (loading) {
      setStatus('warn', loading.msg || 'Загрузка модели…');
      return;
    }
    if (list.some((s) => s.kind === 'network')) {
      setStatus('warn', 'Нет сети — переподключение');
      return;
    }
    if (errors.length === list.length) {
      setStatus('error', errors[0].msg || 'Ошибка распознавания');
      return;
    }
    setStatus('idle', 'Подключение…');
  }

  function stopEngines() {
    for (const e of st.engines) {
      try {
        e.stop();
      } catch (err) {}
    }
    st.engines = [];
    engineStatus.clear();
    if (st.demoTimer) {
      clearInterval(st.demoTimer);
      st.demoTimer = 0;
    }
    st.listening = false;
  }

  function startListening() {
    stopEngines();
    st.paused = false;
    st.listening = true;
    publishClientState(false);
    dom.stage.classList.remove('paused');
    dom.pauseTxt.textContent = 'Пауза';
    dom.pauseIco.textContent = '❚❚';
    setStatus('idle', 'Запуск…');

    if (st.demo) {
      startDemoLoop();
      return;
    }

    if (S.engine === 'local' && !st.localAvailable) {
      setStatus('warn', 'Локальный движок недоступен');
      toast('Локальный движок не запущен — включён онлайн-режим');
      S.engine = 'web';
      syncInputs();
      updateEngineHint();
    }

    if (S.engine === 'local') {
      const rec = new LocalRecognizer({
        onText: feed,
        onStatus: onEngineStatus
      });
      st.engines.push(rec);
      rec.start();
      return;
    }

    const langs = WEB_LANGS[S.lang] || WEB_LANGS.both;
    for (const lang of langs) {
      const rec = new BrowserRecognizer({
        lang,
        onText: feed,
        onStatus: onEngineStatus
      });
      st.engines.push(rec);
      rec.start();
    }

    if (!SR) {
      setStatus('error', 'Нужен Edge или Chrome');
      toast('Этот браузер не умеет распознавать речь. Откройте страницу в Edge или Chrome.');
    }
  }

  function restartListening() {
    stopEngines();
    startListening();
  }

  function togglePause() {
    if (!st.listening) {
      startListening();
      return;
    }
    if (st.paused) {
      st.paused = false;
      startListening();
    } else {
      st.paused = true;
      stopEngines();
      setStatus('idle', 'Пауза');
      dom.stage.classList.add('paused');
      dom.pauseTxt.textContent = 'Продолжить';
      dom.pauseIco.textContent = '▶';
      toast('Пауза — прокрутите текст и нажмите на слово, чтобы продолжить с него');
    }
    publishClientState(false);
  }

  /* --------------------------------- демо-режим --------------------------------- */

  function startDemoLoop() {
    setStatus('listening', 'Демо без микрофона');
    const t0 = now();
    const base = st.pos;
    if (st.demoTimer) clearInterval(st.demoTimer);
    st.demoTimer = setInterval(() => {
      const elapsed = (now() - t0) / 1000;
      const target = Math.min(st.words.length, base + 2 + Math.floor(elapsed * 2.4));
      if (target >= st.words.length && st.pos >= st.words.length - 1) {
        clearInterval(st.demoTimer);
        st.demoTimer = 0;
        setStatus('idle', 'Демо завершено');
        return;
      }
      const from = Math.max(0, target - 9);
      const toks = [];
      for (let i = from; i < target; i++) {
        let w = st.words[i].norm;
        if (w.length > 5 && Math.random() < 0.09) w = w.slice(0, -1);
        toks.push(w);
      }
      if (toks.length) feed(toks, Math.random() < 0.3, 'demo');
    }, 420);
  }

  /* ------------------------------- сопоставление ------------------------------- */

  // Голосовая команда «следующий слайд»: «следующий» + «слайд» (в любом падеже).
  const isNext = (w) => !!w && w.indexOf('следующ') === 0;
  const isSlide = (w) => !!w && w.indexOf('слайд') === 0;

  function countSlideCommands(tokens) {
    let n = 0;
    for (let i = 0; i + 1 < tokens.length; i++) {
      if (isNext(tokens[i]) && isSlide(tokens[i + 1])) {
        n++;
        i++;
      }
    }
    return n;
  }

  function stripSlideCommands(tokens) {
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      if (isNext(tokens[i]) && isSlide(tokens[i + 1])) {
        i++;
        continue;
      }
      out.push(tokens[i]);
    }
    return out;
  }

  /**
   * Обрабатывает команду в потоке слов. Возвращает слова без команды.
   * Считаем команды в тексте, а не флаг «прозвучало»: распознаватель присылает
   * накопительный текст, и одну и ту же команду он повторяет много раз.
   */
  function handleSlideCommand(tokens, src) {
    const found = countSlideCommands(tokens);
    if (!found) {
      st.slideSeen[src] = 0;
      return tokens;
    }
    const prev = st.slideSeen[src] || 0;
    st.slideSeen[src] = found;
    if (found > prev && now() - st.slideAt > 1200) {
      st.slideAt = now();
      nextSlide();
    }
    return stripSlideCommands(tokens);
  }

  /** Переход к первому слову следующего абзаца (абзацы разделены пустой строкой). */
  function nextSlide() {
    if (!st.aligner || !st.paras.length || !st.words.length) return;
    const current = st.active >= 0 && st.words[st.active] ? st.words[st.active].para : -1;
    let target = -1;
    for (let p = current + 1; p < st.paras.length; p++) {
      if (st.paras[p].length) {
        target = st.paras[p][0];
        break;
      }
    }
    if (target < 0) {
      toast('Это последний абзац');
      return;
    }

    st.aligner.pos = target;
    st.pos = target;
    st.lastMatchTs = now();
    if (!st.startTs) st.startTs = now();
    st.slideJumpPos = target;
    st.slideAt = now();
    applyActive(target);
    snapTo(target);
    updateHud(true);
    st.command++;
    publishClientState(false);
    toast('Следующий абзац');
  }

  /** Мгновенно ставит текст на нужную строку, без проезда через весь сценарий. */
  function snapTo(idx) {
    const vh = dom.stage.clientHeight;
    const maxY = Math.max(0, st.contentH - vh * 0.45);
    const y = st.wordY && idx < st.wordY.length
      ? st.wordY[idx] + (st.wordH[idx] || 40) * 0.5 - vh * S.lead
      : 0;
    st.targetY = y;
    st.y = clamp(y, 0, maxY);
    st.bias = 0;
    dom.content.style.transform = 'translate3d(0,' + (-st.y).toFixed(2) + 'px,0)';
  }

  /** Прокрутка в паузе: текст остаётся там, куда его сдвинули, и не уезжает назад. */
  function scrollFree(dy) {
    const vh = dom.stage.clientHeight;
    const maxY = Math.max(0, st.contentH - vh * 0.45);
    st.y = clamp(st.y + dy, 0, maxY);
    st.targetY = st.y;
    st.bias = 0;
    dom.content.style.transform = 'translate3d(0,' + (-st.y).toFixed(2) + 'px,0)';
  }

  /** Слово в точке (x, y) или ближайшее к ней в пределах небольшого зазора. */
  function wordAtPoint(x, y) {
    let best = -1;
    let bestDist = Infinity;
    for (let i = 0; i < st.els.length; i++) {
      const el = st.els[i];
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const dx = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0);
      const dy = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      if (dx === 0 && dy === 0) return i;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    // Между словами и строками есть зазоры — разрешаем промах на пару пикселей.
    return bestDist <= 28 ? best : -1;
  }

  /** Пауза: выбрали слово, с которого продолжить чтение. */
  function selectResume(idx) {
    if (!st.words.length) return;
    idx = clamp(idx, 0, st.words.length - 1);
    st.aligner.pos = idx;
    st.pos = idx;
    st.lastMatchTs = 0;
    st.slideJumpPos = null;
    // Новое место — как новый старт: не даём старым фразам и командам
    // заблокировать первые слова после продолжения.
    st.lastKeys = Object.create(null);
    st.slideSeen = Object.create(null);
    applyActive(idx);
    snapTo(idx);
    updateHud(true);
    const w = st.words[idx];
    publishClientState(false);
    toast('Продолжим с «' + (w ? w.raw : '') + '»');
  }

  function feed(textOrTokens, isFinal, sourceId) {
    if (!st.words.length) return;
    let tokens = Array.isArray(textOrTokens)
      ? textOrTokens
      : (String(textOrTokens).match(/\S+/g) || []).map(TPAlign.normalizeWord).filter(Boolean);
    if (!tokens.length) return;

    if (!st.demo) {
      tokens = handleSlideCommand(tokens, sourceId || 'default');
      if (!tokens.length) return;
    }

    const key = tokens.slice(-10).join('¦');
    const src = sourceId || 'default';
    if (st.lastKeys[src] === key) return;
    st.lastKeys[src] = key;

    const idle = st.lastMatchTs ? now() - st.lastMatchTs : 0;
    const res = st.aligner.align(tokens, { interim: !isFinal, wide: idle > 6000 });
    if (!res) return;

    const current = st.aligner.pos;
    let target = res.pos;
    const maxAdvance = isFinal ? 40 : 16;
    if (target > current + maxAdvance) target = current + maxAdvance;
    if (target < current - 12) return;
    if (target < current && res.conf < 0.72) return;
    // сразу после перехода по команде не откатываемся в прочитанный абзац:
    // распознаватель ещё присылает накопительный текст предыдущей фразы
    if (st.slideJumpPos != null && now() - st.slideAt < 4000 && target <= st.slideJumpPos) return;

    st.aligner.pos = target;
    st.pos = target;
    st.lastMatchTs = now();
    if (!st.startTs) st.startTs = now();

    applyActive(target - 1);
    updateHud();
  }

  /* ------------------------------- открытие чтения ------------------------------- */

  function beginReading(demo) {
    const { words, paras } = TPAlign.tokenize(dom.script.value);
    if (words.length < 2) {
      toast('Вставьте текст, который будете читать');
      dom.script.focus();
      return;
    }

    stopEngines();
    stopMicTest();
    st.mode = 'read';
    st.demo = !!demo;
    st.engine = S.engine;
    st.words = words;
    st.paras = paras;
    st.els = new Array(words.length);
    st.aligner = new TPAlign.Aligner(words);
    st.scriptId = scriptId();
    st.command = 0;
    st.pos = 0;
    st.active = -1;
    st.readUpTo = -1;
    st.y = 0;
    st.targetY = 0;
    st.bias = 0;
    st.lastMatchTs = 0;
    st.startTs = 0;
    st.lastKeys = Object.create(null);
    st.slideSeen = Object.create(null);
    st.slideAt = 0;
    st.slideJumpPos = null;
    st.hudTs = 0;
    st.paused = false;

    $('.spacer.top'); // no-op
    renderWords();
    dom.setup.classList.add('hidden');
    dom.reader.classList.remove('hidden');
    dom.toast.classList.remove('show');
    dom.sheet.classList.remove('open');
    dom.sheet.setAttribute('aria-hidden', 'true');

    requestAnimationFrame(() => {
      measure();
      dom.content.style.transform = 'translate3d(0,0,0)';
      updateHud(true);
      startFrameLoop();
    });

    connectSync();
    publishClientState(true);
    requestWakeLock();
    startListening();
    setUiVisible(true);
    if (demo) toast('Демо: суфлёр читает пример за вас');
  }

  function exitReader() {
    stopEngines();
    stopMicTest();
    // Клиент остаётся на последнем тексте, но больше не показывает «синхронизацию».
    if (syncWs && syncWs.readyState === 1) {
      try {
        syncWs.send(JSON.stringify({
          type: 'state', script_id: st.scriptId, active: -1,
          playing: false, command: st.command, ts: Date.now()
        }));
      } catch (e) {}
    }
    st.mode = 'setup';
    st.demo = false;
    st.paused = false;
    dom.stage.classList.remove('paused');
    releaseWakeLock();
    dom.reader.classList.add('hidden');
    dom.setup.classList.remove('hidden');
    dom.sheet.classList.remove('open');
    dom.sheet.setAttribute('aria-hidden', 'true');
    setStatus('idle', 'Готов');
    st.active = -1;
    refreshMicList(false);
  }

  function resetReading() {
    if (!st.aligner) return;
    stopEngines();
    st.aligner.reset(0);
    st.pos = 0;
    st.active = -1;
    st.readUpTo = -1;
    st.y = 0;
    st.targetY = 0;
    st.bias = 0;
    st.lastMatchTs = 0;
    st.startTs = 0;
    st.lastKeys = Object.create(null);
    st.slideSeen = Object.create(null);
    st.slideAt = 0;
    st.slideJumpPos = null;
    for (const el of st.els) {
      if (el) el.classList.remove('read', 'cur');
    }
    dom.content.style.transform = 'translate3d(0,0,0)';
    updateHud(true);
    publishClientState(false);
    if (st.listening) startListening();
    toast('В начало текста');
  }

  /* ---------------------------------- сервис ---------------------------------- */

  function toast(text) {
    dom.toast.textContent = text;
    dom.toast.classList.add('show');
    clearTimeout(st.toastTimer);
    st.toastTimer = setTimeout(() => dom.toast.classList.remove('show'), 2600);
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) st.wakeLock = await navigator.wakeLock.request('screen');
    } catch (e) {}
  }

  function releaseWakeLock() {
    if (st.wakeLock) {
      try {
        st.wakeLock.release();
      } catch (e) {}
      st.wakeLock = null;
    }
  }

  function changeFont(delta) {
    S.fontSize = clamp(Math.round((S.fontSize + delta) / 2) * 2, 28, 160);
    applySettings();
    saveSettings();
    scheduleMeasure();
  }

  function toggleMirror() {
    S.mirrorH = !S.mirrorH;
    applySettings();
    saveSettings();
    scheduleMeasure();
    toast(S.mirrorH ? 'Зеркало включено' : 'Зеркало выключено');
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  function toggleSheet(open) {
    const next = open === undefined ? !dom.sheet.classList.contains('open') : !!open;
    dom.sheet.classList.toggle('open', next);
    dom.sheet.setAttribute('aria-hidden', String(!next));
    if (next) refreshMicList(false);
    else stopMicTest();
  }

  function setUiVisible(visible) {
    dom.stage.classList.toggle('hide-cursor', !visible);
    clearTimeout(st.hideTimer);
    if (visible) {
      st.hideTimer = setTimeout(() => dom.stage.classList.add('hide-cursor'), 3500);
    }
  }

  /* ---------------------------------- события ---------------------------------- */

  function bindSegments(container, attr, apply) {
    $$('button', container).forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = btn.dataset[attr];
        if (!value) return;
        apply(value);
        syncInputs();
      });
    });
  }

  function bindEvents() {
    // настройка
    dom.script.addEventListener('input', () => {
      persistText();
      updateStats();
    });
    dom.script.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        beginReading(false);
      }
    });

    dom.fileBtn.addEventListener('click', () => dom.file.click());
    dom.file.addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        dom.script.value = await f.text();
        persistText();
        updateStats();
        toast('Файл загружен: ' + f.name);
      } catch (err) {
        toast('Не удалось прочитать файл');
      }
    });

    dom.script.addEventListener('dragover', (e) => {
      e.preventDefault();
      dom.script.classList.add('drop');
    });
    dom.script.addEventListener('dragleave', () => dom.script.classList.remove('drop'));
    dom.script.addEventListener('drop', async (e) => {
      e.preventDefault();
      dom.script.classList.remove('drop');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      try {
        dom.script.value = await f.text();
        persistText();
        updateStats();
        toast('Файл загружен: ' + f.name);
      } catch (err) {}
    });

    dom.sampleBtn.addEventListener('click', () => {
      dom.script.value = SAMPLE;
      persistText();
      updateStats();
      toast('Пример текста загружен');
    });

    dom.clearBtn.addEventListener('click', () => {
      dom.script.value = '';
      persistText();
      updateStats();
      dom.script.focus();
    });

    dom.startBtn.addEventListener('click', () => beginReading(false));
    dom.clientBtn.addEventListener('click', openClient);
    dom.demoBtn.addEventListener('click', () => {
      if (!dom.script.value.trim()) {
        dom.script.value = SAMPLE;
        persistText();
        updateStats();
      }
      beginReading(true);
    });

    bindSegments(dom.engineSeg, 'engine', (v) => {
      if (v === 'local' && !st.localAvailable) {
        toast('Локальный движок не запущен — пока доступен онлайн-режим');
        return;
      }
      setEngine(v);
      refreshMicList(false);
    });
    bindSegments(dom.langSeg, 'lang', setLang);
    bindSegments(dom.themeSeg, 'theme', (v) => {
      S.theme = v;
      saveSettings();
      applySettings();
    });

    dom.optMirror.addEventListener('change', () => {
      S.mirrorH = dom.optMirror.checked;
      S.mirrorV = false;
      saveSettings();
      applySettings();
    });

    dom.optFont.addEventListener('input', () => {
      S.fontSize = +dom.optFont.value;
      dom.fontValue.textContent = S.fontSize + ' px';
      saveSettings();
      applySettings();
    });

    dom.micSelect.addEventListener('change', () => onMicChange(dom.micSelect.value));
    dom.sMic.addEventListener('change', () => onMicChange(dom.sMic.value));
    dom.micRefresh.addEventListener('click', () => refreshMicList(true));
    dom.sMicRefresh.addEventListener('click', () => refreshMicList(true));
    dom.micTestBtn.addEventListener('click', toggleMicTest);

    dom.sPythonSave.addEventListener('click', () => saveRuntimePath(dom.sPythonPath.value.trim()));
    dom.sPythonBundled.addEventListener('click', () => saveRuntimePath(''));
    dom.sPythonSystem.addEventListener('click', () => {
      const suggested = runtimeSettings && runtimeSettings.suggested_system;
      if (!suggested) {
        toast('Системный Python не найден — укажите путь вручную');
        return;
      }
      dom.sPythonPath.value = suggested;
      saveRuntimePath(suggested);
    });

    // Микрофон подключили/отключили — обновляем список и не держим пропавшее устройство.
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', () => refreshMicList(false));
    }
    window.addEventListener('focus', () => {
      if (S.engine === 'local') refreshMicList(false);
    });

    // чтение
    dom.pauseBtn.addEventListener('click', togglePause);
    dom.resetBtn.addEventListener('click', resetReading);
    dom.fontDownBtn.addEventListener('click', () => changeFont(-4));
    dom.fontUpBtn.addEventListener('click', () => changeFont(4));
    dom.mirrorBtn.addEventListener('click', toggleMirror);
    dom.settingsBtn.addEventListener('click', () => toggleSheet());
    dom.sheetClose.addEventListener('click', () => toggleSheet(false));
    dom.exitBtn.addEventListener('click', exitReader);
    dom.relistenBtn.addEventListener('click', () => {
      restartListening();
      toast('Распознавание перезапущено');
    });

    let wheelAcc = 0;
    dom.stage.addEventListener('wheel', (e) => {
      if (st.mode !== 'read') return;
      // Панель настроек прокручивается сама, текст под ней двигать не нужно.
      if (e.target && e.target.closest && e.target.closest('#sheet')) return;
      e.preventDefault();
      if (st.paused) {
        scrollFree(e.deltaY);
        return;
      }
      wheelAcc += e.deltaY;
      st.bias += e.deltaY * 0.9;
      st.bias = clamp(st.bias, -1200, 1200);
    }, { passive: false });

    // Пауза: перетаскивание текста мышью или пальцем и выбор слова.
    // Слово запоминаем на pointerdown: из-за setPointerCapture последующий
    // click приходит уже на #mirror, и e.target там бесполезен.
    let drag = null;
    let suppressClickAt = 0;

    dom.mirror.addEventListener('pointerdown', (e) => {
      if (st.mode !== 'read' || !st.paused) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const wordEl = e.target && e.target.closest ? e.target.closest('.w') : null;
      let wordIdx = wordEl && wordEl.dataset.i ? parseInt(wordEl.dataset.i, 10) : NaN;
      if (!isFinite(wordIdx)) wordIdx = wordAtPoint(e.clientX, e.clientY);
      drag = { id: e.pointerId, y: e.clientY, base: st.y, moved: false, idx: wordIdx, slop: e.pointerType === 'mouse' ? 4 : 10 };
      try { dom.mirror.setPointerCapture(e.pointerId); } catch (err) {}
      dom.mirror.classList.add('dragging');
    });

    dom.mirror.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.abs(dy) > drag.slop) drag.moved = true;
      if (!drag.moved) return;
      e.preventDefault();
      const vh = dom.stage.clientHeight;
      const maxY = Math.max(0, st.contentH - vh * 0.45);
      st.y = clamp(drag.base - dy, 0, maxY);
      st.targetY = st.y;
      st.bias = 0;
      dom.content.style.transform = 'translate3d(0,' + (-st.y).toFixed(2) + 'px,0)';
    });

    const endDrag = (e, cancelled) => {
      if (!drag || (e && e.pointerId !== drag.id)) return;
      const d = drag;
      drag = null;
      dom.mirror.classList.remove('dragging');
      try { dom.mirror.releasePointerCapture(e.pointerId); } catch (err) {}
      if (cancelled) return;
      if (d.moved) {
        // Это было перетаскивание, а не выбор слова.
        suppressClickAt = now() + 350;
        return;
      }
      if (d.idx >= 0) {
        suppressClickAt = now() + 350;
        selectResume(d.idx);
      }
    };
    dom.mirror.addEventListener('pointerup', (e) => endDrag(e, false));
    dom.mirror.addEventListener('pointercancel', (e) => endDrag(e, true));

    // Запасной путь (клавиатура, программный .click()): обычный click по слову.
    dom.content.addEventListener('click', (e) => {
      if (st.mode !== 'read' || !st.paused) return;
      if (now() < suppressClickAt) return;
      const el = e.target && e.target.closest ? e.target.closest('.w') : null;
      let idx = el && el.dataset.i ? parseInt(el.dataset.i, 10) : NaN;
      if (!isFinite(idx)) idx = wordAtPoint(e.clientX, e.clientY);
      if (idx >= 0) selectResume(idx);
    });

    dom.stage.addEventListener('mousemove', () => setUiVisible(true));
    dom.stage.addEventListener('pointerdown', () => setUiVisible(true));

    // настройки в панели
    const live = (el, key, fmt) => {
      el.addEventListener('input', () => {
        S[key] = +el.value;
        if (fmt) fmt();
        saveSettings();
        applySettings();
        scheduleMeasure();
      });
    };
    live(dom.sFont, 'fontSize', () => (dom.sFontVal.textContent = S.fontSize + ' px'));
    live(dom.sLh, 'lineHeight', () => (dom.sLhVal.textContent = (+S.lineHeight).toFixed(2)));
    live(dom.sCols, 'cols', () => (dom.sColsVal.textContent = String(S.cols)));
    live(dom.sFollow, 'follow', () => (dom.sFollowVal.textContent = followLabel(S.follow)));

    // Слайдер фокуса живёт в процентах, а настройка — в долях экрана,
    // поэтому у него отдельный обработчик (общий live() записал бы 36 вместо 0.36).
    dom.sLead.addEventListener('input', () => {
      S.lead = clamp(+dom.sLead.value / 100, 0.1, 0.7);
      saveSettings();
      applySettings();
      scheduleMeasure();
    });

    bindSegments(dom.sLangSeg, 'lang', setLang);

    dom.sMirrorH.addEventListener('change', () => {
      S.mirrorH = dom.sMirrorH.checked;
      saveSettings();
      applySettings();
      scheduleMeasure();
    });
    dom.sMirrorV.addEventListener('change', () => {
      S.mirrorV = dom.sMirrorV.checked;
      saveSettings();
      applySettings();
      scheduleMeasure();
    });
    dom.sLight.addEventListener('change', () => {
      S.theme = dom.sLight.checked ? 'light' : 'dark';
      saveSettings();
      applySettings();
    });

    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('orientationchange', scheduleMeasure);

    document.addEventListener('keydown', (e) => {
      if (st.mode !== 'read') return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (e.key === 'Escape') e.target.blur();
        return;
      }

      const code = e.code;
      if (code === 'Space') {
        e.preventDefault();
        togglePause();
      } else if (code === 'KeyM') {
        toggleMirror();
      } else if (code === 'KeyF') {
        toggleFullscreen();
      } else if (code === 'KeyS') {
        toggleSheet();
      } else if (code === 'Home' || code === 'Digit0') {
        e.preventDefault();
        resetReading();
      } else if (code === 'Escape') {
        if (dom.sheet.classList.contains('open')) toggleSheet(false);
        else exitReader();
      } else if (code === 'PageDown' || e.key === 'PageDown') {
        e.preventDefault();
        nextSlide();
      } else if (code === 'ArrowDown' || code === 'ArrowRight') {
        e.preventDefault();
        if (st.paused) scrollFree(160);
        else st.bias += 150;
      } else if (code === 'ArrowUp' || code === 'PageUp' || code === 'ArrowLeft') {
        e.preventDefault();
        const step = code === 'PageUp' ? 280 : 160;
        if (st.paused) scrollFree(-step);
        else st.bias -= code === 'PageUp' ? 260 : 150;
      } else if (code === 'Equal' || code === 'NumpadAdd') {
        e.preventDefault();
        changeFont(4);
      } else if (code === 'Minus' || code === 'NumpadSubtract') {
        e.preventDefault();
        changeFont(-4);
      }
    });
  }

  /* ----------------------------------- старт ----------------------------------- */

  function cacheDom() {
    dom.setup = $('#setup');
    dom.reader = $('#reader');
    dom.stage = $('#stage');
    dom.mirror = $('#mirror');
    dom.content = $('#content');
    dom.script = $('#script');
    dom.stats = $('#stats');
    dom.fileBtn = $('#fileBtn');
    dom.file = $('#file');
    dom.sampleBtn = $('#sampleBtn');
    dom.clearBtn = $('#clearBtn');
    dom.startBtn = $('#startBtn');
    dom.demoBtn = $('#demoBtn');
    dom.clientBtn = $('#clientBtn');
    dom.engineSeg = $('#engineSeg');
    dom.engineBadge = $('#engineBadge');
    dom.engineHint = $('#engineHint');
    dom.langSeg = $('#langSeg');
    dom.themeSeg = $('#themeSeg');
    dom.optMirror = $('#optMirror');
    dom.optFont = $('#optFont');
    dom.fontValue = $('#fontValue');
    dom.supportHint = $('#supportHint');
    dom.micSelect = $('#micSelect');
    dom.micHint = $('#micHint');
    dom.micRefresh = $('#micRefresh');
    dom.sMic = $('#sMic');
    dom.sMicHint = $('#sMicHint');
    dom.sMicRefresh = $('#sMicRefresh');
    dom.micTestBtn = $('#micTestBtn');
    dom.micMeter = $('#micMeter');
    dom.soundSettingsBtn = $('#soundSettingsBtn');

    dom.pill = $('#pill');
    dom.pillText = $('#pillText');
    dom.langTag = $('#langTag');
    dom.wpm = $('#wpm');
    dom.pct = $('#pct');
    dom.progressBar = $('#progressBar');
    dom.marker = $('#marker');
    dom.pauseBtn = $('#pauseBtn');
    dom.pauseIco = $('#pauseIco');
    dom.pauseTxt = $('#pauseTxt');
    dom.resetBtn = $('#resetBtn');
    dom.fontDownBtn = $('#fontDownBtn');
    dom.fontUpBtn = $('#fontUpBtn');
    dom.mirrorBtn = $('#mirrorBtn');
    dom.settingsBtn = $('#settingsBtn');
    dom.exitBtn = $('#exitBtn');
    dom.sheet = $('#sheet');
    dom.sheetClose = $('#sheetClose');
    dom.sheetBody = $('.sheet-body');
    dom.toast = $('#toast');

    dom.sFont = $('#sFont');
    dom.sFontVal = $('#sFontVal');
    dom.sLh = $('#sLh');
    dom.sLhVal = $('#sLhVal');
    dom.sCols = $('#sCols');
    dom.sColsVal = $('#sColsVal');
    dom.sLead = $('#sLead');
    dom.sLeadVal = $('#sLeadVal');
    dom.sFollow = $('#sFollow');
    dom.sFollowVal = $('#sFollowVal');
    dom.sLangSeg = $('#sLangSeg');
    dom.sMirrorH = $('#sMirrorH');
    dom.sMirrorV = $('#sMirrorV');
    dom.sLight = $('#sLight');
    dom.sPythonPath = $('#sPythonPath');
    dom.sPythonStatus = $('#sPythonStatus');
    dom.sPythonCurrent = $('#sPythonCurrent');
    dom.sPythonSystem = $('#sPythonSystem');
    dom.sPythonBundled = $('#sPythonBundled');
    dom.sPythonSave = $('#sPythonSave');
    dom.relistenBtn = $('#relistenBtn');
  }

  function init() {
    cacheDom();

    const saved = localStorage.getItem(LS_TEXT);
    if (saved) dom.script.value = saved;

    applySettings();
    updateStats();
    bindEvents();
    updateEngineHint();

    const localBtn = $('#engineSeg button[data-engine="local"]');
    if (localBtn) localBtn.disabled = true;

    if (!SR) {
      dom.supportHint.textContent = 'Для распознавания речи откройте страницу в Microsoft Edge или Google Chrome.';
      dom.startBtn.disabled = false;
    } else {
      dom.supportHint.textContent = 'Совет: наденьте гарнитуру — так распознавание точнее.';
    }

    detectLocal();
    refreshMicList(false);
    loadRuntimeSettings();

    // для отладки и автотестов
    window.TP = { st, S, feed, beginReading, exitReader, resetReading, applySettings, measure, refreshMicList, onMicChange };
    window.__TP_READY__ = true;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
