/* sidepanel.js — chat UI + voice loop.
 *
 * Flow:
 *   user types or speaks  →  planUtterance() returns a plan
 *     - kind: 'chat'         → speak/print and stop
 *     - kind: 'read'         → run the tool, speak/print the summary
 *     - kind: 'write'        → READ-BACK the proposed change, wait for
 *                              the user to click Confirm, THEN run it
 *     - kind: 'walkthrough'  → step through the scripted onboarding flow
 *
 * Voice in uses the Web Speech API (SpeechRecognition); voice out uses
 * speechSynthesis. Both are graceful no-ops on browsers that don't
 * support them.
 */

import { planUtterance, defaultChips } from '../shared/dispatcher.js';
import { TOOLS, companyProfileFromCompanyInfo, parseCompanyPhrase } from '../shared/tools.js';
import { readTool, writeTool, getToken } from '../shared/api.js';
import { STEPS, HELP_URL, CHECKLIST, firstStep, nextStep, findStep } from '../shared/walkthrough.js';
import { speak as ttsSpeak, stopAll as ttsStopAll } from '../shared/tts.js';
import { decodeJwt, truncateToken, ago } from '../shared/debug.js';
import { readbackForSave } from '../shared/save-review.js';

const $ = (sel) => document.querySelector(sel);
const transcript = $('#rc-transcript');
const statusEl   = $('#rc-status');
const form       = $('#rc-form');
const textInput  = $('#rc-text');
const micBtn     = $('#rc-mic');
const confirmBar = $('#rc-confirm');
const confirmText= $('#rc-confirm-text');
const confirmYes = $('#rc-confirm-yes');
const confirmNo  = $('#rc-confirm-no');
const helpBtn    = $('#rc-help');
const settingsBtn= $('#rc-settings');
const debugBtn   = $('#rc-debug-btn');
const debugPane  = $('#rc-debug');
const debugClose = $('#rc-debug-close');
const debugRefresh = $('#rc-debug-refresh');
const debugTest    = $('#rc-debug-test');
const debugClearLog= $('#rc-debug-clear');
const debugTokenEl = $('#rc-debug-token');
const debugCaptures= $('#rc-debug-captures');
const debugCalls   = $('#rc-debug-calls');
const debugEvents  = $('#rc-debug-events');
const debugCapturesCount = $('#rc-debug-captures-count');
const debugCallsCount    = $('#rc-debug-calls-count');
const debugEventsCount   = $('#rc-debug-events-count');
const debugManualInput   = $('#rc-debug-manual-input');
const debugManualSet     = $('#rc-debug-manual-set');
const debugClearToken    = $('#rc-debug-clear-token');
const progressListEl     = $('#rc-progress-list');

/* Tool → progress key. When a write of one of these tools succeeds we
 * auto-tick the matching checklist row. */
// Tool → progress key. A successful write of one of these tools ticks
// the matching checklist row green.
const TOOL_PROGRESS = {
  createReceptionist:                   'created',   // composite — publish-included
  createReceptionistDraft:              'created',
  publishReceptionist:                  'created',
  attachReceptionistToNumber:           'attached',
  attachReceptionistToBusinessHoursRule:'attached',
  // Note: greeting/persona tuning is no longer a checklist step —
  // create sets defaults, and users can tune later via chat if desired.
};

const PROGRESS_KEY = 'airOnboardingProgress';
const DEFAULT_PROGRESS = { created: false, attached: false };

function getProgress() {
  return new Promise((resolve) => {
    chrome.storage.local.get([PROGRESS_KEY], (out) => {
      resolve({ ...DEFAULT_PROGRESS, ...((out && out[PROGRESS_KEY]) || {}) });
    });
  });
}
function setProgress(p) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [PROGRESS_KEY]: p }, resolve);
  });
}
async function markProgress(key, value) {
  const cur = await getProgress();
  cur[key] = !!value;
  await setProgress(cur);
}

/* Company profile — normally read from RingCentral company info before
 * create, with manual chat overrides for name/address/website. */
const COMPANY_KEY = 'airCompanyProfile';
const DEFAULT_COMPANY = { name: '', address: '', website: '' };
const COMPANY_INFO_URL = 'https://service.ringcentral.com/application/company/company/companyInfo/default/company/info';
let companyProfile = { ...DEFAULT_COMPANY };
let pendingCreateAfterCompany = null; // utterance to re-fire once we have a name

function normalizeCompanyProfile(cp) {
  const next = { ...DEFAULT_COMPANY, ...(cp || {}) };
  if (next.name) {
    const parsed = parseCompanyPhrase(next.name);
    if (parsed && parsed.name) next.name = parsed.name;
  }
  return next;
}

function loadCompanyProfile() {
  return new Promise((resolve) => {
    chrome.storage.local.get([COMPANY_KEY], (out) => {
      const rawProfile = { ...DEFAULT_COMPANY, ...((out && out[COMPANY_KEY]) || {}) };
      companyProfile = normalizeCompanyProfile(rawProfile);
      if (JSON.stringify(rawProfile) !== JSON.stringify(companyProfile)) {
        chrome.storage.local.set({ [COMPANY_KEY]: companyProfile });
      }
      resolve(companyProfile);
    });
  });
}
function saveCompanyProfile(cp) {
  const next = normalizeCompanyProfile(cp);
  return new Promise((resolve) => {
    chrome.storage.local.set({ [COMPANY_KEY]: next }, () => {
      companyProfile = next;
      resolve(next);
    });
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[COMPANY_KEY]) {
    companyProfile = normalizeCompanyProfile(changes[COMPANY_KEY].newValue || {});
  }
});

