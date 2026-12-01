(() => {
  'use strict';

  const APP_VERSION = '1.3.0'; // sw.js의 VERSION과 같게 올린다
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
  const DEFAULTS = { roundSec: 180, restSec: 60, rounds: 3, prepSec: 10, voiceMode: 'ko', bell: 'real', warn: true, volume: 0.8, shake: 'off' };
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

  // 값은 1초(1라운드) 단위로 저장한다. step은 +/− 버튼이 움직이는 간격일 뿐이다
  function clampKey(key, v) {
    const L = LIMITS[key];
    const n = Number(v);
    if (!Number.isFinite(n)) return DEFAULTS[key];
    return Math.min(L.max, Math.max(L.min, Math.round(n)));
  }
  // +/−는 step의 배수로 맞춰 움직인다 (예: 2:47 → + 3:00, − 2:45)
  function stepValue(key, v, dir) {
    const s = LIMITS[key].step;
    const next = dir > 0 ? Math.floor(v / s) * s + s : Math.ceil(v / s) * s - s;
    return clampKey(key, next);
  }

  const saved = store.get(KEY_SETTINGS, {}) || {};
  // v1.0의 prep(켜기/끄기)을 v1.1의 prepSec(초)로 옮긴다
  if (saved.prepSec === undefined && typeof saved.prep === 'boolean') saved.prepSec = saved.prep ? 10 : 0;
  delete saved.prep;
  // v1.1의 voice(켜기/끄기)를 v1.2의 voiceMode(끔/한국어/영어)로 옮긴다
  if (saved.voiceMode === undefined && typeof saved.voice === 'boolean') saved.voiceMode = saved.voice ? 'ko' : 'off';
  delete saved.voice;
  const settings = Object.assign({}, DEFAULTS, saved);
  for (const k of Object.keys(LIMITS)) settings[k] = clampKey(k, settings[k]);
  settings.warn = Boolean(settings.warn);
  const pick = (k, allowed) => { if (!allowed.includes(settings[k])) settings[k] = DEFAULTS[k]; };
  pick('shake', ['off', 'pause', 'reset']);
  pick('voiceMode', ['off', 'ko', 'en']);
  pick('bell', ['real', 'synth', 'electric']);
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

  // ---------- 효과음 (녹음 파일 + Web Audio 합성) ----------
  const VOICE_ROUNDS = 12; // 영어 녹음이 있는 라운드 수
  const SAMPLE_URLS = {
    bell: 'sounds/bell.m4a',
    next_round: 'sounds/voice/next_round.mp3',
    final_round: 'sounds/voice/final_round.mp3',
  };
  for (let i = 1; i <= VOICE_ROUNDS; i++) SAMPLE_URLS[`round${i}`] = `sounds/voice/round${i}.mp3`;

  const sfx = (() => {
    let ctx = null;
    let master = null;
    let noise = null;
    const buffers = {};
    const loading = {};
    const clips = new Set(); // 재생 중인 음성 (리셋하면 멈춤)

    function ensure() {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
        master = ctx.createGain();
        master.gain.value = settings.volume;
        // 종이 겹쳐 울릴 때 소리가 깨지지 않게 컴프레서를 거친다
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -6;
        comp.ratio.value = 8;
        master.connect(comp);
        comp.connect(ctx.destination);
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

    // 녹음 파일을 한 번만 받아서 디코딩해 둔다
    function load(name) {
      if (buffers[name]) return Promise.resolve(buffers[name]);
      if (loading[name]) return loading[name];
      if (!ensure() || !SAMPLE_URLS[name]) return Promise.resolve(null);
      loading[name] = fetch(SAMPLE_URLS[name])
        .then(r => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); })
        .then(ab => new Promise((res, rej) => {
          const p = ctx.decodeAudioData(ab, res, rej); // 구형 Safari는 콜백 방식만 지원
          if (p && p.then) p.then(res, rej);
        }))
        .then(b => { buffers[name] = b; return b; })
        .catch(() => { delete loading[name]; return null; });
      return loading[name];
    }
    function playBuffer(name, t0, gain = 1, track = false) {
      const b = buffers[name];
      if (!b) return 0;
      const s = ctx.createBufferSource();
      s.buffer = b;
      const g = ctx.createGain();
      g.gain.value = gain;
      s.connect(g);
      g.connect(master);
      s.start(t0);
      if (track) { clips.add(s); s.onended = () => clips.delete(s); }
      return b.duration;
    }

    // 전기 벨: 작은 금속 종을 초당 22번 두드리는 "따르르릉"
    function hammer(t0) {
      const f = 1150;
      const out = ctx.createGain();
      out.gain.value = 0.16;
      out.connect(master);
      for (const [ratio, amp, decay] of [[1, 1, .12], [2.32, .6, .09], [4.25, .4, .06], [6.1, .25, .04]]) {
        const o = ctx.createOscillator();
        o.frequency.value = f * ratio;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(amp, t0 + 0.002);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + decay);
        o.connect(g);
        g.connect(out);
        o.start(t0);
        o.stop(t0 + decay + 0.02);
      }
    }
    function electric(t0, count) {
      const burst = 0.9;
      const gap = 0.25;
      for (let k = 0; k < count; k++) {
        const tb = t0 + k * (burst + gap);
        for (let t = tb; t < tb + burst; t += 1 / 22) hammer(t);
      }
    }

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
      load,
      // count: 라운드 시작 1번, 라운드 끝 3번
      bell(count = 1) {
        if (!ensure()) return;
        const t = ctx.currentTime + 0.03;
        if (settings.bell === 'real') {
          if (buffers.bell) {
            for (let i = 0; i < count; i++) playBuffer('bell', t + i * 0.45, count > 1 ? 0.7 : 1);
            return;
          }
          load('bell'); // 아직 못 받았으면 이번엔 합성 벨로 대신한다
        }
        if (settings.bell === 'electric') { electric(t, count); return; }
        for (let i = 0; i < count; i++) strike(t + i * 0.42);
      },
      // 녹음된 음성을 delay초 뒤에 재생한다. 재생 길이(초)를 돌려준다
      async clip(name, delay = 0) {
        if (!ensure()) return 0;
        const b = await load(name);
        if (!b) return 0;
        return playBuffer(name, ctx.currentTime + delay, 1, true);
      },
      stopClips() {
        clips.forEach(s => { try { s.stop(); } catch { /* 이미 끝남 */ } });
        clips.clear();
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
    if (settings.voiceMode !== 'ko' || !hasSpeech) return false;
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => {
      if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'ko-KR';
      if (koVoice) u.voice = koVoice;
      u.rate = 1.05;
      u.volume = Math.max(0.1, settings.volume);
      // 음성 엔진이 멈춰 있는 브라우저(예: 일부 앱 내장 브라우저)는 시작 신호가 오지 않는다.
      // 2.5초 안에 시작하지 않으면 큐를 비우고 안내를 한 번 띄운다
      let started = false;
      let finished = false;
      const finish = () => { if (finished) return; finished = true; clearTimeout(watch); if (onEnd) onEnd(); };
      const watch = setTimeout(() => {
        if (started) return;
        speechSynthesis.cancel();
        warnSpeechOnce();
        finish();
      }, 2500);
      u.onstart = () => { started = true; };
      u.onend = finish;
      u.onerror = finish;
      speechSynthesis.speak(u);
    }, delay);
    return true;
  }
  let speechWarned = false;
  function warnSpeechOnce() {
    if (speechWarned) return;
    speechWarned = true;
    toast('이 브라우저에서는 한국어 음성이 나오지 않습니다. 폰의 크롬·사파리에서 열거나 영어 음성을 써 주세요.', 5000);
  }
  function cancelSpeech() {
    clearTimeout(sayTimer);
    if (hasSpeech) speechSynthesis.cancel();
    sfx.stopClips();
  }

  // 영어 녹음 선택: 마지막 라운드 → final round, 1~12 → round N, 13 이상 → next round
  function enRoundClip(r) {
    if (r === settings.rounds && settings.rounds > 1) return 'final_round';
    if (r <= VOICE_ROUNDS) return `round${r}`;
    return 'next_round';
  }
  // 지금 설정에 필요한 녹음 파일을 미리 받아 둔다
  function preloadSounds() {
    if (settings.bell === 'real') sfx.load('bell');
    if (settings.voiceMode === 'en') {
      const n = Math.min(settings.rounds, VOICE_ROUNDS);
      for (let i = 1; i <= n; i++) sfx.load(`round${i}`);
      sfx.load('next_round');
      sfx.load('final_round');
    }
  }

  // iOS는 사용자 탭 안에서 한 번 소리를 내야 이후 자동 재생이 된다
  function unlockAudio() {
    sfx.ensure();
    preloadSounds();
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

  // 영어 녹음은 라운드 시작에만 나온다 (준비·휴식·완료 녹음은 없음)
  // 녹음 내용: round1~12 = "Round N", next_round = "Next round, fight", final_round = "Final round, fight"
  function cue(phase, round) {
    if (phase === 'prep') { say('준비'); }
    else if (phase === 'round') {
      sfx.bell(1);
      if (settings.voiceMode === 'en') sfx.clip(enRoundClip(round), 0.9);
      else say(`${roundName(round)} 시작`, 800);
    }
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
        // 영어 모드는 휴식 중에 음성을 내지 않는다 (녹음 파일에 "fight"까지 들어 있음)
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
    requestMotionPermission();
    hideUndo();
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
  // 리셋은 바로 실행하고, 5초 동안 되돌릴 수 있게 직전 상태를 보관한다
  let undoSnap = null;
  let undoTimer = 0;
  const UNDO_SEC = 5;

  function reset() {
    const wasActive = S.state === 'running' || S.state === 'paused';
    if (wasActive) undoSnap = { ...S, remainMs: currentRemain() };
    S.state = 'idle';
    S.phase = 'idle';
    S.round = 0;
    cancelSpeech();
    releaseWakeLock();
    render();
    if (wasActive) showUndo();
  }
  function showUndo() {
    const bar = $('#undoBar');
    let left = UNDO_SEC;
    $('#undoCount').textContent = left;
    bar.hidden = false;
    body.classList.add('undo-open');
    clearInterval(undoTimer);
    undoTimer = setInterval(() => {
      left -= 1;
      $('#undoCount').textContent = left;
      if (left <= 0) hideUndo();
    }, 1000);
  }
  function hideUndo() {
    clearInterval(undoTimer);
    $('#undoBar').hidden = true;
    body.classList.remove('undo-open');
    undoSnap = null;
  }
  // 되돌리면 일시정지 상태로 복원한다. 계속하려면 탭하거나 '계속'을 누른다
  function undoReset() {
    if (!undoSnap) return;
    Object.assign(S, undoSnap);
    S.state = 'paused';
    hideUndo();
    requestWakeLock();
    render();
    toast('리셋 전으로 되돌렸습니다 · 일시정지 상태');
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
    warnToggle: $('#warnToggle'), volume: $('#volume'),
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
    el.warnToggle.checked = settings.warn;
    el.volume.value = settings.volume;
    renderSeg('shakeSeg', settings.shake);
    renderSeg('voiceSeg', settings.voiceMode);
    renderSeg('bellSeg', settings.bell);
    if (!hasSpeech) $('#voiceSeg [data-value="ko"]').disabled = true; // 한국어는 브라우저 TTS가 필요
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

  // 바텀시트 윗부분(손잡이·제목)을 아래로 끌면 닫힌다.
  // 90px 넘게 끌거나 빠르게 튕기면 닫히고, 아니면 제자리로 돌아간다.
  (() => {
    const sheet = $('#settings');
    const scrim = $('#scrim');
    const DRAG_START = 6;     // 이만큼 움직여야 끌기로 본다 (그 전엔 '완료' 버튼 탭으로 처리)
    const CLOSE_DIST = 90;    // px
    const CLOSE_SPEED = 0.6;  // px/ms
    let active = false;
    let dragging = false;
    let startY = 0;
    let dy = 0;
    let t0 = 0;
    let pid = null;

    function onDown(e) {
      if (wideMQ.matches || !body.classList.contains('sheet-open')) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      active = true;
      dragging = false;
      startY = e.clientY;
      dy = 0;
      t0 = performance.now();
      pid = e.pointerId;
      // 빠르게 끌어 영역을 벗어나도 움직임을 놓치지 않게 바로 붙잡는다.
      // 단, '완료' 버튼 위에서는 붙잡지 않는다 (붙잡으면 버튼 클릭이 사라짐)
      if (!e.target.closest('button')) {
        try { e.currentTarget.setPointerCapture(pid); } catch { /* 무시 */ }
      }
    }
    function onMove(e) {
      if (!active || e.pointerId !== pid) return;
      dy = Math.max(0, e.clientY - startY);
      if (!dragging && dy > DRAG_START) {
        dragging = true;
        sheet.classList.add('dragging');
        try { e.currentTarget.setPointerCapture(pid); } catch { /* 무시 */ }
      }
      if (dragging) {
        sheet.style.transform = `translateY(${dy}px)`;
        scrim.style.opacity = String(Math.max(0, 1 - dy / sheet.offsetHeight));
      }
    }
    function onUp() {
      if (!active) return;
      active = false;
      if (!dragging) return;
      const speed = dy / Math.max(1, performance.now() - t0);
      sheet.classList.remove('dragging');
      sheet.style.transform = '';
      scrim.style.opacity = '';
      if (dy > CLOSE_DIST || speed > CLOSE_SPEED) closeSheet();
    }
    $$('#settings .handle, #settings .panel-head').forEach(zone => {
      zone.addEventListener('pointerdown', onDown);
      zone.addEventListener('pointermove', onMove);
      zone.addEventListener('pointerup', onUp);
      zone.addEventListener('pointercancel', onUp);
    });
  })();

  // ---------- 이벤트 ----------
  $('#stage').addEventListener('click', e => {
    if (e.target.closest('button, a, input, label')) return;
    if (S.state === 'running') pause();
    else if (S.state === 'paused') resume();
  });
  $("#startBtn").addEventListener('click', start);
  $('#resumeBtn').addEventListener('click', resume);
  $('#skipBtn').addEventListener('click', skip);

  $('#resetBtn').addEventListener('click', reset);
  $('#undoBtn').addEventListener('click', undoReset);

  // ---------- 흔들기 ----------
  // 가속도가 기준을 넘는 순간(피크)을 세서, 짧은 시간 안에 여러 번이면 흔든 것으로 본다.
  // 리셋은 잘못 인식되면 손해가 크므로 더 많이, 더 오래 흔들어야 한다.
  const SHAKE = {
    threshold: 14,                       // m/s² (중력 제외). 걷기·가볍게 드는 동작은 보통 이보다 작다
    minGapMs: 110,                       // 한 번의 흔들림을 두 번 세지 않기 위한 간격
    pause: { peaks: 4, windowMs: 1000 },
    reset: { peaks: 6, windowMs: 1500 },
    cooldownMs: 1500,
  };
  const shake = { peaks: [], last: 0, cooldownUntil: 0 };
  let motionListening = false;
  let motionPermission = typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function' ? 'unknown' : 'granted';

  function onMotion(e) {
    if (settings.shake === 'off' || (S.state !== 'running' && S.state !== 'paused')) return;
    let x, y, z, g = 0;
    const a = e.acceleration;
    if (a && a.x != null) ({ x, y, z } = a);
    else {
      const b = e.accelerationIncludingGravity;
      if (!b || b.x == null) return;
      ({ x, y, z } = b);
      g = 9.81;
    }
    const mag = Math.abs(Math.sqrt(x * x + y * y + z * z) - g);
    const t = now();
    if (t < shake.cooldownUntil) return;
    if (mag > SHAKE.threshold && t - shake.last > SHAKE.minGapMs) {
      shake.peaks.push(t);
      shake.last = t;
    }
    const rule = SHAKE[settings.shake];
    shake.peaks = shake.peaks.filter(p => t - p < rule.windowMs);
    if (shake.peaks.length >= rule.peaks) {
      shake.peaks = [];
      shake.cooldownUntil = t + SHAKE.cooldownMs;
      onShake();
    }
  }
  function onShake() {
    if (navigator.vibrate) navigator.vibrate(120);
    if (settings.shake === 'reset') reset();
    else if (S.state === 'running') { pause(); toast('흔들기: 일시정지'); }
    else if (S.state === 'paused') { resume(); toast('흔들기: 계속'); }
  }
  function startMotion() {
    if (motionListening || motionPermission !== 'granted' || !('DeviceMotionEvent' in window)) return;
    window.addEventListener('devicemotion', onMotion);
    motionListening = true;
  }
  // iOS는 사용자가 탭한 순간에 권한을 요청해야 한다. Android는 권한 없이 바로 된다
  function requestMotionPermission() {
    if (settings.shake === 'off') return;
    if (motionPermission === 'unknown') {
      DeviceMotionEvent.requestPermission()
        .then(r => {
          motionPermission = r === 'granted' ? 'granted' : 'denied';
          if (motionPermission === 'granted') startMotion();
          else toast('동작 센서 권한이 없어 흔들기를 쓸 수 없습니다', 3500);
        })
        .catch(() => { motionPermission = 'denied'; });
    } else startMotion();
  }

  function renderSeg(id, value) {
    $$(`#${id} button`).forEach(b => b.setAttribute('aria-checked', String(b.dataset.value === value)));
  }
  $$('#shakeSeg button').forEach(b => b.addEventListener('click', () => {
    settings.shake = b.dataset.value;
    shake.peaks = [];
    settingsChanged();
    requestMotionPermission();
    if (settings.shake !== 'off' && !('DeviceMotionEvent' in window)) toast('이 기기는 동작 센서를 지원하지 않습니다', 3000);
  }));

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
        const next = stepValue(key, settings[key], dir);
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

  $$('#voiceSeg button').forEach(b => b.addEventListener('click', () => {
    settings.voiceMode = b.dataset.value;
    cancelSpeech();
    settingsChanged();
    unlockAudio(); // 영어 녹음 미리 받기
  }));
  $$('#bellSeg button').forEach(b => b.addEventListener('click', async () => {
    settings.bell = b.dataset.value;
    settingsChanged();
    unlockAudio();
    if (settings.bell === 'real') await sfx.load('bell');
    sfx.bell(1); // 미리듣기
  }));
  el.warnToggle.addEventListener('change', () => { settings.warn = el.warnToggle.checked; settingsChanged(); });
  el.volume.addEventListener('input', () => { settings.volume = Number(el.volume.value); sfx.setVolume(settings.volume); saveSettings(); });

  // 소리 테스트: 재생이 끝날 때까지 버튼을 잠가서 연타로 소리가 겹치지 않게 한다
  let testing = false;
  el.testSound.addEventListener('click', async () => {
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
    if (settings.bell === 'real') await sfx.load('bell');
    sfx.bell(1);
    setTimeout(() => sfx.warn(), 1400);
    // 음성이 끝나면 버튼을 푼다. 음성이 없으면 3초 뒤, 8초는 안전장치
    if (settings.voiceMode === 'en') {
      const dur = await sfx.clip('round1', 2.2);
      fallback = setTimeout(done, dur ? (2.2 + dur) * 1000 + 300 : 3000);
    } else {
      const spoke = say('1라운드 시작', 2200, () => setTimeout(done, 200));
      fallback = setTimeout(done, spoke ? 8000 : 3000);
    }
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

  // ---------- 숫자 휠 팝업 ----------
  // 바깥(어두운 부분)이나 취소를 누르면 저장하지 않고 닫는다. 확인을 눌러야 적용된다.
  const picker = (() => {
    const ROW_H = 44;
    const root = $('#picker');
    const wheelsEl = $('#wheels');
    const valueEl = $('#pickerValue');
    const hintEl = $('#pickerHint');
    const LABELS = { roundSec: '라운드 시간', restSec: '휴식 시간', rounds: '라운드 수', prepSec: '준비 카운트다운' };
    const isTime = key => key === 'roundSec' || key === 'restSec';
    let key = null;
    let wheels = []; // { el, values, idx }
    let lastFocus = null;

    const show = (k, v) => (k === 'rounds' ? `${v}라운드` : k === 'prepSec' ? (v ? `${v}초` : '끔') : fmt(v));

    function buildWheel(values, label, unit) {
      const col = document.createElement('div');
      col.className = 'wheel-col';
      const el = document.createElement('div');
      el.className = 'wheel';
      el.tabIndex = 0;
      el.setAttribute('role', 'listbox');
      el.setAttribute('aria-label', unit);
      el.innerHTML = `<div class="wheel-pad"></div>${values.map((v, i) => `<div class="wheel-item" role="option" data-i="${i}">${label(v)}</div>`).join('')}<div class="wheel-pad"></div>`;
      col.append(el);
      if (unit) {
        const u = document.createElement('span');
        u.className = 'wheel-unit';
        u.textContent = unit;
        col.append(u);
      }
      const w = { el, values, idx: 0 };
      let settleTimer = 0;
      el.addEventListener('scroll', () => {
        const i = Math.max(0, Math.min(values.length - 1, Math.round(el.scrollTop / ROW_H)));
        if (i !== w.idx) {
          w.idx = i;
          markSel(w);
          if (navigator.vibrate) { try { navigator.vibrate(4); } catch { /* 무시 */ } }
          update(false);
        }
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => update(true), 140); // 멈춘 뒤 범위 밖이면 맞춰 준다
      }, { passive: true });
      el.addEventListener('click', e => {
        const item = e.target.closest('.wheel-item');
        if (item) scrollTo(w, Number(item.dataset.i), true);
      });
      el.addEventListener('keydown', e => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          scrollTo(w, w.idx + (e.key === 'ArrowDown' ? 1 : -1), true);
        }
      });
      return { col, w };
    }
    function markSel(w) {
      w.el.querySelectorAll('.wheel-item.sel').forEach(n => n.classList.remove('sel'));
      w.el.querySelector(`.wheel-item[data-i="${w.idx}"]`)?.classList.add('sel');
    }
    function scrollTo(w, i, smooth) {
      i = Math.max(0, Math.min(w.values.length - 1, i));
      w.idx = i;
      markSel(w);
      w.el.scrollTo({ top: i * ROW_H, behavior: smooth ? 'smooth' : 'auto' });
    }

    function current() {
      if (isTime(key)) return wheels[0].values[wheels[0].idx] * 60 + wheels[1].values[wheels[1].idx];
      return wheels[0].values[wheels[0].idx];
    }
    function setWheels(v) {
      if (isTime(key)) {
        scrollTo(wheels[0], wheels[0].values.indexOf(Math.floor(v / 60)), false);
        scrollTo(wheels[1], v % 60, false);
      } else {
        scrollTo(wheels[0], wheels[0].values.indexOf(v), false);
      }
    }
    // 휠 조합이 범위를 벗어나면(예: 15:30) 범위 안 값으로 보여 주고, 멈추면 휠도 맞춘다
    function update(settled) {
      const raw = current();
      const v = clampKey(key, raw);
      valueEl.textContent = show(key, v);
      const L = LIMITS[key];
      hintEl.textContent = raw !== v ? (raw > v ? `최대 ${show(key, L.max)}` : `최소 ${show(key, L.min)}`) : '';
      if (settled && raw !== v && isTime(key)) {
        scrollTo(wheels[0], wheels[0].values.indexOf(Math.floor(v / 60)), true);
        scrollTo(wheels[1], v % 60, true);
      }
    }

    function open(k) {
      key = k;
      const L = LIMITS[k];
      const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
      wheelsEl.innerHTML = '';
      wheels = [];
      if (isTime(k)) {
        const m = buildWheel(range(Math.floor(L.min / 60), Math.floor(L.max / 60)), v => v, '분');
        const s = buildWheel(range(0, 59), v => String(v).padStart(2, '0'), '초');
        const colon = document.createElement('span');
        colon.className = 'wheel-colon';
        colon.textContent = ':';
        wheelsEl.append(m.col, colon, s.col);
        wheels = [m.w, s.w];
      } else {
        const unit = k === 'rounds' ? '라운드' : '초';
        const one = buildWheel(range(L.min, L.max), v => (k === 'prepSec' && v === 0 ? '끔' : v), unit);
        wheelsEl.append(one.col);
        wheels = [one.w];
      }
      $('#pickerTitle').textContent = LABELS[k];
      lastFocus = document.activeElement;
      root.hidden = false;
      setWheels(settings[k]);
      update(false);
      requestAnimationFrame(() => { setWheels(settings[k]); wheels[0].el.focus({ preventScroll: true }); });
    }
    function close() {
      root.hidden = true;
      key = null;
      if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
    }
    function confirm() {
      if (!key) return;
      const v = clampKey(key, current());
      const k = key;
      close();
      if (v !== settings[k]) { settings[k] = v; settingsChanged(); }
    }

    $$('[data-cancel]', root).forEach(b => b.addEventListener('click', close));
    $('#pickerOk').addEventListener('click', confirm);
    $$('.row[data-key] [data-pick]').forEach(b => b.addEventListener('click', () => open(b.closest('.row').dataset.key)));
    return { open, close, confirm, isOpen: () => !root.hidden };
  })();

  document.addEventListener('keydown', e => {
    // 팝업이 열려 있으면 Esc=취소, Enter=확인만 받고 타이머 단축키는 막는다
    if (picker.isOpen()) {
      if (e.key === 'Escape') { e.preventDefault(); picker.close(); }
      else if (e.key === 'Enter') { e.preventDefault(); picker.confirm(); }
      return;
    }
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
  if (settings.shake !== 'off') startMotion(); // Android는 바로, iOS는 시작 버튼을 누를 때 권한 요청
  // 첫 터치에서 녹음 파일을 미리 받아 둔다. 그래야 첫 라운드 종부터 실제 종소리가 난다
  document.addEventListener('pointerdown', () => { sfx.ensure(); preloadSounds(); }, { once: true, capture: true });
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
