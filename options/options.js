/* options.js — settings page. Persists to chrome.storage.local. */

import { speak as ttsSpeak, listElevenLabsVoices, stopAll as ttsStopAll } from '../shared/tts.js';

const KEYS = [
  'voiceEnabled', 'voiceName', 'voiceRate', 'voicePitch', 'claudeKey',
  'elevenLabsKey', 'elevenLabsVoiceId', 'elevenLabsVoiceName',
  'elevenLabsModel', 'elevenLabsStability', 'elevenLabsSimilarity',
  'elevenLabsStyle', 'elevenLabsSpeakerBoost',
];
const DEFAULTS = {
  voiceEnabled: true,
  voiceName: '',
  voiceRate: 1.0,
  voicePitch: 1.0,
  claudeKey: '',
  elevenLabsKey: '',
  elevenLabsVoiceId: '',
  elevenLabsVoiceName: '',
  elevenLabsModel: 'eleven_turbo_v2_5',
  elevenLabsStability: 0.5,
  elevenLabsSimilarity: 0.75,
  elevenLabsStyle: 0.0,
  elevenLabsSpeakerBoost: true,
};

const CACHE_LOCAL_KEYS = [
  'airCompanyProfile',
  'airOnboardingProgress',
];
const CACHE_SESSION_KEYS = [
  'airAccountId',
  'airExtensionId',
  'rcAgentToken',
  'rcAgentCsrf',
  'rcAgentDebug',
];

const $ = (id) => document.getElementById(id);

/* ── system-voice picker ─────────────────────────────────── */

function populateSystemVoices() {
  if (!('speechSynthesis' in window)) return;
  const sel = $('voiceName');
  const cur = sel.value;
  const voices = window.speechSynthesis.getVoices();
  while (sel.options.length > 1) sel.remove(1);
  voices
    .filter((v) => /^en[-_]/i.test(v.lang))
    .forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.name;
      opt.textContent = `${v.name} (${v.lang})${v.default ? ' — default' : ''}`;
      sel.appendChild(opt);
    });
  if (cur) sel.value = cur;
}
if ('speechSynthesis' in window) {
  window.speechSynthesis.onvoiceschanged = populateSystemVoices;
  populateSystemVoices();
}

/* ── load/save ──────────────────────────────────────────── */

function load() {
  chrome.storage.local.get(KEYS, (out) => {
    const cur = { ...DEFAULTS, ...out };
    $('voiceEnabled').checked = !!cur.voiceEnabled;
    $('voiceName').value = cur.voiceName || '';
    $('voiceRate').value = cur.voiceRate;
    $('voicePitch').value = cur.voicePitch;
    $('voiceRateOut').textContent = Number(cur.voiceRate).toFixed(2);
    $('voicePitchOut').textContent = Number(cur.voicePitch).toFixed(2);
    $('claudeKey').value = cur.claudeKey || '';

    $('elevenLabsKey').value = cur.elevenLabsKey || '';
    $('elevenLabsModel').value = cur.elevenLabsModel || DEFAULTS.elevenLabsModel;
    $('elevenLabsStability').value = cur.elevenLabsStability;
    $('elevenLabsSimilarity').value = cur.elevenLabsSimilarity;
    $('elevenLabsStyle').value = cur.elevenLabsStyle;
    $('elevenLabsStabilityOut').textContent = Number(cur.elevenLabsStability).toFixed(2);
    $('elevenLabsSimilarityOut').textContent = Number(cur.elevenLabsSimilarity).toFixed(2);
    $('elevenLabsStyleOut').textContent = Number(cur.elevenLabsStyle).toFixed(2);
    $('elevenLabsSpeakerBoost').checked = !!cur.elevenLabsSpeakerBoost;

    // Seed the voice <select> with a single "stored" option so the
    // current ID is preserved even before the ElevenLabs voices load.
    const sel = $('elevenLabsVoiceId');
    sel.innerHTML = '';
    if (cur.elevenLabsVoiceId) {
      const opt = document.createElement('option');
      opt.value = cur.elevenLabsVoiceId;
      opt.textContent = cur.elevenLabsVoiceName
        ? `${cur.elevenLabsVoiceName} · saved — ${cur.elevenLabsVoiceId}`
        : cur.elevenLabsVoiceId;
      opt.selected = true;
      sel.appendChild(opt);
    } else {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '— paste your API key above to load voices —';
      sel.appendChild(opt);
    }
    // "Currently active" badge in the hint row.
    const active = $('elevenLabsActiveVoice');
    if (active) {
      active.textContent = cur.elevenLabsVoiceName
        || cur.elevenLabsVoiceId
        || 'none';
    }
    // Kick off an auto-load if the key is already stored — saves the
    // user a click.
    if (cur.elevenLabsKey && cur.elevenLabsKey.length >= 20) {
      loadElevenVoices(false);
    }
  });
}