function isCreateReceptionistUtterance(raw) {
  const t = String(raw || '').toLowerCase();
  return /\b(?:create|set\s?up|new|add|start)\b.*\b(?:receptionist|air|ai\s+receptionist)\b/.test(t)
      || /\b(?:make|build)\b.*\b(?:new\s+)?(?:air|ai\s+receptionist)\b/.test(t)
      || /\b(?:receptionist|air|ai\s+receptionist)\b.*\b(?:create|set\s?up|new|add|start)\b/.test(t);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readPortalCompanyProfile() {
  const { data } = await readTool('getCompanyInfo', {});
  const profile = companyProfileFromCompanyInfo(data);
  return profile && profile.name ? profile : null;
}

function isDemoCompanyName(name) {
  return /^acme(?:\s+inc\.?)?$/i.test(String(name || '').trim());
}

function manualCompanyProfileFallback() {
  const profile = normalizeCompanyProfile(companyProfile);
  if (!profile.name || isDemoCompanyName(profile.name)) return null;
  return {
    ...DEFAULT_COMPANY,
    ...profile,
    source: profile.source || 'manual',
  };
}

async function refreshCompanyProfileFromPortalForCreate(raw) {
  if (!isCreateReceptionistUtterance(raw)) return null;
  let portalProfile = null;
  try {
    portalProfile = await readPortalCompanyProfile();
  } catch (e) {
    console.warn('[AIR_onboarding] company info lookup failed:', e);
  }

  if (!portalProfile) {
    try {
      await bgSend({ kind: 'navigate-active-tab', url: COMPANY_INFO_URL });
      await sleep(1400);
      try {
        portalProfile = await readPortalCompanyProfile();
      } catch (_e) {
        await sleep(900);
        portalProfile = await readPortalCompanyProfile();
      }
    } catch (e) {
      console.warn('[AIR_onboarding] company info lookup after navigation failed:', e);
    }
  }

  if (portalProfile && portalProfile.name) {
    return saveCompanyProfile({
      ...DEFAULT_COMPANY,
      website: companyProfile.website || '',
      ...portalProfile,
      source: 'portal',
      updatedAt: Date.now(),
    });
  }

  // The portal lookup is always attempted first. If it still cannot
  // return a name, fall back to a real admin-entered name rather than
  // asking again immediately after "my company is ...".
  return manualCompanyProfileFallback();
}

async function openCurrentReceptionistPage() {
  const thinking = appendThinking();
  try {
    const rec = await resolveTargetReceptionist();
    const nav = await bgSend({ kind: 'show-created-receptionist', assistantId: rec.id });
    removeNode(thinking);
    if (nav && nav.ok) {
      append('assistant', `Opened the current AI receptionist page for "${rec.name || rec.id}".`);
    } else {
      append('error', `I found "${rec.name || rec.id}", but couldn't open its page${nav && nav.reason ? `: ${nav.reason}` : '.'}`);
    }
  } catch (e) {
    removeNode(thinking);
    append('error', `I couldn't open the current receptionist page: ${e.message}`);
  }
}

async function openCurrentReceptionistConnectPage() {
  try {
    const rec = await resolveTargetReceptionist();
    const nav = await bgSend({ kind: 'show-receptionist-connect', assistantId: rec.id });
    if (nav && nav.ok) {
      return `I refreshed the main RingCentral window to "${rec.name || rec.id}" on the Direct number configuration page.`;
    }
    return `I found "${rec.name || rec.id}", but couldn't refresh the Direct number configuration page${nav && nav.reason ? `: ${nav.reason}` : '.'}`;
  } catch (e) {
    return `I couldn't open the Direct number configuration page yet: ${e.message}`;
  }
}

const ICON_CHECK =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3.5 8.5l3 3 6-6.5"/>' +
  '</svg>';
const ICON_BANG =
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8 4v5"/>' +
    '<circle cx="8" cy="12" r="0.6" fill="currentColor" stroke="none"/>' +
  '</svg>';

function renderProgress(p) {
  progressListEl.innerHTML = '';
  for (const item of CHECKLIST) {
    const done = !!p[item.key];
    const li = document.createElement('li');
    li.className = `rc-progress-item ${done ? 'done' : 'todo'}`;
    li.setAttribute('role', 'button');
    li.tabIndex = 0;
    li.dataset.key = item.key;

    const icon = document.createElement('span');
    icon.className = 'rc-progress-icon';
    icon.innerHTML = done ? ICON_CHECK : ICON_BANG;

    const label = document.createElement('span');
    label.className = 'rc-progress-label';
    label.textContent = item.label;

    const state = document.createElement('span');
    state.className = 'rc-progress-state';
    state.textContent = done ? 'Complete' : 'Needs attention';

    li.appendChild(icon);
    li.appendChild(label);
    li.appendChild(state);

    const go = () => {
      if (done) {
        // Allow undo with a confirm — keeps the row "clickable to visit"
        // for completed items but stops accidental toggles.
        runStep(item.stepId);
      } else {
        runStep(item.stepId);
      }
    };
    li.addEventListener('click', go);
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
    });
    progressListEl.appendChild(li);
  }
}

async function refreshProgress() {
  const p = await getProgress();
  renderProgress(p);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[PROGRESS_KEY]) {
    renderProgress({ ...DEFAULT_PROGRESS, ...(changes[PROGRESS_KEY].newValue || {}) });
  }
});

let pendingWrite = null;     // { tool, args, narrate }
let walkthrough  = null;     // { stepId }
let prefs        = null;     // loaded from chrome.storage.local
let listening    = false;
let recog        = null;

/* ── prefs / status ──────────────────────────────────────── */

function loadPrefs() {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      [
        'voiceEnabled', 'voiceName', 'voiceRate', 'voicePitch', 'claudeKey',
        'elevenLabsKey', 'elevenLabsVoiceId', 'elevenLabsVoiceName',
        'elevenLabsModel', 'elevenLabsStability', 'elevenLabsSimilarity',
        'elevenLabsStyle', 'elevenLabsSpeakerBoost',
      ],
      (out) => {
        prefs = {
          voiceEnabled: out.voiceEnabled !== false,
          voiceName: out.voiceName || '',
          voiceRate: typeof out.voiceRate === 'number' ? out.voiceRate : 1.0,
          voicePitch: typeof out.voicePitch === 'number' ? out.voicePitch : 1.0,
          claudeKey: out.claudeKey || '',
          elevenLabsKey: out.elevenLabsKey || '',
          elevenLabsVoiceId: out.elevenLabsVoiceId || '',
          elevenLabsVoiceName: out.elevenLabsVoiceName || '',
          elevenLabsModel: out.elevenLabsModel || 'eleven_turbo_v2_5',
          elevenLabsStability: typeof out.elevenLabsStability === 'number' ? out.elevenLabsStability : 0.5,
          elevenLabsSimilarity: typeof out.elevenLabsSimilarity === 'number' ? out.elevenLabsSimilarity : 0.75,
          elevenLabsStyle: typeof out.elevenLabsStyle === 'number' ? out.elevenLabsStyle : 0.0,
          elevenLabsSpeakerBoost: out.elevenLabsSpeakerBoost !== false,
        };
        resolve(prefs);
      }
    );
  });
}

// Reload prefs live when the user changes them in Options — no need to
// reload the side panel.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (Object.keys(changes).some((k) => /^(voice|elevenLabs|claudeKey)/.test(k))) {
    loadPrefs();
  }
});

