import { createHandTracker, findUserLeftHand, findUserRightHand, drawHands, HAND_COLORS } from './hands.js';

const cssVar = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
HAND_COLORS.chord = cssVar('--hand-chord', '#7fd');
HAND_COLORS.quality = cssVar('--hand-quality', '#ffa94d');
import { classifyDegree, classifyTilt, classifyAccidental, classifyModifier, Stabilizer, STABLE_FRAMES, M7B5_STABLE_FRAMES } from './gestures.js';
import { buildChord, invertChord, NOTE_NAMES, octaveFromOffset } from './music.js';
import { PadSynth } from './synth.js';
import { isTypingTarget, shortcutAction } from './keys.js';
import { startErrorMessage, handModelError } from './errors.js';
import { setText } from './settext.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const ctx = canvas.getContext('2d');
const status = (t) => { $('status').textContent = t; };
const stage = $('stage');
// Looked up once; the camera loop only writes text when it changes.
const gestureEl = $('gesture');
const degreeEl = $('degree');
const qualityEl = $('quality');
const qbadgeEl = $('qbadge');
const chordEl = $('chord');
const hudChordEl = $('hud-chord');
// Looked up once; the camera loop reads these selectors every frame.
const modeEl = $('mode');
const keyEl = $('key');
const octaveEl = $('octave');
const ctypeEl = $('ctype');
const invEl = $('inv');

function setChordText(t) {
  setText(chordEl, t);
  setText(hudChordEl, t);
}
function setStartState(text, disabled) {
  for (const id of ['start', 'hud-start']) {
    $(id).textContent = text;
    if (disabled !== undefined) $(id).disabled = disabled;
  }
}
function keyModeLabel() {
  const mode = modeEl.value;
  if (mode === 'free') return 'Free (no key)';
  return keyEl.value + ' ' + mode;
}
function syncHudMeta() { $('hud-keymode').textContent = keyModeLabel(); }


let synth, tracker;
const degStab = new Stabilizer();
const tiltStab = new Stabilizer();
const accStab = new Stabilizer();
const modStab = new Stabilizer(STABLE_FRAMES, { m7b5: M7B5_STABLE_FRAMES });
const ACC_LABEL = { '-1': 'flat', '0': 'natural', '1': 'sharp' };
let lastTilt = 'diatonic';
let playingKey = null;
let lastNotes = null;
let active = false;      // true between Start and Stop
let stream = null;
let silencedId = null;   // chord silenced by Space/Esc; stays silent until the chord or a selector changes
let suspendTimer = null; // delayed synth.suspend() after Stop

function keyIndex() { return NOTE_NAMES.indexOf(keyEl.value); }

function update(degree, tilt, acc, mod) {
  if (tilt !== 'hold' && tilt != null) lastTilt = tilt;
  if (degree == null) return;
  if (degree === 0) {
    if (playingKey !== null) { synth.release(); playingKey = null; }
    silencedId = null;
    showMuted();
    return;
  }
  const base = buildChord(keyIndex(), modeEl.value, degree, lastTilt, octaveFromOffset(octaveEl.value), ctypeEl.value, acc || 0, mod || null);
  const c = invertChord(base, invEl.value, lastNotes);
  const id = c.name + c.notes.join(',');
  if (silencedId !== null && id !== silencedId) silencedId = null;
  if (id !== playingKey && id !== silencedId) { synth.play(c.notes, c.bass); playingKey = id; lastNotes = c.notes; }
  qbadgeEl.hidden = !mod;
  setText(degreeEl, c.free ? 'Free' + (acc ? ' ' + (acc > 0 ? '#' : 'b') : '') : degree);
  setChordText(c.free ? c.name : c.roman + ' ' + c.name);
  setText(qualityEl, c.source + (acc ? ', ' + ACC_LABEL[acc] : ''));
}

let lastTime = -1;
let rafId = null;
let running = false;

function startLoop() {
  running = true;
  if (rafId === null) rafId = requestAnimationFrame(loop); // guard: one loop at a time
}

function stopLoop() {
  running = false;
  if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
}