function save() {
  const sel = $('elevenLabsVoiceId');
  const opt = sel.options[sel.selectedIndex];
  const voiceId = sel.value || '';
  // Prefer the clean name we stashed on data-voice-name; fall back to
  // parsing the option label for compatibility with pre-loaded state.
  const voiceName = (opt && opt.dataset.voiceName)
    ? opt.dataset.voiceName
    : (opt ? opt.textContent.split(/[·—(]/)[0].trim() : '');
  const payload = {
    voiceEnabled: $('voiceEnabled').checked,
    voiceName: $('voiceName').value || '',
    voiceRate: Number($('voiceRate').value),
    voicePitch: Number($('voicePitch').value),
    claudeKey: $('claudeKey').value.trim(),
    elevenLabsKey: $('elevenLabsKey').value.trim(),
    elevenLabsVoiceId: voiceId,
    elevenLabsVoiceName: voiceName,
    elevenLabsModel: $('elevenLabsModel').value,
    elevenLabsStability: Number($('elevenLabsStability').value),
    elevenLabsSimilarity: Number($('elevenLabsSimilarity').value),
    elevenLabsStyle: Number($('elevenLabsStyle').value),
    elevenLabsSpeakerBoost: $('elevenLabsSpeakerBoost').checked,
  };
  chrome.storage.local.set(payload, () => {
    const n = $('savedNote');
    n.classList.add('show');
    setTimeout(() => n.classList.remove('show'), 1400);
    // Refresh the "Currently active" badge so it reflects the new save
    // without needing a page reload.
    const active = $('elevenLabsActiveVoice');
    if (active) active.textContent = voiceName || voiceId || 'none';
  });
}

function reset() {
  chrome.storage.local.set(DEFAULTS, load);
}

function removeStorage(area, keys) {
  return new Promise((resolve, reject) => {
    chrome.storage[area].remove(keys, () => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve();
    });
  });
}

async function clearCache() {
  const status = $('cacheStatus');
  status.textContent = 'Clearing…';
  status.style.color = '';
  try {
    await Promise.all([
      removeStorage('local', CACHE_LOCAL_KEYS),
      removeStorage('session', CACHE_SESSION_KEYS),
    ]);
    status.textContent = 'Cache cleared.';
    status.style.color = '#1e7a3b';
    setTimeout(() => {
      status.textContent = '';
      status.style.color = '';
    }, 2200);
  } catch (e) {
    status.textContent = `Could not clear cache: ${e.message}`;
    status.style.color = '#b3261e';
  }
}

/* ── ElevenLabs voice load ──────────────────────────────── */

// In-memory cache of the last full voice list so the search filter can
// re-render without re-hitting the API each keystroke.
let elevenAllVoices = [];
// The currently-highlighted voice's preview_url — enables the "🔊
// Preview" button to play the free ElevenLabs sample clip without
// burning any API tokens.
let elevenPreviewAudio = null;

function labelForVoice(v) {
  const bits = [v.name];
  const l = v.labels || {};
  const meta = [l.accent, l.gender, l.age, l.description, l.use_case]
    .filter(Boolean);
  if (meta.length) bits.push(`(${meta.join(', ')})`);
  return bits.join(' ');
}

function renderVoiceOptions(voices, activeId) {
  const sel = $('elevenLabsVoiceId');
  sel.innerHTML = '';
  if (!voices.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '— no voices match this filter —';
    sel.appendChild(opt);
    return;
  }
  for (const v of voices) {
    const opt = document.createElement('option');
    opt.value = v.voice_id;
    opt.textContent = labelForVoice(v)
      + (v.category && v.category !== 'premade' ? ` · ${v.category}` : '');
    opt.dataset.previewUrl = v.preview_url || '';
    opt.dataset.voiceName = v.name;
    if (activeId && v.voice_id === activeId) opt.selected = true;
    sel.appendChild(opt);
  }
}