async function refreshStatus() {
  const tok = await getToken();
  if (tok && tok.token) {
    statusEl.textContent = 'Ready · session connected';
    statusEl.style.color = '';
  } else {
    statusEl.textContent = 'Open service.ringcentral.com to connect your session';
    statusEl.style.color = '#b3261e';
  }
}

/* ── transcript rendering ────────────────────────────────── */

function append(role, text, opts = {}) {
  const el = document.createElement('div');
  el.className = `rc-msg ${role}`;
  el.textContent = text;
  if (opts.actions) {
    const row = document.createElement('div');
    row.className = 'rc-action-row';
    for (const a of opts.actions) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'rc-chip';
      chip.textContent = a.label;
      chip.addEventListener('click', a.onClick);
      row.appendChild(chip);
    }
    el.appendChild(row);
  }
  transcript.appendChild(el);
  transcript.scrollTop = transcript.scrollHeight;
  return el;
}
function appendThinking() {
  const el = document.createElement('div');
  el.className = 'rc-thinking';
  el.innerHTML = '<span></span><span></span><span></span>';
  transcript.appendChild(el);
  transcript.scrollTop = transcript.scrollHeight;
  return el;
}
function removeNode(n) { if (n && n.parentNode) n.parentNode.removeChild(n); }

function launchConfetti() {
  const existing = document.querySelector('.rc-confetti-layer');
  if (existing) existing.remove();
  const layer = document.createElement('div');
  layer.className = 'rc-confetti-layer';
  const colors = ['#ff7a00', '#e85d00', '#13a36f', '#ffd166', '#2bc7f3', '#7b61ff'];
  for (let i = 0; i < 42; i += 1) {
    const piece = document.createElement('span');
    piece.style.setProperty('--x', `${Math.round((Math.random() * 2 - 1) * 160)}px`);
    piece.style.setProperty('--r', `${Math.round(Math.random() * 720 - 360)}deg`);
    piece.style.setProperty('--d', `${Math.round(Math.random() * 420)}ms`);
    piece.style.setProperty('--c', colors[i % colors.length]);
    piece.style.left = `${8 + Math.random() * 84}%`;
    layer.appendChild(piece);
  }
  document.body.appendChild(layer);
  document.body.classList.add('rc-flash-success');
  setTimeout(() => document.body.classList.remove('rc-flash-success'), 850);
  setTimeout(() => layer.remove(), 2300);
}

/* ── speech out ──────────────────────────────────────────── */

function speak(text) {
  if (!prefs || !prefs.voiceEnabled) return;
  // ttsSpeak prefers ElevenLabs when configured, falls back to
  // speechSynthesis otherwise. Awaiting is optional here.
  ttsSpeak(text, prefs).catch((e) => {
    console.warn('[RC Agent] tts failed:', e && e.message || e);
  });
}
// Stop voice when the side panel closes / unloads.
window.addEventListener('beforeunload', () => { try { ttsStopAll(); } catch (_e) {} });

/* ── speech in ───────────────────────────────────────────── */

function ensureRecog() {
  if (recog) return recog;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  recog = new SR();
  recog.lang = 'en-US';
  recog.interimResults = false;
  recog.continuous = false;
  recog.maxAlternatives = 1;
  recog.addEventListener('result', (e) => {
    const t = e.results[0] && e.results[0][0] && e.results[0][0].transcript;
    if (t) {
      textInput.value = t;
      submitUtterance(t);
    }
  });
  recog.addEventListener('end', () => {
    listening = false;
    micBtn.classList.remove('listening');
  });
  recog.addEventListener('error', () => {
    listening = false;
    micBtn.classList.remove('listening');
  });
  return recog;
}
function toggleMic() {
  const r = ensureRecog();
  if (!r) {
    append('error', 'This browser does not support voice input. Try Chrome with a microphone.');
    return;
  }
  if (listening) {
    try { r.stop(); } catch (_e) {}
    return;
  }
  try {
    listening = true;
    micBtn.classList.add('listening');
    r.start();
  } catch (_e) {
    listening = false;
    micBtn.classList.remove('listening');
  }
}

/* ── main submit ─────────────────────────────────────────── */

async function submitUtterance(raw) {
  const u = String(raw || '').trim();
  if (!u) return;
  append('user', u);
  textInput.value = '';

  // Fast path: "open settings" means the current AIR receptionist page.
  // Use "/options" or "open options" for this extension's Options page.
  if (/^\/?settings\b/i.test(u) || /\bopen (the )?settings\b/i.test(u)) {
    await openCurrentReceptionistPage();
    return;
  }
  if (/^\/?(options|preferences|prefs)\b/i.test(u) ||
      /\bopen (the )?(options|preferences)\b/i.test(u)) {
    try {
      await chrome.runtime.openOptionsPage();
      append('assistant', "Opened the settings page in a new tab.");
    } catch (_e) {
      append('assistant', "Click the gear icon (⚙) in the header above, or right-click the extension icon in your Chrome toolbar → Options.");
    }
    return;
  }

  // If a write is pending and the user said yes/no, treat as confirmation.
  if (pendingWrite) {
    if (/^(y|yes|ok|okay|do it|go ahead|confirm)\b/i.test(u)) {
      await executePending();
      return;
    }
    if (/^(n|no|cancel|stop|nevermind|never mind)\b/i.test(u)) {
      cancelPending();
      return;
    }
  }

  const thinking = appendThinking();
  let plan;
  try {
    const isCreate = isCreateReceptionistUtterance(u);
    const freshCompanyProfile = isCreate
      ? await refreshCompanyProfileFromPortalForCreate(u)
      : null;
    plan = await planUtterance(u, {
      claudeKey: prefs.claudeKey,
      companyProfile: isCreate
        ? (freshCompanyProfile || { ...DEFAULT_COMPANY, website: companyProfile.website || '' })
        : companyProfile,
    });
  } catch (e) {
    removeNode(thinking);
    append('error', `Sorry — I hit an error planning that: ${e.message}`);
    return;
  }
  removeNode(thinking);
  await runPlan(plan);
}