function loop() {
  rafId = null;
  if (!running) return;
  if (video.readyState >= 2 && video.currentTime !== lastTime) {
    lastTime = video.currentTime;
    const result = tracker.detectForVideo(video, performance.now());
    const left = findUserLeftHand(result);
    const right = findUserRightHand(result);
    drawHands(ctx, result, left, right);
    const m = modStab.push(classifyModifier(right));
    if (left) {
      const raw = classifyDegree(left);
      const t = classifyTilt(left);
      const a = classifyAccidental(left, accStab.value || 0);
      // Nearest 5 deg keeps the debug string stable so setText can skip the DOM write.
      const tiltDeg = Math.round(t.deg / 5) * 5;
      setText(gestureEl, (raw === 0 ? 'fist' : raw) + ' / ' + t.tilt + ' (' + tiltDeg + ' deg) / ' + ACC_LABEL[a] + ' / Quality hand (orange): ' + (m || 'none'));
      update(degStab.push(raw), tiltStab.push(t.tilt), accStab.push(a), m);
    } else {
      setText(gestureEl, 'no chord hand');
    }
  }
  rafId = requestAnimationFrame(loop);
}

function showMuted() {
  setText(degreeEl, '-');
  setChordText('muted');
  setText(qualityEl, '-');
  qbadgeEl.hidden = true;
}

// Space/Esc: release the current chord. It replays when the chord changes or after a fist.
function silence() {
  if (!synth || playingKey === null) return;
  synth.release();
  silencedId = playingKey;
  playingKey = null;
  showMuted();
}

function stopPlaying() {
  active = false;
  stopLoop();
  if (synth) synth.release();
  playingKey = null; silencedId = null; lastNotes = null;
  degStab.reset(); tiltStab.reset(); accStab.reset(); modStab.reset();
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  video.srcObject = null;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  showMuted();
  setText(gestureEl, '-');
  // Suspend after the release fade so restarting does not replay a frozen tail.
  if (suspendTimer !== null) clearTimeout(suspendTimer);
  suspendTimer = setTimeout(() => {
    suspendTimer = null;
    if (!active && synth) synth.suspend();
  }, 1600);
  setStartState('Start playing');
  status('Stopped. Press Start to play again.');
}

$('start').addEventListener('click', async () => {
  if (active) { stopPlaying(); return; }
  if (suspendTimer !== null) { clearTimeout(suspendTimer); suspendTimer = null; }
  setStartState($('start').textContent, true);
  try {
    if (!synth) synth = new PadSynth(pendingVolume);
    else synth.setMasterVolume(pendingVolume, true);
    synth.setPreset($('sound').value);
    await synth.resume();
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status('Camera needs a secure page. Open the localhost address your server printed (not the Network IP).');
      setStartState('Start playing', false);
      if (synth) synth.suspend();
      return;
    }
    status('Starting camera...');
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
    video.srcObject = stream;
    await video.play();
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    layoutPreview();
    status('Loading hand model...');
    if (!tracker) {
      try {
        tracker = await createHandTracker();
      } catch (e) {
        console.error(e);
        throw handModelError(e);
      }
    }
    active = true;
    setStartState('Stop');
    status('Ready. Show your chord hand (cyan).');
    if (!document.hidden) startLoop();
  } catch (e) {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.srcObject = null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (synth) synth.suspend();
    status(startErrorMessage(e));
  }
  setStartState($('start').textContent, false);
});

// Pause tracking and silence the pad while the tab is hidden.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopLoop();
    if (synth) synth.release();
    playingKey = null; // chord retriggers on return
    if (active) showMuted(); // clear the old chord name while the tab is hidden
  } else if (active && tracker) {
    startLoop(); // never restarts while stopped
  }
});

function fsElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}
function inFullscreen() {
  return fsElement() === stage || document.body.classList.contains('is-fullscreen');
}
function layoutPreview() {
  if (!inFullscreen()) {
    for (const el of [video, canvas]) {
      el.style.width = el.style.height = el.style.left = el.style.top = el.style.right = el.style.bottom = '';
    }
    return;
  }
  const sw = stage.clientWidth, sh = stage.clientHeight;
  const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
  const scale = Math.min(sw / vw, sh / vh);
  const w = Math.max(1, vw * scale), h = Math.max(1, vh * scale);
  const left = (sw - w) / 2, top = (sh - h) / 2;
  for (const el of [video, canvas]) {
    el.style.width = w + 'px';
    el.style.height = h + 'px';
    el.style.left = left + 'px';
    el.style.top = top + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  }
  if (video.videoWidth) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
  }
}

