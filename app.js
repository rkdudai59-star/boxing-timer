(() => {
  'use strict';

  const APP_VERSION = '1.1.0'; // sw.js의 VERSION과 같게 올린다
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const body = document.body;

  // ---------- 설정 ----------
  const LIMITS = {
    roundSec: { min: 15, max: 900, step: 15 },
    restSec: { min: 0, max: 300, step: 15 },
    rounds: { min: 1, max: 30, step: 1 },
    prepSec: { min: 0, max: 60, step: 5 }, // 0이면 준비 카운트다운 없음
  };
  const WARN_SEC = 30;
  const BUILTIN_PRESETS = [
    { id: 'amateur', name: '아마추어', roundSec: 180, restSec: 60, rounds: 3 },
    { id: 'pro', name: '프로', roundSec: 180, restSec: 60, rounds: 12 },
    { id: 'spar', name: '스파링', roundSec: 120, restSec: 30, rounds: 6 },
  ];
  const DEFAULTS = { roundSec: 180, restSec: 60, rounds: 3, prepSec: 10, voice: true, warn: true, volume: 0.8 };
  const KEY_SETTINGS = 'boxingTimer.settings.v1';
  const KEY_PRESETS = 'boxingTimer.presets.v1';

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 저장 불가 환경 */ }
    },
  };

  function clampKey(key, v) {
    const L = LIMITS[key];
    const n = Number(v);
    if (!Number.isFinite(n)) return DEFAULTS[key];
    return Math.min(L.max, Math.max(L.min, Math.round(n / L.step) * L.step));
  }

  const saved = store.get(KEY_SETTINGS, {}) || {};
  // v1.0의 prep(켜기/끄기)을 v1.1의 prepSec(초)로 옮긴다
  if (saved.prepSec === undefined && typeof saved.prep === 'boolean') saved.prepSec = saved.prep ? 10 : 0;
  delete saved.prep;
  const settings = Object.assign({}, DEFAULTS, saved);
  for (const k of Object.keys(LIMITS)) settings[k] = clampKey(k, settings[k]);
  for (const k of ['voice', 'warn']) settings[k] = Boolean(settings[k]);
  settings.volume = Math.min(1, Math.max(0, Number(settings.volume) || 0));

  let customPresets = store.get(KEY_PRESETS, []);
  if (!Array.isArray(customPresets)) customPresets = [];
  customPresets = customPresets.filter(p => p && p.id && p.name).map(p => ({
    id: String(p.id), name: String(p.name),
    roundSec: clampKey('roundSec', p.roundSec), restSec: clampKey('restSec', p.restSec), rounds: clampKey('rounds', p.rounds),
  }));

  const saveSettings = () => store.set(KEY_SETTINGS, settings);
  const savePresets = () => store.set(KEY_PRESETS, customPresets);

  const fmt = sec => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

  // ---------- 효과음 (Web Audio로 직접 합성: 파일 없음) ----------
  const sfx = (() => {
    let ctx = null;
    let master = null;
    let noise = null;

    function ensure() {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = settings.volume;
        master.connect(ctx.destination);
        const len = Math.floor(ctx.sampleRate * 0.1);
        noise = ctx.createBuffer(1, len, ctx.sampleRate);
        const d = noise.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      }
      // iOS: 무음 스위치가 켜져 있어도 소리가 나게
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* 미지원 */ }
      if (ctx.state !== 'running') ctx.resume().catch(() => {});
      return ctx;
    }

    function setVolume(v) { if (master) master.gain.value = v; }

    // 종 한 번 치기: 비배음 성분을 겹쳐 금속성 소리를 낸다
    function strike(t0) {
      const f = 640;
      const partials = [[1, 1, 2.4], [2, .55, 1.8], [2.76, .5, 1.3], [4.07, .35, .9], [5.4, .22, .6], [8.93, .12, .3]];
      const out = ctx.createGain();
      out.gain.value = 0.3;
      out.connect(master);
      for (const [ratio, amp, decay] of partials) {
        const o = ctx.createOscillator();
        o.frequency.value = f * ratio;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(amp, t0 + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);
        o.connect(g);
        g.connect(out);
        o.start(t0);
        o.stop(t0 + decay + 0.05);
      }
      const n = ctx.createBufferSource();
      n.buffer = noise;
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 3000;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.5, t0);
      ng.gain.exponentialRampToValueAtTime(0.001, t0 + 0.03);
      n.connect(hp);
      hp.connect(ng);
      ng.connect(out);
      n.start(t0);
    }

    // 나무 딱딱이 한 번
    function clack(t0) {
      const n = ctx.createBufferSource();
      n.buffer = noise;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 2200;
      bp.Q.value = 3;
      const g = ctx.createGain();
      g.gain.setValueAtTime(1.6, t0);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.06);
      n.connect(bp);
      bp.connect(g);
      g.connect(master);
      n.start(t0);
      n.stop(t0 + 0.08);

      const o = ctx.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(1500, t0);
      o.frequency.exponentialRampToValueAtTime(900, t0 + 0.04);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.5, t0);
      og.gain.exponentialRampToValueAtTime(0.001, t0 + 0.05);
      o.connect(og);
      og.connect(master);
      o.start(t0);
      o.stop(t0 + 0.06);
    }

    return {
      ensure,
      setVolume,
      bell(count = 1) {
        if (!ensure()) return;
        const t = ctx.currentTime + 0.03;
        for (let i = 0; i < count; i++) strike(t + i * 0.42);
      },
      warn() {
        if (!ensure()) return;
        const t = ctx.currentTime + 0.02;
        [0, 0.16, 0.32].forEach(d => clack(t + d));
      },
      beep(freq = 880) {
        if (!ensure()) return;
        const t = ctx.currentTime + 0.01;
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.value = freq;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.45, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
        o.connect(g);
        g.connect(master);
        o.start(t);
        o.stop(t + 0.2);
      },
    };
  })();

  // ---------- 음성 안내 (브라우저 TTS) ----------
  const hasSpeech = 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
  let koVoice = null;
  let sayTimer = 0;
  let speechUnlocked = false;

  function loadVoices() {
    if (!hasSpeech) return;
    const voices = speechSynthesis.getVoices();
    koVoice = voices.find(v => /^ko[-_]KR/i.test(v.lang) && /Yuna|Google|Siri/i.test(v.name))
      || voices.find(v => /^ko/i.test(v.lang)) || null;
  }
  if (hasSpeech) {
    loadVoices();
    speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
  }

  // 말하기가 끝나면 onEnd를 부른다. 음성을 쓸 수 없으면 false를 돌려준다
  function say(text, delay = 0, onEnd) {
    if (!settings.voice || !hasSpeech) return false;
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => {
      if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ko-KR';
      if (koVoice) u.voice = koVoice;
      u.rate = 1.05;
      u.volume = Math.max(0.1, settings.volume);
      if (onEnd) { u.onend = onEnd; u.onerror = onEnd; }
      speechSynthesis.speak(u);
    }, delay);
    return true;
  }
  function cancelSpeech() {
    clearTimeout(sayTimer);
    if (hasSpeech) speechSynthesis.cancel();
  }

  // iOS는 사용자 탭 안에서 한 번 소리를 내야 이후 자동 재생이 된다
  function unlockAudio() {
    sfx.ensure();
    if (hasSpeech && !speechUnlocked) {
      speechUnlocked = true;
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    }
  }

  // ---------- 화면 꺼짐 방지 ----------
  let wakeLock = null;
  let wakeWanted = false;
  let wakeWarned = false;

  function warnWakeOnce() {
    if (wakeWarned) return;
    wakeWarned = true;
    toast('이 환경에서는 화면 꺼짐 방지가 안 됩니다. 폰의 자동 잠금 시간을 늘려 주세요.', 4500);
  }
  async function requestWakeLock() {
    wakeWanted = true;
    if (!('wakeLock' in navigator)) { warnWakeOnce(); return; }
    if (wakeLock || document.visibilityState !== 'visible') return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!wakeWanted) { lock.release().catch(() => {}); return; }
      wakeLock = lock;
      lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
    } catch {
      warnWakeOnce();
    }
  }
  function releaseWakeLock() {
    wakeWanted = false;
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }

  // ---------- 타이머 상태 ----------
  // state: idle | running | paused | done
  // phase: idle | prep | round | rest | done
  const S = { state: 'idle', phase: 'idle', round: 0, endAt: 0, durMs: 0, remainMs: 0, warned: false, announced: false, lastBeep: 0 };
  const now = () => performance.now();

  function phaseDur(phase) {
    if (phase === 'prep') return settings.prepSec;
    if (phase === 'round') return settings.roundSec;
    if (phase === 'rest') return settings.restSec;
    return 0;
  }
  function roundName(r) {
    return r === settings.rounds && settings.rounds > 1 ? '마지막 라운드' : `${r}라운드`;
  }

  function cue(phase, round) {
    if (phase === 'prep') { say('준비'); }
    else if (phase === 'round') { sfx.bell(1); say(`${roundName(round)} 시작`, 800); }
    else if (phase === 'rest') { sfx.bell(3); say('휴식', 1300); }
    else if (phase === 'done') { sfx.bell(3); say('운동 끝. 수고하셨습니다', 1400); }
  }

  // startAt을 이전 단계의 끝 시각으로 넘겨서 오차가 쌓이지 않게 한다
  function enterPhase(phase, round, startAt, quiet) {
    S.phase = phase;
    S.round = round;
    S.durMs = phaseDur(phase) * 1000;
    S.endAt = startAt + S.durMs;
    S.warned = S.durMs <= WARN_SEC * 1000; // 30초 이하 라운드는 경고 없음
    S.announced = false;
    S.lastBeep = 0;
    if (!quiet) cue(phase, round);
  }

  function advance(at, quiet) {
    const { phase, round } = S;
    if (phase === 'prep') enterPhase('round', 1, at, quiet);
    else if (phase === 'round') {
      if (round >= settings.rounds) finish(quiet);
      else if (settings.restSec > 0) enterPhase('rest', round, at, quiet);
      else enterPhase('round', round + 1, at, quiet);
    } else if (phase === 'rest') enterPhase('round', round + 1, at, quiet);
  }

  function finish(quiet) {
    S.state = 'done';
    S.phase = 'done';
    S.remainMs = 0;
    releaseWakeLock();
    if (!quiet) cue('done');
  }

  function tick() {
    if (S.state !== 'running') return;
    const t = now();
    // 백그라운드에서 오래 멈춰 있었다면 지나간 단계를 소리 없이 따라잡는다
    while (S.state === 'running' && t >= S.endAt) advance(S.endAt, t - S.endAt > 1500);
    if (S.state === 'running') {
      const rem = S.endAt - t;
      if (S.phase === 'round' && !S.warned && rem <= WARN_SEC * 1000) {
        S.warned = true;
        if (settings.warn && rem > (WARN_SEC - 3) * 1000) sfx.warn();
      }
      if (S.phase === 'rest' && !S.announced && rem <= 10500) {
        S.announced = true;
        if (S.durMs >= 15000 && rem > 8000) say(`10초 후 ${roundName(S.round + 1)}`);
      }
      if (S.phase === 'prep' || S.phase === 'rest') {
        const sec = Math.ceil(rem / 1000);
        if (sec <= 3 && sec !== S.lastBeep) { S.lastBeep = sec; sfx.beep(); }
      }
    }
    render();
  }

  // ---------- 조작 ----------
  function start() {
    unlockAudio();
    closeSheet();
    S.state = 'running';
    if (settings.prepSec > 0) enterPhase('prep', 0, now(), false);
    else enterPhase('round', 1, now(), false);
    requestWakeLock();
    showHint('화면을 탭하면 일시정지', 2600);
    render();
  }
  function pause() {
    if (S.state !== 'running') return;
    S.remainMs = Math.max(0, S.endAt - now());
    S.state = 'paused';
    render(); // 화면 꺼짐 방지는 일시정지 중에도 유지
  }
  function resume() {
    if (S.state !== 'paused') return;
    unlockAudio();
    S.endAt = now() + S.remainMs;
    S.state = 'running';
    requestWakeLock();
    render();
  }
  function reset() {
    S.state = 'idle';
    S.phase = 'idle';
    S.round = 0;
    cancelSpeech();
    releaseWakeLock();
    render();
  }
  function skip() {
    if (S.state !== 'running' && S.state !== 'paused') return;
    unlockAudio();
    S.state = 'running';
    advance(now(), false);
    if (S.state === 'running') requestWakeLock();
    render();
  }
  function toggle() {
    if (S.state === 'idle' || S.state === 'done') start();
    else if (S.state === 'running') pause();
    else resume();
  }

  // ---------- 렌더링 ----------
  const el = {
    time: $('#time'), label: $('#phaseLabel'), fill: $('#progressFill'), dots: $('#dots'), hint: $('#hint'),
    startLabel: $('#startLabel'), sumRound: $('#sumRound'), sumRest: $('#sumRest'), sumRounds: $('#sumRounds'), sumPrep: $('#sumPrep'),
    idlePresets: $('#idlePresets'), panelPresets: $('#panelPresets'), toast: $('#toast'),
    voiceToggle: $('#voiceToggle'), warnToggle: $('#warnToggle'), volume: $('#volume'),
    testSound: $('#testSound'), testLabel: $('#testLabel'),
  };

  // ---------- 7세그먼트 숫자 (SVG로 직접 그림: 폰트 파일 없음) ----------
  // 획 두께(T)를 굵게 잡아 멀리서도 읽히게 하고, 꺼진 획은 CSS에서 희미하게 남긴다
  const SEG = { W: 56, H: 100, T: 12, G: 1.6, S: 14, C: 16 };
  const DIGIT_SEGS = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', ' ': '' };
  const segDigits = [];
  let shownText = '';

  function buildDisplay() {
    const { W, H, T, G, S: gap, C } = SEG;
    const h = T / 2;
    const hz = (y, x0, x1) => `${x0},${y} ${x0 + h},${y - h} ${x1 - h},${y - h} ${x1},${y} ${x1 - h},${y + h} ${x0 + h},${y + h}`;
    const vt = (x, y0, y1) => `${x},${y0} ${x + h},${y0 + h} ${x + h},${y1 - h} ${x},${y1} ${x - h},${y1 - h} ${x - h},${y0 + h}`;
    const L = h, R = W - h, TOP = h, MID = H / 2, BOT = H - h;
    const polys = {
      a: hz(TOP, L + G, R - G), b: vt(R, TOP + G, MID - G), c: vt(R, MID + G, BOT - G),
      d: hz(BOT, L + G, R - G), e: vt(L, MID + G, BOT - G), f: vt(L, TOP + G, MID - G), g: hz(MID, L + G, R - G),
    };
    const cx = 2 * W + gap + gap / 2 + C / 2;
    const xs = [0, W + gap, cx + C / 2 + gap / 2, cx + C / 2 + gap / 2 + W + gap];
    const total = xs[3] + W;
    const slant = 12; // 기울임으로 생기는 가로 이동량
    const digitSvg = x => `<g transform="translate(${x} 0)">${Object.entries(polys).map(([k, p]) => `<polygon class="sg" data-s="${k}" points="${p}"/>`).join('')}</g>`;
    el.time.innerHTML =
      `<svg viewBox="-12 -12 ${total + slant + 24} ${H + 24}" aria-hidden="true">` +
      `<g transform="translate(${slant} 0) skewX(-7)">` +
      xs.map(digitSvg).join('') +
      `<circle class="col" cx="${cx}" cy="${H * 0.3}" r="${T * 0.55}"/><circle class="col" cx="${cx}" cy="${H * 0.7}" r="${T * 0.55}"/>` +
      `</g></svg>`;
    $$('g g', el.time).forEach(g => {
      const map = {};
      $$('polygon', g).forEach(p => { map[p.dataset.s] = p; });
      segDigits.push(map);
    });
  }

  // 초를 받아 "MM:SS"로 표시. 분의 앞자리 0은 꺼 둔다 (예: " 3:00")
  function setDisplay(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    const text = `${m < 10 ? ' ' : ''}${m}${String(s).padStart(2, '0')}`;
    if (text === shownText) return;
    shownText = text;
    [...text].forEach((ch, i) => {
      const on = DIGIT_SEGS[ch] || '';
      for (const [k, poly] of Object.entries(segDigits[i])) poly.classList.toggle('on', on.includes(k));
    });
    el.time.setAttribute('aria-label', fmt(sec));
  }

  let hintUntil = 0;
  let hintText = '';
  function showHint(text, ms) { hintText = text; hintUntil = now() + ms; }

  let dotsKey = '';
  function renderDots() {
    const n = settings.rounds;
    let done = 0;
    let cur = 0;
    if (S.phase === 'round') { done = S.round - 1; cur = S.round; }
    else if (S.phase === 'rest') done = S.round;
    else if (S.phase === 'done') done = n;
    const key = `${n}|${done}|${cur}`;
    if (key === dotsKey) return;
    dotsKey = key;
    el.dots.innerHTML = Array.from({ length: n }, (_, i) =>
      `<i class="${i < done ? 'on' : ''}${i === cur - 1 ? ' cur' : ''}"></i>`).join('');
  }

  function currentRemain() {
    if (S.state === 'running') return Math.max(0, S.endAt - now());
    if (S.state === 'paused') return S.remainMs;
    return 0;
  }

  function render() {
    body.dataset.state = S.state;
    body.dataset.phase = S.phase;
    const rem = currentRemain();
    const active = S.state === 'running' || S.state === 'paused';

    let shown;
    if (S.state === 'idle') shown = settings.roundSec;
    else if (S.state === 'done') shown = 0;
    else shown = Math.ceil(rem / 1000);
    setDisplay(shown);

    body.classList.toggle('warn', active && S.phase === 'round' && S.durMs > WARN_SEC * 1000 && rem <= WARN_SEC * 1000);

    let label = '대기';
    if (S.phase === 'prep') label = '준비';
    else if (S.phase === 'round') label = `라운드 ${S.round} / ${settings.rounds}`;
    else if (S.phase === 'rest') label = `휴식 · 다음 ${roundName(S.round + 1)}`;
    else if (S.phase === 'done') label = '완료!';
    if (el.label.textContent !== label) el.label.textContent = label;

    const pct = S.state === 'done' ? 100 : active && S.durMs ? (1 - rem / S.durMs) * 100 : 0;
    el.fill.style.width = `${pct.toFixed(2)}%`;

    renderDots();

    let hint = '';
    if (S.state === 'paused') hint = '일시정지 · 화면을 탭하면 계속';
    else if (S.state === 'running' && now() < hintUntil) hint = hintText;
    if (hint) el.hint.textContent = hint;
    el.hint.classList.toggle('show', Boolean(hint));

    el.startLabel.textContent = S.state === 'done' ? '다시 시작' : '시작';
  }

  function presetMatches(p) {
    return p.roundSec === settings.roundSec && p.restSec === settings.restSec && p.rounds === settings.rounds;
  }
  function renderPresets() {
    const list = [...BUILTIN_PRESETS.map(p => ({ ...p, builtin: true })), ...customPresets];
    const chip = (p, withDelete) => `<span class="preset-wrap"><button type="button" class="chip preset${presetMatches(p) ? ' active' : ''}" data-preset="${p.id}"><b>${p.name}</b><small>${fmt(p.roundSec)}/${fmt(p.restSec)} · ${p.rounds}R</small></button>${withDelete && !p.builtin ? `<button type="button" class="del" data-del="${p.id}" aria-label="${p.name} 삭제">×</button>` : ''}</span>`;
    el.idlePresets.innerHTML = list.map(p => chip(p, false)).join('');
    el.panelPresets.innerHTML = list.map(p => chip(p, true)).join('');
  }

  function renderSettings() {
    for (const key of Object.keys(LIMITS)) {
      const row = $(`.row[data-key="${key}"]`);
      const v = settings[key];
      $('output', row).textContent = key === 'rounds' ? `${v}` : key === 'prepSec' ? (v ? `${v}초` : '끔') : fmt(v);
      $('[data-step="-1"]', row).disabled = v <= LIMITS[key].min;
      $('[data-step="1"]', row).disabled = v >= LIMITS[key].max;
    }
    el.sumRound.textContent = fmt(settings.roundSec);
    el.sumRest.textContent = settings.restSec ? fmt(settings.restSec) : '없음';
    el.sumRounds.textContent = settings.rounds;
    el.sumPrep.textContent = settings.prepSec ? `${settings.prepSec}초` : '끔';
    el.voiceToggle.checked = settings.voice;
    el.warnToggle.checked = settings.warn;
    el.volume.value = settings.volume;
    if (!hasSpeech) { el.voiceToggle.disabled = true; el.voiceToggle.closest('.row').title = '이 브라우저는 음성 안내를 지원하지 않습니다'; }
    renderPresets();
  }

  // 설정이 바뀌면 '완료' 화면은 '대기'로 돌아간다
  function settingsChanged() {
    saveSettings();
    if (S.state === 'done') { S.state = 'idle'; S.phase = 'idle'; }
    renderSettings();
    render();
  }

  let toastTimer = 0;
  function toast(msg, ms = 2200) {
    el.toast.textContent = msg;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('show'), ms);
  }

  // ---------- 설정 시트 ----------
  const wideMQ = window.matchMedia('(min-width: 900px) and (orientation: landscape)');
  function openSheet(focusKey) {
    if (!wideMQ.matches) body.classList.add('sheet-open');
    if (focusKey) {
      const row = $(`.row[data-key="${focusKey}"]`);
      if (row) {
        setTimeout(() => row.scrollIntoView({ block: 'center', behavior: 'smooth' }), 60);
        row.classList.add('flash');
        setTimeout(() => row.classList.remove('flash'), 700);
      }
    }
  }
  function closeSheet() { body.classList.remove('sheet-open'); }

  // ---------- 이벤트 ----------
  $('#stage').addEventListener('click', e => {
    if (e.target.closest('button, a, input, label')) return;
    if (S.state === 'running') pause();
    else if (S.state === 'paused') resume();
  });
  $("#startBtn").addEventListener('click', start);
  $('#resumeBtn').addEventListener('click', resume);
  $('#skipBtn').addEventListener('click', skip);

  // 리셋은 실수 방지를 위해 길게 눌러야 한다
  (() => {
    const btn = $('#resetBtn');
    let timer = 0;
    const cancel = () => { clearTimeout(timer); btn.classList.remove('holding'); };
    btn.addEventListener('pointerdown', e => {
      e.preventDefault();
      btn.classList.add('holding');
      timer = setTimeout(() => { cancel(); reset(); }, 700);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => btn.addEventListener(ev, cancel));
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('click', e => { if (e.detail === 0) reset(); }); // 키보드 접근
  })();

  $$('[data-open]').forEach(btn => btn.addEventListener('click', () => openSheet(btn.dataset.open)));
  $('#closeSettings').addEventListener('click', closeSheet);
  $('#scrim').addEventListener('click', closeSheet);

  // +/− 버튼: 누르고 있으면 연속으로 바뀐다
  $$('.row[data-key]').forEach(row => {
    const key = row.dataset.key;
    if (!LIMITS[key]) return;
    $$('button[data-step]', row).forEach(btn => {
      const dir = Number(btn.dataset.step);
      let t1 = 0;
      let t2 = 0;
      const step = () => {
        const next = clampKey(key, settings[key] + dir * LIMITS[key].step);
        if (next === settings[key]) return;
        settings[key] = next;
        settingsChanged();
      };
      const stop = () => { clearTimeout(t1); clearInterval(t2); };
      btn.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        step();
        t1 = setTimeout(() => { t2 = setInterval(step, 90); }, 450);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => btn.addEventListener(ev, stop));
      btn.addEventListener('contextmenu', e => e.preventDefault());
      btn.addEventListener('click', e => { if (e.detail === 0) step(); });
    });
  });

  el.voiceToggle.addEventListener('change', () => { settings.voice = el.voiceToggle.checked; if (!settings.voice) cancelSpeech(); settingsChanged(); });
  el.warnToggle.addEventListener('change', () => { settings.warn = el.warnToggle.checked; settingsChanged(); });
  el.volume.addEventListener('input', () => { settings.volume = Number(el.volume.value); sfx.setVolume(settings.volume); saveSettings(); });

  // 소리 테스트: 재생이 끝날 때까지 버튼을 잠가서 연타로 소리가 겹치지 않게 한다
  let testing = false;
  el.testSound.addEventListener('click', () => {
    if (testing) return;
    testing = true;
    el.testSound.disabled = true;
    el.testLabel.textContent = '재생 중…';
    let fallback = 0;
    const done = () => {
      if (!testing) return;
      testing = false;
      clearTimeout(fallback);
      el.testSound.disabled = false;
      el.testLabel.textContent = '소리 테스트';
    };
    unlockAudio();
    sfx.bell(1);
    setTimeout(() => sfx.warn(), 1400);
    // 음성이 있으면 말이 끝날 때 풀고, 없으면 벨 여운이 끝나는 3초 뒤에 푼다. 8초는 안전장치
    const spoke = say('1라운드 시작', 2200, () => setTimeout(done, 200));
    fallback = setTimeout(done, spoke ? 8000 : 3000);
  });

  function onPresetClick(e) {
    const del = e.target.closest('[data-del]');
    if (del) {
      customPresets = customPresets.filter(p => p.id !== del.dataset.del);
      savePresets();
      renderPresets();
      toast('프리셋을 삭제했습니다');
      return;
    }
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    const p = [...BUILTIN_PRESETS, ...customPresets].find(x => x.id === btn.dataset.preset);
    if (!p) return;
    settings.roundSec = p.roundSec;
    settings.restSec = p.restSec;
    settings.rounds = p.rounds;
    settingsChanged();
  }
  el.idlePresets.addEventListener('click', onPresetClick);
  el.panelPresets.addEventListener('click', onPresetClick);

  $('#savePreset').addEventListener('click', () => {
    const all = [...BUILTIN_PRESETS, ...customPresets];
    const same = all.find(presetMatches);
    if (same) { toast(`이미 '${same.name}' 프리셋과 같습니다`); return; }
    if (customPresets.length >= 8) { toast('프리셋은 8개까지 저장할 수 있습니다'); return; }
    const nums = customPresets.map(p => Number((p.name.match(/(\d+)$/) || [])[1]) || 0);
    const name = `내 프리셋 ${Math.max(0, ...nums) + 1}`;
    customPresets.push({ id: `c${Date.now()}`, name, roundSec: settings.roundSec, restSec: settings.restSec, rounds: settings.rounds });
    savePresets();
    renderPresets();
    toast(`'${name}'으로 저장했습니다`);
  });

  // 전체화면 (노트북·TV용, iOS Safari는 미지원이라 버튼을 숨김)
  const fsBtn = $('#fsBtn');
  const fsEnabled = document.fullscreenEnabled || document.webkitFullscreenEnabled;
  function toggleFullscreen() {
    if (!fsEnabled) return;
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else {
      const root = document.documentElement;
      const req = root.requestFullscreen || root.webkitRequestFullscreen;
      Promise.resolve(req.call(root)).catch(() => {});
    }
  }
  if (fsEnabled) { fsBtn.hidden = false; fsBtn.addEventListener('click', toggleFullscreen); }

  document.addEventListener('keydown', e => {
    if (e.target.matches('input[type="range"]') && e.code !== 'Space') return;
    if (e.code === 'Space') { e.preventDefault(); toggle(); }
    else if (e.key === 'Escape') closeSheet();
    else if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    else if (e.key === 'ArrowRight' && (S.state === 'running' || S.state === 'paused')) { e.preventDefault(); skip(); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (wakeWanted && (S.state === 'running' || S.state === 'paused')) requestWakeLock();
    tick();
  });

  // ---------- 시작 ----------
  $('#version').textContent = `v${APP_VERSION}`;
  buildDisplay();
  renderSettings();
  render();
  setInterval(tick, 100);

  // 서비스 워커: 앱을 다시 열거나 돌아올 때마다 새 버전을 확인한다.
  // 새 버전이 활성화되면, 타이머가 돌고 있지 않을 때만 새로고침해서 적용한다.
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', async () => {
      try {
        const hadController = Boolean(navigator.serviceWorker.controller);
        const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') reg.update().catch(() => {});
        });
        let pendingReload = false;
        const applyUpdate = () => {
          if (S.state === 'idle' || S.state === 'done') location.reload();
          else pendingReload = true;
        };
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController) return; // 첫 설치는 새로고침 불필요
          applyUpdate();
        });
        setInterval(() => {
          if (pendingReload && (S.state === 'idle' || S.state === 'done')) location.reload();
        }, 1000);
      } catch { /* 서비스 워커 없이도 동작 */ }
    });
  }
})();