async function runPlan(plan) {
  if (!plan) return;

  // The dispatcher can ask us to persist a company profile (name +
  // optional address) and optionally re-fire a pending "create
  // receptionist" utterance once the profile is saved.
  if (plan.kind === 'save_company') {
    const patch = plan.companyProfile || {};
    const nextProfile = plan.mergeCompanyProfile === false ? patch : { ...companyProfile, ...patch };
    if (plan.mergeCompanyProfile !== false && (patch.name || patch.address || patch.website)) {
      nextProfile.source = 'manual';
      nextProfile.updatedAt = Date.now();
    }
    await saveCompanyProfile(nextProfile);
    const shouldResumeCreate = plan.resumePendingCreate && pendingCreateAfterCompany;
    if (plan.updateExistingReceptionist && !shouldResumeCreate) {
      try {
        const rec = await resolveTargetReceptionist();
        proposeWrite({
          tool: plan.updateTool || 'updateReceptionistCompanyInfo',
          args: {
            ...(plan.updateArgs || {}),
            assistantId: rec.id,
            assistantExtensionId: rec.extension && rec.extension.id,
            fullAssistant: rec,
            companyName: nextProfile.name || undefined,
            companyAddress: nextProfile.address || undefined,
          },
          narrate: plan.updateNarrate,
          chips: plan.updateChips || plan.chips || null,
        });
        return;
      } catch (e) {
        const savedOnly = /don't have any AI receptionists yet/i.test(e.message || '')
          ? `${plan.reply || 'Saved.'}\n\nI saved it for the next receptionist. I don't see an existing AIR to update yet.`
          : `${plan.reply || 'Saved.'}\n\nI saved it locally, but couldn't update the current receptionist automatically: ${e.message}`;
        const actions = chipsToActions(plan.chips);
        append('assistant', savedOnly, actions.length ? { actions } : undefined);
        speak(plan.reply || 'Saved.');
        return;
      }
    }
    const actions = chipsToActions(plan.chips);
    append('assistant', plan.reply || 'Saved.', actions.length ? { actions } : undefined);
    speak(plan.reply || 'Saved.');
    if (shouldResumeCreate) {
      const u = pendingCreateAfterCompany;
      pendingCreateAfterCompany = null;
      // Small nudge so the read-back for the new create feels sequenced
      // instead of piled onto the confirmation.
      setTimeout(() => { submitUtterance(u).catch(() => {}); }, 250);
    }
    return;
  }

  if (plan.kind === 'chat') {
    // If this chat is Aria asking for the company profile before a
    // create, remember the utterance so we can re-fire it.
    if (plan.awaitCompanyProfile && plan.pendingCreateUtterance) {
      pendingCreateAfterCompany = plan.pendingCreateUtterance;
    }
    let reply = plan.reply;
    if (plan.openConnectPage) {
      const note = await openCurrentReceptionistConnectPage();
      reply = `${reply}\n\n${note}`;
    }
    const actions = chipsToActions(plan.chips);
    append('assistant', reply, actions.length ? { actions } : undefined);
    speak(plan.reply);
    return;
  }

  if (plan.kind === 'walkthrough') {
    if (plan.intent === 'start' || !walkthrough) {
      walkthrough = { stepId: firstStep().id };
    }
    if (plan.intent === 'help' && !plan.reply) {
      // fall through; help just speaks the intro
    } else if (plan.reply) {
      append('assistant', plan.reply, {
        actions: [
          { label: 'Yes, walk me through it', onClick: () => runStep(firstStep().id) },
          { label: 'No thanks', onClick: () => append('assistant', "Got it — call me when you need anything.") },
        ],
      });
      speak(plan.reply);
      return;
    }
    await runStep(walkthrough.stepId);
    return;
  }

  if (plan.kind === 'read') {
    await executeRead(plan);
    return;
  }

  if (plan.kind === 'write') {
    proposeWrite(plan);
    return;
  }

  if (plan.kind === 'describe') {
    await executeDescribe(plan);
    return;
  }
}

/* Assemble a full receptionist profile: base details, all 4 skill
 * facets, attachment status, and AIR usage. Runs the reads in
 * parallel (all six calls concurrent) and prints one combined card. */
async function executeDescribe(plan) {
  const thinking = appendThinking();
  try {
    const rec = await resolveTargetReceptionist();
    const args = { assistantId: rec.id, assistantExtensionId: rec.extension && rec.extension.id, fullAssistant: rec };

    // Fire the six reads in parallel; individual failures are captured
    // so a single 404 doesn't blank the whole rundown.
    const safe = async (name, a) => {
      try { const { text } = await readTool(name, a); return text; }
      catch (e) { return `(couldn't load: ${e.message})`; }
    };
    const [voice, greeting, hours, dir, faq, attached, usage] = await Promise.all([
      safe('getReceptionistVoice', args),
      safe('getReceptionistGreeting', args),
      safe('getReceptionistBusinessHours', args),
      safe('getReceptionistDirectorySettings', args),
      safe('getReceptionistFAQ', args),
      safe('findAttachedPhoneNumbers', args),
      safe('getAirBillingUsage', {}),
    ]);
    removeNode(thinking);

    const header = `Receptionist: "${rec.name}" · ext ${rec.extensionNumber} · ${rec.lifecycleStatus || 'unknown status'}`;
    const body = [
      header,
      '',
      voice,
      '',
      greeting,
      '',
      hours,
      '',
      dir,
      '',
      faq,
      '',
      attached,
      '',
      usage,
    ].join('\n');

    const actions = chipsToActions(plan.chips);
    append('assistant', body, actions.length ? { actions } : undefined);
    speak(`Here's a full rundown of ${rec.name}.`);
  } catch (e) {
    removeNode(thinking);
    append('error', e.message);
  }
}

async function executeRead(plan) {
  const thinking = appendThinking();
  try {
    const enriched = { ...(plan.args || {}) };
    if (enriched.needsReceptionistId && !enriched.assistantId) {
      const rec = await resolveTargetReceptionist();
      enriched.assistantId = rec.id;
      enriched.assistantExtensionId = rec.extension && rec.extension.id;
      enriched.fullAssistant = rec;
      delete enriched.needsReceptionistId;
    }
    const { data, text } = await readTool(plan.tool, enriched);
    removeNode(thinking);
    const friendly = text || `Read ${plan.tool}.`;
    // Merge chips from three sources (in priority order):
    //   1. Chips derived from the response data (e.g. one chip per
    //      phone number returned).
    //   2. Chips the dispatcher plan attached to this read.
    const tool = TOOLS[plan.tool] || {};
    const derived = (typeof tool.deriveChips === 'function') ? (tool.deriveChips(data) || []) : [];
    const actions = chipsToActions([...derived, ...(plan.chips || [])]);
    append('assistant', friendly, actions.length ? { actions } : undefined);
    // Skip voice for reads flagged as noisy-when-read (phone-number
    // lists, long tables, etc.).
    if (!tool.mute) speak(friendly);
  } catch (e) {
    removeNode(thinking);
    append('error', e.message);
  }
}