function applyVoiceFilter() {
  const q = $('elevenLabsVoiceFilter').value.trim().toLowerCase();
  const activeId = $('elevenLabsVoiceId').value || null;
  if (!q) {
    renderVoiceOptions(elevenAllVoices, activeId);
  } else {
    const matches = elevenAllVoices.filter((v) => {
      const hay = (v.name + ' '
                 + JSON.stringify(v.labels || {}) + ' '
                 + (v.category || '')).toLowerCase();
      return hay.includes(q);
    });
    renderVoiceOptions(matches, activeId);
  }
  $('elevenLabsVoiceCount').textContent =
    `${elevenAllVoices.length} loaded, ${$('elevenLabsVoiceId').options.length} shown`;
}

async function loadElevenVoices(userTriggered = true) {
  const key = $('elevenLabsKey').value.trim();
  if (!key) {
    if (userTriggered) {
      setElevenStatus('Add your API key above and voices load automatically.', true);
    }
    return;
  }
  setElevenStatus('Loading your ElevenLabs voices…', false);
  try {
    const voices = await listElevenLabsVoices(key);
    // Sort: premade voices first (alphabetical), then everything else.
    voices.sort((a, b) => {
      const ap = a.category === 'premade' ? 0 : 1;
      const bp = b.category === 'premade' ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return a.name.localeCompare(b.name);
    });
    elevenAllVoices = voices;
    applyVoiceFilter();
    setElevenStatus(
      `Loaded ${voices.length} voice${voices.length === 1 ? '' : 's'}. `
      + `Click one, then "🔊 Preview" — no API tokens used.`,
      false,
    );
    // Auto-save the API key so a future page load doesn't need re-entry.
    chrome.storage.local.set({ elevenLabsKey: key });
  } catch (e) {
    elevenAllVoices = [];
    renderVoiceOptions([], null);
    setElevenStatus(`Couldn't load voices: ${e.message}`, true);
  }
}

/** Debounced auto-loader — fires 500ms after the last keystroke in the
 * API-key field, but only if the key looks plausible. */
let _autoloadTimer = null;
function scheduleAutoLoad() {
  clearTimeout(_autoloadTimer);
  const k = $('elevenLabsKey').value.trim();
  // ElevenLabs keys are longish base32/hex strings. Anything under 20
  // chars is almost certainly incomplete, so don't burn a request.
  if (k.length < 20) return;
  _autoloadTimer = setTimeout(() => loadElevenVoices(false), 500);
}

function stopVoicePreview() {
  if (elevenPreviewAudio) {
    try { elevenPreviewAudio.pause(); } catch (_e) {}
    elevenPreviewAudio = null;
  }
}

/** Play the ElevenLabs free preview clip for the currently-highlighted
 * voice. No API tokens are consumed — the preview URL is a static file
 * ElevenLabs hosts alongside every published voice. */
function previewSelectedVoice() {
  const sel = $('elevenLabsVoiceId');
  const opt = sel.options[sel.selectedIndex];
  if (!opt || !opt.value) {
    setElevenStatus('Select a voice from the list first.', true);
    return;
  }
  stopVoicePreview();
  const url = opt.dataset.previewUrl;
  if (!url) {
    setElevenStatus(
      `No free preview clip published for "${opt.dataset.voiceName}". `
      + `Click "Use this voice" then "Preview with ElevenLabs" below to `
      + `synthesize a live sample.`,
      true,
    );
    return;
  }
  setElevenStatus(`Playing sample of "${opt.dataset.voiceName}"…`, false);
  elevenPreviewAudio = new Audio(url);
  elevenPreviewAudio.addEventListener('ended', () => {
    setElevenStatus(`Sample of "${opt.dataset.voiceName}" finished.`, false);
    elevenPreviewAudio = null;
  });
  elevenPreviewAudio.addEventListener('error', () => {
    setElevenStatus(`Sample failed to play — try "Preview with ElevenLabs" below instead.`, true);
    elevenPreviewAudio = null;
  });
  elevenPreviewAudio.play().catch((e) => {
    setElevenStatus(`Sample blocked: ${e.message}`, true);
  });
}

