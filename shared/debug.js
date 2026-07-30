/* debug.js — circular-buffer debug log for the extension.
 *
 * Tracks two streams:
 *  - tokenCaptures: every time the content script publishes a fresh
 *    bearer token, what URL it came from, and a (truncated) sample.
 *  - apiCalls: every fetch we (the side panel) make against the
 *    RingCentral API, with method, URL, status, latency, response body.
 *
 * Both are persisted in chrome.storage.session so the side panel and
 * debug side window can read them on open. Bounded to recent entries so
 * we never balloon.
 *
 * Sensitive data is truncated: tokens are stored as `<first8>…<last8>`
 * to make them recognizable across entries without exposing the full
 * value to anything reading chrome.storage.session.
 */

const KEY = 'rcAgentDebug';
const MAX = 200;

const empty = () => ({ tokenCaptures: [], apiCalls: [], events: [] });

async function readAll() {
  return new Promise((resolve) => {
    chrome.storage.session.get([KEY], (out) => {
      resolve((out && out[KEY]) || empty());
    });
  });
}

async function writeAll(state) {
  return new Promise((resolve) => {
    chrome.storage.session.set({ [KEY]: state }, resolve);
  });
}

function push(arr, item) {
  arr.unshift(item);
  while (arr.length > MAX) arr.pop();
  return arr;
}

export function truncateToken(token) {
  if (!token || typeof token !== 'string') return '';
  if (token.length <= 18) return token;
  return `${token.slice(0, 8)}…${token.slice(-8)} (${token.length}ch)`;
}

/* Returns {valid, header, payload, exp, expiresInSec} for a JWT, or
 * {valid:false} if the string doesn't look like a JWT. Pure local
 * parse — no signature verification. */
export function decodeJwt(token) {
  if (!token) return { valid: false };
  const parts = String(token).split('.');
  if (parts.length !== 3) return { valid: false };
  try {
    const dec = (s) => {
      const pad = s + '='.repeat((4 - (s.length % 4)) % 4);
      const b64 = pad.replace(/-/g, '+').replace(/_/g, '/');
      const txt = atob(b64);
      return JSON.parse(decodeURIComponent(escape(txt)));
    };
    const header = dec(parts[0]);
    const payload = dec(parts[1]);
    const now = Math.floor(Date.now() / 1000);
    return {
      valid: true,
      header,
      payload,
      exp: payload.exp || null,
      expiresInSec: payload.exp ? (payload.exp - now) : null,
      iss: payload.iss || null,
      aud: payload.aud || null,
      sub: payload.sub || null,
      scope: payload.scope || null,
    };
  } catch (_e) {
    return { valid: false };
  }
}

export async function logTokenCapture(token, sourceUrl, accountIdHint) {
  try {
    const state = await readAll();
    push(state.tokenCaptures, {
      at: Date.now(),
      sourceUrl: sourceUrl || null,
      accountIdHint: accountIdHint || null,
      sample: truncateToken(token),
      length: token ? token.length : 0,
    });
    await writeAll(state);
  } catch (_e) {}
}

export async function logApiCall(entry) {
  try {
    const state = await readAll();
    push(state.apiCalls, {
      at: Date.now(),
      method: entry.method || 'GET',
      url: entry.url || '',
      status: entry.status || null,
      latencyMs: entry.latencyMs || null,
      ok: entry.ok !== false,
      requestBody: entry.requestBody || null,
      responseBody: entry.responseBody || null,
      error: entry.error || null,
    });
    await writeAll(state);
  } catch (_e) {}
}

export async function logEvent(msg, detail) {
  try {
    const state = await readAll();
    push(state.events, { at: Date.now(), msg, detail: detail || null });
    await writeAll(state);
  } catch (_e) {}
}

export async function getDebugState() {
  return readAll();
}

export async function clearDebugState() {
  return writeAll(empty());
}

/* For UI: human-friendly relative time. */
export function ago(ts) {
  if (!ts) return '—';
  const ms = Date.now() - ts;
  if (ms < 1000) return 'just now';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