function proposeWrite(plan) {
  pendingWrite = {
    tool: plan.tool, args: plan.args, narrate: plan.narrate,
    chipsOnSuccess: plan.chips || null,
  };
  const text = plan.narrate || `I'm about to run ${plan.tool}. Confirm?`;
  const inlineConfirm = plan.tool === 'createReceptionist'
    ? {
        actions: [
          { label: 'Confirm create', onClick: executePending },
          { label: 'Cancel', onClick: cancelPending },
        ],
      }
    : undefined;
  append('assistant', text, inlineConfirm);
  confirmText.textContent = text;
  confirmBar.classList.remove('hidden');
  try { confirmBar.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_e) {}
  speak(text);
}

/* Look up the current AI receptionist (assistant) so subsequent
 * writes — updateReceptionistGreeting, updateReceptionistPersona,
 * attachReceptionistToNumber, etc. — can target it by id. Uses the
 * most-recently-modified receptionist when there's more than one. */
async function resolveTargetReceptionist() {
  const { data } = await readTool('listReceptionists', {});
  const recs = (data && data.records) || [];
  if (!recs.length) throw new Error("You don't have any AI receptionists yet — say \"create a receptionist\" first.");
  // Prefer ACTIVE; fall back to first.
  const active = recs.find(r => r.lifecycleStatus === 'ACTIVE') || recs[0];
  return active;
}

async function executePending() {
  if (!pendingWrite) return;
  const { tool, args, chipsOnSuccess } = pendingWrite;
  pendingWrite = null;
  confirmBar.classList.add('hidden');
  const thinking = appendThinking();
  try {
    // If the plan asked for a receptionistId, resolve it now.
    const enriched = { ...(args || {}) };
    if (enriched.needsReceptionistId && !enriched.assistantId) {
      const rec = await resolveTargetReceptionist();
      enriched.assistantId = rec.id;
      enriched.assistantExtensionId = rec.extension && rec.extension.id;
      enriched.fullAssistant = rec;
      delete enriched.needsReceptionistId;
    }
    // If we have a raw phone-number string, look up its numeric id
    // (attach requires the phone-number resource id, not the display).
    if (enriched.needsPhoneNumberLookup && enriched.phoneNumberInput && !enriched.phoneNumberId) {
      const { data } = await readTool('listPhoneNumbers', {});
      const digits = String(enriched.phoneNumberInput).replace(/[^\d+]/g, '');
      const recs = (data && data.records) || [];
      const match = recs.find(p => {
        const pn = String(p.phoneNumber || '').replace(/[^\d+]/g, '');
        return pn && (pn.endsWith(digits) || digits.endsWith(pn));
      });
      if (!match) throw new Error(`Couldn't find a phone number matching "${enriched.phoneNumberInput}" on your account.`);
      enriched.phoneNumberId = match.id;
      enriched.phoneNumberDisplay = match.phoneNumber || enriched.phoneNumberInput;
      delete enriched.needsPhoneNumberLookup;
      delete enriched.phoneNumberInput;
    }
    const { data, text } = await writeTool(tool, enriched);
    removeNode(thinking);
    const friendly = text || 'Done.';
    // Tick the checklist row if this tool maps to one.
    const progressKey = TOOL_PROGRESS[tool];
    let actions = chipsToActions(chipsOnSuccess);
    if (progressKey) {
      await markProgress(progressKey, true);
      // If there's a next step in the walkthrough, offer to advance.
      const stepId = (CHECKLIST.find((c) => c.key === progressKey) || {}).stepId;
      const nxt = stepId ? nextStep(stepId) : null;
      if (nxt && nxt.kind !== 'say' && nxt.kind !== 'link') {
        actions.push({ label: 'Next →', onClick: () => runStep(nxt.id) });
      } else if (nxt && (nxt.kind === 'say' || nxt.kind === 'link')) {
        actions.push({ label: 'Wrap up', onClick: () => runStep(nxt.id) });
      }
    }
    let finalMessage = friendly;
    if (tool === 'createReceptionist') {
      const nav = await bgSend({ kind: 'show-created-receptionist', assistantId: data && data.id });
      if (nav && nav.ok) {
        finalMessage += '\n\nI refreshed the main RingCentral window to the new receptionist Skills page.';
      } else {
        finalMessage += `\n\nI created the receptionist, but could not refresh the main RingCentral window automatically${nav && nav.reason ? `: ${nav.reason}` : '.'}`;
      }
    }
    if (tool === 'updateReceptionistCompanyInfo') {
      const website = enriched.website || (data && data.website) || '';
      if (website) {
        await saveCompanyProfile({ ...companyProfile, website });
      }
      const nav = await bgSend({
        kind: 'show-receptionist-company-info',
        assistantId: enriched.assistantId || (data && data.id),
      });
      if (nav && nav.ok) {
        finalMessage += '\n\nI refreshed the main RingCentral window to the receptionist Company info page.';
      } else {
        finalMessage += `\n\nThe website update succeeded, but I could not refresh the Company info page automatically${nav && nav.reason ? `: ${nav.reason}` : '.'}`;
      }
    }
    const attachedNumber = enriched.phoneNumberDisplay || (data && data.phoneNumber) || '';
    const didAttachNumber = tool === 'attachReceptionistToNumber';
    if (didAttachNumber || tool === 'attachReceptionistToBusinessHoursRule') {
      const nav = await bgSend({
        kind: 'show-receptionist-connect',
        assistantId: enriched.assistantId,
        phoneNumber: attachedNumber || null,
      });
      if (nav && nav.ok) {
        finalMessage += didAttachNumber
          ? `\n\nI refreshed the main RingCentral window to the Direct number configuration page so you can see ${attachedNumber || 'the number'} connected.`
          : '\n\nI refreshed the main RingCentral window to the Direct number configuration page.';
      } else {
        finalMessage += `\n\nThe connection succeeded, but I could not refresh the main RingCentral window automatically${nav && nav.reason ? `: ${nav.reason}` : '.'}`;
      }
    }
    append('assistant', finalMessage, actions.length ? { actions } : undefined);
    if (didAttachNumber) launchConfetti();
    speak(friendly);
  } catch (e) {
    removeNode(thinking);
    append('error', `That didn't go through: ${e.message}`);
  }
}

function cancelPending() {
  pendingWrite = null;
  confirmBar.classList.add('hidden');
  append('assistant', "Okay, no changes made.");
  speak("Okay, no changes made.");
}