let fsOpener = null;
function syncFsUi() {
  const on = inFullscreen();
  const btn = $('fs-toggle');
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.textContent = on ? 'Exit full screen' : 'Full screen';
  btn.setAttribute('aria-label', on ? 'Exit full screen camera' : 'Full screen camera');
  $('hud').hidden = !on;
  layoutPreview();
  if (!on && fsOpener && typeof fsOpener.focus === 'function') {
    fsOpener.focus();
    fsOpener = null;
  }
}

async function exitFullscreen() {
  const el = fsElement();
  if (el) {
    const fn = document.exitFullscreen || document.webkitExitFullscreen;
    try { if (fn) await fn.call(document); } catch (e) { /* already left */ }
  }
  document.body.classList.remove('is-fullscreen');
  syncFsUi();
}

async function enterFullscreen() {
  fsOpener = document.activeElement;
  const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
  if (req) {
    try {
      await req.call(stage);
      syncFsUi();
      return;
    } catch (e) { /* use the CSS fallback below */ }
  }
  document.body.classList.add('is-fullscreen');
  syncFsUi();
}

function toggleFullscreen() {
  return inFullscreen() ? exitFullscreen() : enterFullscreen();
}

document.addEventListener('fullscreenchange', syncFsUi);
document.addEventListener('webkitfullscreenchange', syncFsUi);
window.addEventListener('resize', layoutPreview);
if (window.visualViewport) visualViewport.addEventListener('resize', layoutPreview);
$('fs-toggle').addEventListener('click', toggleFullscreen);
$('hud-exit').addEventListener('click', exitFullscreen);
$('hud-start').addEventListener('click', () => $('start').click());

document.addEventListener('keydown', (e) => {
  const action = shortcutAction(e.key, {
    typing: isTypingTarget(document.activeElement),
    fullscreen: inFullscreen(),
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    altKey: e.altKey
  });
  if (!action) return;
  if (action === 'silence') {
    if (e.key === ' ') e.preventDefault();
    silence();
    return;
  }
  if (action === 'toggle-fs') {
    e.preventDefault();
    toggleFullscreen();
    return;
  }
  if (action === 'exit-fs') {
    if (!fsElement()) {
      e.preventDefault();
      exitFullscreen();
    }
    // Native full screen: let the browser handle Esc; fullscreenchange syncs the UI.
  }
});


// Release on every selector change so a sustaining chord stops and Space/Esc stays in sync.
const rekey = () => {
  if (synth) {
    synth.release();
    synth.setPreset($('sound').value);
  }
  playingKey = null; lastNotes = null; silencedId = null; degStab.value = null;
  keyEl.disabled = modeEl.value === 'free';
  syncHudMeta();
};

let pendingVolume = 0.5;

function volumeFromInput() {
  const n = Number($('volume').value);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(100, Math.max(0, n)) / 100;
}

function syncVolumeUi() {
  const n = Math.round(volumeFromInput() * 100);
  $('volume-readout').textContent = String(n);
  $('volume').setAttribute('aria-valuetext', n + ' percent');
}

function applyVolume(ramp) {
  pendingVolume = volumeFromInput();
  syncVolumeUi();
  if (synth) synth.setMasterVolume(pendingVolume, !ramp);
}

// Persist Key, Mode, Chord type, Inversion, Sound, Octave and Volume. Missing or invalid values fall back to HTML defaults.
const SETTINGS_KEY = 'signa.settings';
const SETTING_IDS = ['key', 'mode', 'ctype', 'inv', 'sound', 'octave'];

function restoreSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
    for (const id of SETTING_IDS) {
      const v = saved[id];
      const sel = $(id);
      if (typeof v === 'string' && Array.from(sel.options).some(o => o.value === v)) sel.value = v;
    }
    const vol = Number(saved.volume);
    if (Number.isFinite(vol) && vol >= 0 && vol <= 100) $('volume').value = String(Math.round(vol));
  } catch (e) { /* storage unavailable or corrupt: keep defaults */ }
}

function saveSettings() {
  try {
    const out = {};
    for (const id of SETTING_IDS) out[id] = $(id).value;
    out.volume = String(Math.round(volumeFromInput() * 100));
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(out));
  } catch (e) { /* storage unavailable: ignore */ }
}

for (const id of SETTING_IDS) {
  $(id).addEventListener('change', () => { saveSettings(); rekey(); });
}
$('volume').addEventListener('input', () => { applyVolume(true); saveSettings(); });
restoreSettings();
pendingVolume = volumeFromInput();
syncVolumeUi();
rekey();
window.addEventListener('pageshow', rekey);