/** "Use this voice" — persists the selected voice as Aria's default. */
function useSelectedVoice() {
  const sel = $('elevenLabsVoiceId');
  const opt = sel.options[sel.selectedIndex];
  if (!opt || !opt.value) {
    setElevenStatus('Select a voice from the list first.', true);
    return;
  }
  chrome.storage.local.set(
    {
      elevenLabsVoiceId: opt.value,
      elevenLabsVoiceName: opt.dataset.voiceName || '',
    },
    () => {
      $('elevenLabsActiveVoice').textContent = opt.dataset.voiceName || opt.value;
      setElevenStatus(
        `"${opt.dataset.voiceName}" is now Aria's voice. Click "Preview `
        + `with ElevenLabs" below to hear a full Aria greeting in it.`,
        false,
      );
    },
  );
}

function setElevenStatus(msg, isErr) {
  const el = $('elevenStatus');
  el.textContent = msg;
  el.style.color = isErr ? '#b3261e' : '';
}

/* ── previews ───────────────────────────────────────────── */

async function previewSystemVoice() {
  ttsStopAll();
  const prefs = {
    voiceEnabled: true,
    voiceName: $('voiceName').value || '',
    voiceRate: Number($('voiceRate').value),
    voicePitch: Number($('voicePitch').value),
    // Force fallback path:
    elevenLabsKey: '',
    elevenLabsVoiceId: '',
  };
  await ttsSpeak(
    "This is the browser fallback voice. ElevenLabs will sound noticeably better.",
    prefs
  );
}

async function previewElevenVoice() {
  const key = $('elevenLabsKey').value.trim();
  const voiceId = $('elevenLabsVoiceId').value;
  if (!key) {
    setElevenStatus('Add your API key first.', true);
    return;
  }
  if (!voiceId) {
    setElevenStatus('Click "Load voices" and pick one first.', true);
    return;
  }
  setElevenStatus('Generating preview…', false);
  ttsStopAll();
  const prefs = {
    voiceEnabled: true,
    elevenLabsKey: key,
    elevenLabsVoiceId: voiceId,
    elevenLabsModel: $('elevenLabsModel').value,
    elevenLabsStability: Number($('elevenLabsStability').value),
    elevenLabsSimilarity: Number($('elevenLabsSimilarity').value),
    elevenLabsStyle: Number($('elevenLabsStyle').value),
    elevenLabsSpeakerBoost: $('elevenLabsSpeakerBoost').checked,
  };
  try {
    await ttsSpeak(
      "Hi — I'm Aria, your RingCentral AIR setup assistant. I'll guide you through setup with a natural voice.",
      prefs
    );
    setElevenStatus('Preview played.', false);
  } catch (e) {
    setElevenStatus(`Preview failed: ${e.message}`, true);
  }
}

/* ── wiring ─────────────────────────────────────────────── */

$('voiceRate').addEventListener('input', () => {
  $('voiceRateOut').textContent = Number($('voiceRate').value).toFixed(2);
});
$('voicePitch').addEventListener('input', () => {
  $('voicePitchOut').textContent = Number($('voicePitch').value).toFixed(2);
});
$('elevenLabsStability').addEventListener('input', () => {
  $('elevenLabsStabilityOut').textContent = Number($('elevenLabsStability').value).toFixed(2);
});
$('elevenLabsSimilarity').addEventListener('input', () => {
  $('elevenLabsSimilarityOut').textContent = Number($('elevenLabsSimilarity').value).toFixed(2);
});
$('elevenLabsStyle').addEventListener('input', () => {
  $('elevenLabsStyleOut').textContent = Number($('elevenLabsStyle').value).toFixed(2);
});
$('save').addEventListener('click', save);
$('reset').addEventListener('click', reset);
$('clearCache').addEventListener('click', clearCache);
$('previewVoice').addEventListener('click', previewSystemVoice);
$('previewEleven').addEventListener('click', previewElevenVoice);
$('loadElevenVoices').addEventListener('click', () => loadElevenVoices(true));

// ElevenLabs voice picker wiring — auto-load on key entry, filter,
// per-voice preview, "use this voice".
$('elevenLabsKey').addEventListener('input', scheduleAutoLoad);
$('elevenLabsKey').addEventListener('paste',  scheduleAutoLoad);
$('elevenLabsVoiceFilter').addEventListener('input', applyVoiceFilter);
$('previewSelectedVoice').addEventListener('click', previewSelectedVoice);
$('useSelectedVoice').addEventListener('click', useSelectedVoice);
$('elevenLabsVoiceId').addEventListener('dblclick', () => {
  // Double-click a voice = preview it (natural UX).
  previewSelectedVoice();
});

load();

// Stop any preview audio when the settings tab closes.
window.addEventListener('beforeunload', stopVoicePreview);