/* ── walkthrough engine ──────────────────────────────────── */

async function runStep(stepId) {
  const step = findStep(stepId);
  if (!step) return;
  walkthrough = { stepId };

  if (step.kind === 'say') {
    append('assistant', step.text, { actions: chipsToActions(step.chips).concat(nextActions(step)) });
    speak(step.text);
    return;
  }
  if (step.kind === 'prompt') {
    // A chat prompt with suggested-action chips. When the user picks a
    // chip, its `utterance` gets submitted just like they'd typed it.
    append('assistant', step.text, { actions: chipsToActions(step.chips) });
    speak(step.text);
    return;
  }
  if (step.kind === 'link') {
    append('assistant', `${step.label}: ${step.url}`, {
      actions: [
        { label: 'Open in new tab', onClick: () => chrome.tabs.create({ url: step.url }) },
        ...nextActions(step),
      ],
    });
    return;
  }
  if (step.kind === 'navigate') {
    // Push the user's portal tab to the right URL, *then* explain.
    const navResp = await bgSend({ kind: 'navigate-active-tab', url: step.url });
    if (!navResp.ok) {
      append('error',
        `Couldn't navigate to ${step.url}: ${navResp.reason || 'unknown error'}. ` +
        `You can open it manually.`,
        {
          actions: [
            { label: 'Open in new tab', onClick: () => chrome.tabs.create({ url: step.url }) },
            ...nextActions(step),
          ],
        }
      );
      return;
    }
    const actions = [];
    /* Branch chips: explicit Yes/No (or any labelled decision) that
     * either jump to a named step or mark this step complete. When a
     * step has a `branch`, we suppress the generic Next → / End
     * walkthrough chips so the user isn't presented with two competing
     * primary actions on the same line. */
    const hasBranch = Array.isArray(step.branch) && step.branch.length;
    if (hasBranch) {
      for (const b of step.branch) {
        actions.push({
          label: b.label,
          onClick: async () => {
            if (b.markDone && step.progressKey) {
              await markProgress(step.progressKey, true);
              const label = (CHECKLIST.find((c) => c.key === step.progressKey) || {}).label || step.progressKey;
              append('assistant', `Great — marked "${label}" complete.`);
              const nxt = nextStep(step.id);
              if (nxt) runStep(nxt.id);
            } else if (b.nextStepId) {
              runStep(b.nextStepId);
            }
          },
        });
      }
    }
    if (Array.isArray(step.suggestions)) {
      for (const phrase of step.suggestions) {
        actions.push({ label: phrase, onClick: () => submitUtterance(phrase) });
      }
    }
    // Let the user mark a step done if they did it in the web UI
    // instead — but only when there's no explicit branch already
    // offering that affordance (branches that include a `markDone`
    // entry already cover this case).
    const branchCoversMarkDone = hasBranch && step.branch.some((b) => b.markDone);
    if (step.progressKey && !branchCoversMarkDone) {
      actions.push({
        label: 'I did it in the web — mark done',
        onClick: async () => {
          await markProgress(step.progressKey, true);
          append('assistant', `Great — marked "${(CHECKLIST.find((c) => c.key === step.progressKey) || {}).label || step.progressKey}" complete.`);
          const nxt = nextStep(step.id);
          if (nxt) runStep(nxt.id);
        },
      });
    }
    // Hide the generic Next →/End-walkthrough row when an explicit
    // branch is presenting the user with a decision instead.
    if (!hasBranch) {
      for (const a of nextActions(step)) actions.push(a);
    } else {
      actions.push({ label: 'End walkthrough', onClick: () => { walkthrough = null; append('assistant', 'Walkthrough ended.'); } });
    }
    append('assistant', step.text, { actions });
    speak(step.text);
    return;
  }
  if (step.kind === 'ask') {
    if (step.intro) {
      append('assistant', step.intro);
      speak(step.intro);
    }
    const thinking = appendThinking();
    try {
      const { text } = await readTool(step.tool, {});
      removeNode(thinking);
      const offer = step.offer ? step.offer.prompt : null;
      const combined = offer ? `${text}\n\n${offer}` : text;
      append('assistant', combined, { actions: nextActions(step) });
      speak(combined);
    } catch (e) {
      removeNode(thinking);
      append('error', e.message);
    }
    return;
  }
}

function nextActions(step) {
  const nxt = nextStep(step.id);
  const acts = [];
  if (nxt) acts.push({ label: 'Next →', onClick: () => runStep(nxt.id) });
  acts.push({ label: 'End walkthrough', onClick: () => { walkthrough = null; append('assistant', "Walkthrough ended."); } });
  return acts;
}

/** Turn a dispatcher/walkthrough `chips` list into `append()` actions.
 * Each chip becomes a button that submits its `utterance` as a fresh
 * chat turn — so Aria can react to it exactly as if the user typed it. */
function chipsToActions(chips) {
  if (!Array.isArray(chips)) return [];
  return chips.map((c) => ({
    label: c.label,
    onClick: () => submitUtterance(c.utterance),
  }));
}

/* ── token freshness listener ────────────────────────────── */

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.rcAgentToken) {
    refreshStatus();
  }
});

/* ── debug pane ──────────────────────────────────────────── */

function bgSend(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, reason: chrome.runtime.lastError.message });
          return;
        }
        resolve(res || { ok: false, reason: 'no response' });
      });
    } catch (e) {
      resolve({ ok: false, reason: String(e && e.message || e) });
    }
  });
}

function fmtDate(ts) {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    return `${d.toLocaleTimeString()}  (${ago(ts)})`;
  } catch (_e) { return String(ts); }
}

function fmtBody(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  try { return JSON.stringify(body, null, 2); } catch (_e) { return String(body); }
}

function classifyStatus(status, ok) {
  if (status == null) return 'bad-row';
  if (ok === false || status >= 500) return 'bad-row';
  if (status >= 400) return 'warn-row';
  return 'ok-row';
}

function renderTokenCard(current) {
  if (!current || !current.token) {
    debugTokenEl.className = 'rc-debug-card bad';
    debugTokenEl.textContent = 'No token captured yet. Reload service.ringcentral.com, click around the admin portal, or paste one below.';
    return;
  }
  const jwt = decodeJwt(current.token);
  const sample = truncateToken(current.token);
  const lines = [];
  lines.push(['Sample', sample]);
  lines.push(['Captured', fmtDate(current.at)]);
  if (current.sourceUrl) lines.push(['From', current.sourceUrl]);
  if (current.accountIdHint) lines.push(['Account id', current.accountIdHint]);
  let cls = 'good';
  if (jwt.valid) {
    lines.push(['Type', 'JWT']);
    if (jwt.iss) lines.push(['Issuer', String(jwt.iss)]);
    if (jwt.aud) lines.push(['Audience', Array.isArray(jwt.aud) ? jwt.aud.join(', ') : String(jwt.aud)]);
    if (jwt.sub) lines.push(['Subject', String(jwt.sub)]);
    if (jwt.scope) lines.push(['Scope', String(jwt.scope)]);
    if (jwt.exp) {
      const secs = jwt.expiresInSec;
      const when = new Date(jwt.exp * 1000);
      let expHuman;
      if (secs == null) {
        expHuman = when.toLocaleString();
      } else if (secs < 0) {
        expHuman = `${when.toLocaleString()}  — EXPIRED ${Math.abs(secs)}s ago`;
        cls = 'bad';
      } else if (secs < 120) {
        expHuman = `${when.toLocaleString()}  — expires in ${secs}s (very soon!)`;
        cls = 'warn';
      } else {
        const mins = Math.floor(secs / 60);
        expHuman = `${when.toLocaleString()}  — expires in ~${mins} min`;
      }
      lines.push(['Expires', expHuman]);
    }
  } else {
    lines.push(['Type', 'opaque (not a JWT)']);
  }

  debugTokenEl.className = `rc-debug-card ${cls}`;
  debugTokenEl.innerHTML = '';
  const kv = document.createElement('div');
  kv.className = 'rc-debug-kv';
  for (const [k, v] of lines) {
    const kEl = document.createElement('span');
    kEl.className = 'k';
    kEl.textContent = k;
    const vEl = document.createElement('span');
    vEl.className = 'v';
    vEl.textContent = String(v);
    kv.appendChild(kEl);
    kv.appendChild(vEl);
  }
  debugTokenEl.appendChild(kv);
}

function renderCaptureList(items) {
  debugCaptures.innerHTML = '';
  debugCapturesCount.textContent = items && items.length ? `(${items.length})` : '';
  if (!items || !items.length) {
    const li = document.createElement('li');
    li.className = 'rc-debug-empty';
    li.textContent = 'No captures recorded yet.';
    debugCaptures.appendChild(li);
    return;
  }
  for (const c of items) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'row-head';
    const url = document.createElement('span');
    url.className = 'url';
    url.textContent = c.sample || '(no sample)';
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${c.length || 0}ch · ${ago(c.at)}`;
    head.appendChild(url);
    head.appendChild(meta);
    li.appendChild(head);
    if (c.sourceUrl) {
      const src = document.createElement('div');
      src.className = 'meta';
      src.style.marginTop = '2px';
      src.textContent = `from ${c.sourceUrl}`;
      li.appendChild(src);
    }
    debugCaptures.appendChild(li);
  }
}

function renderCallList(items) {
  debugCalls.innerHTML = '';
  debugCallsCount.textContent = items && items.length ? `(${items.length})` : '';
  if (!items || !items.length) {
    const li = document.createElement('li');
    li.className = 'rc-debug-empty';
    li.textContent = 'No API calls yet.';
    debugCalls.appendChild(li);
    return;
  }
  for (const c of items) {
    const li = document.createElement('li');
    li.className = classifyStatus(c.status, c.ok);

    const head = document.createElement('div');
    head.className = 'row-head';
    const url = document.createElement('span');
    url.className = 'url';
    url.textContent = `${c.method || 'GET'}  ${(c.url || '').replace('https://service.ringcentral.com', '').replace('https://api.ringcentral.com', '')}`;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const statusStr = c.status != null ? String(c.status) : (c.error ? 'ERR' : '—');
    meta.textContent = `${statusStr} · ${c.latencyMs != null ? c.latencyMs + 'ms' : '—'} · ${ago(c.at)}`;
    head.appendChild(url);
    head.appendChild(meta);
    li.appendChild(head);

    if (c.error) {
      const err = document.createElement('div');
      err.className = 'meta';
      err.style.color = '#b3261e';
      err.textContent = `Network error: ${c.error}`;
      li.appendChild(err);
    }

    if (c.requestBody) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = 'Request body';
      const pre = document.createElement('pre');
      pre.textContent = fmtBody(c.requestBody);
      det.appendChild(sum);
      det.appendChild(pre);
      li.appendChild(det);
    }
    if (c.responseBody != null) {
      const det = document.createElement('details');
      // Auto-open errors so the user sees what went wrong without clicking.
      if (c.status != null && c.status >= 400) det.open = true;
      const sum = document.createElement('summary');
      sum.textContent = 'Response body';
      const pre = document.createElement('pre');
      pre.textContent = fmtBody(c.responseBody);
      det.appendChild(sum);
      det.appendChild(pre);
      li.appendChild(det);
    }

    debugCalls.appendChild(li);
  }
}

function renderEventList(items) {
  debugEvents.innerHTML = '';
  debugEventsCount.textContent = items && items.length ? `(${items.length})` : '';
  if (!items || !items.length) {
    const li = document.createElement('li');
    li.className = 'rc-debug-empty';
    li.textContent = 'No events.';
    debugEvents.appendChild(li);
    return;
  }
  for (const e of items) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'row-head';
    const m = document.createElement('span');
    m.className = 'url';
    m.textContent = e.msg || '';
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = ago(e.at);
    head.appendChild(m);
    head.appendChild(meta);
    li.appendChild(head);
    if (e.detail) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = 'Detail';
      const pre = document.createElement('pre');
      pre.textContent = fmtBody(e.detail);
      det.appendChild(sum);
      det.appendChild(pre);
      li.appendChild(det);
    }
    debugEvents.appendChild(li);
  }
}

async function renderDebug() {
  const res = await bgSend({ kind: 'get-debug-state' });
  if (!res || !res.ok) {
    debugTokenEl.className = 'rc-debug-card bad';
    debugTokenEl.textContent = `Could not read debug state: ${res && res.reason || 'unknown error'}`;
    return;
  }
  renderTokenCard(res.current);
  const s = res.state || { tokenCaptures: [], apiCalls: [], events: [] };
  renderCaptureList(s.tokenCaptures);
  renderCallList(s.apiCalls);
  renderEventList(s.events);
}

function openDebug() {
  debugPane.classList.remove('hidden');
  renderDebug();
}
function closeDebug() {
  debugPane.classList.add('hidden');
}

async function openDebugWindow() {
  const res = await bgSend({ kind: 'open-debug-window' });
  if (!res || !res.ok) {
    append('error', `Could not open the debug side window: ${res && res.reason || 'unknown error'}`);
  }
}

async function runTestConnection() {
  append('assistant', 'Pinging /restapi/v1.0/account/~ …');
  const res = await bgSend({ kind: 'test-connection' });
  if (res.ok) {
    const name = res.body && res.body.mainNumber && res.body.mainNumber.phoneNumber;
    const id = res.body && (res.body.id || res.body.accountId);
    append('assistant', `Test connection OK (${res.latencyMs}ms). Account ${id || '?'}${name ? ', main number ' + name : ''}.`);
  } else {
    append('error', `Test connection failed: ${res.reason || 'HTTP ' + res.status}${res.body ? '\n' + fmtBody(res.body) : ''}`);
  }
  await renderDebug();
}

async function setManualToken() {
  const v = (debugManualInput.value || '').trim();
  if (!v) return;
  const res = await bgSend({ kind: 'set-manual-token', token: v });
  if (res.ok) {
    debugManualInput.value = '';
    append('assistant', 'Manual token saved. Try a command, or click Test Connection.');
    await refreshStatus();
    await renderDebug();
  } else {
    append('error', `Could not save token: ${res.reason}`);
  }
}

async function clearStoredToken() {
  const res = await bgSend({ kind: 'clear-token' });
  if (res.ok) {
    append('assistant', 'Forgot the captured token. Reload service.ringcentral.com to re-capture.');
    await refreshStatus();
    await renderDebug();
  }
}

async function clearDebugLog() {
  await bgSend({ kind: 'clear-debug-state' });
  await renderDebug();
}

// Live re-render the debug pane whenever new entries land in storage.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if (debugPane.classList.contains('hidden')) return;
  if (changes.rcAgentDebug || changes.rcAgentToken) renderDebug();
});

/* ── event wiring ────────────────────────────────────────── */

form.addEventListener('submit', (e) => {
  e.preventDefault();
  submitUtterance(textInput.value);
});

/* ── Save-button read-back + advance hook ───────────────
 *
 * When the admin clicks Save on the portal, the content script ships a
 * snapshot of the visible form fields up here. We turn that into a short
 * "here's what you saved" confirmation, then advance the walkthrough to
 * the next step automatically.
 *
 * Dedupe by signature within 2s so the same click doesn't double-fire
 * (the broadcast can race with the post-write reload). */
let lastSaveSig = '';
let lastSaveAt  = 0;

/* Find the walkthrough step whose URL pathname matches the page that was
 * saved. If two steps share a pathname (the two Users sub-steps do —
 * they only differ in query string), prefer the one matching the
 * current walkthrough cursor so a Save on /users/users/default in the
 * "Add User" sub-step advances past it, not back to the list. */
function findStepForPath(currentPath) {
  if (walkthrough && walkthrough.stepId) {
    const cur = findStep(walkthrough.stepId);
    if (cur && cur.url) {
      try { if (new URL(cur.url).pathname === currentPath) return cur; } catch (_e) {}
    }
  }
  for (const s of STEPS) {
    if (!s.url) continue;
    try { if (new URL(s.url).pathname === currentPath) return s; } catch (_e) {}
  }
  return null;
}

function isAirConnectSave(msg) {
  const target = `${String((msg && msg.path) || '')} ${String((msg && msg.href) || '')}`.toLowerCase();
  return /\/application\/ringsenseai\/aireceptionist\/assistants\/[^/?#]+\/connect\b/.test(target);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.kind !== 'rc-save-clicked-broadcast') return;
  const sig = (msg.path || '') + '|' + ((msg.fields || []).length);
  const now = Date.now();
  if (sig === lastSaveSig && (now - lastSaveAt) < 2000) return;
  lastSaveSig = sig;
  lastSaveAt = now;
  try {
    const { message } = readbackForSave(msg);
    const completedAirConnect = isAirConnectSave(msg);
    const readyMessage = 'Your receptionist is ready to use.';
    const finalMessage = completedAirConnect ? `${message}\n\n${readyMessage}` : message;
    append('assistant', finalMessage);
    speak(completedAirConnect ? readyMessage : message);

    if (completedAirConnect) {
      markProgress('attached', true).catch(() => {});
      walkthrough = null;
      launchConfetti();
      return;
    }

    /* Advance the walkthrough: mark the matching step's progress key
     * complete, then run the next step a moment later so the read-back
     * has time to land first. */
    const cur = findStepForPath(msg.path || '');
    if (cur) {
      if (cur.progressKey) {
        markProgress(cur.progressKey, true).catch(() => {});
      }
      const nxt = nextStep(cur.id);
      if (nxt) {
        walkthrough = { stepId: nxt.id };
        setTimeout(() => { runStep(nxt.id).catch(() => {}); }, 1200);
      }
    }
  } catch (e) {
    console.warn('[Aria] save-readback failed:', e);
  }
});
micBtn.addEventListener('click', toggleMic);
confirmYes.addEventListener('click', executePending);
confirmNo.addEventListener('click', cancelPending);
helpBtn.addEventListener('click', () => chrome.tabs.create({ url: HELP_URL }));
settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
debugBtn.addEventListener('click', openDebugWindow);
debugClose.addEventListener('click', closeDebug);
debugRefresh.addEventListener('click', renderDebug);
debugTest.addEventListener('click', runTestConnection);
debugClearLog.addEventListener('click', clearDebugLog);
debugManualSet.addEventListener('click', setManualToken);
debugManualInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); setManualToken(); }
});
debugClearToken.addEventListener('click', clearStoredToken);

/* ── boot ────────────────────────────────────────────────── */

(async function boot() {
  await loadPrefs();
  await loadCompanyProfile();
  await refreshStatus();
  await refreshProgress();
  const cn = companyProfile && companyProfile.name;
  const greeting =
    "Hi, I'm Aria — I help you set up and manage your AI Receptionist. " +
    (cn
      ? `I have your company on file as "${cn}" — I'll use that in the receptionist's greeting. `
      : "When you create a receptionist, I'll look up your RingCentral company info so callers hear the company name in the greeting. ") +
    "Tell me in plain English what you want, or pick one of the suggestions below.";
  const chips = defaultChips();
  const actions = chips.map((c) => ({
    label: c.label,
    onClick: () => submitUtterance(c.utterance),
  }));
  append('assistant', greeting, { actions });
  speak(greeting);
})();

// Suppress unused-import warnings — these are used dynamically via the
// dispatcher's pattern matcher and tool registry.
void STEPS;
