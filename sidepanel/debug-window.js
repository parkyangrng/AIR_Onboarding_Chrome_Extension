import { decodeJwt, truncateToken, ago } from '../shared/debug.js';

const $ = (sel) => document.querySelector(sel);
const statusEl = $('#rc-debug-window-status');
const refreshBtn = $('#rc-debug-refresh');
const testBtn = $('#rc-debug-test');
const clearBtn = $('#rc-debug-clear');
const tokenEl = $('#rc-debug-token');
const csrfEl = $('#rc-debug-csrf');
const capturesEl = $('#rc-debug-captures');
const callsEl = $('#rc-debug-calls');
const eventsEl = $('#rc-debug-events');
const capturesCount = $('#rc-debug-captures-count');
const callsCount = $('#rc-debug-calls-count');
const eventsCount = $('#rc-debug-events-count');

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

function fmtBody(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  try { return JSON.stringify(body, null, 2); } catch (_e) { return String(body); }
}

function fmtDate(ts) {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    return `${d.toLocaleString()} (${ago(ts)})`;
  } catch (_e) {
    return String(ts);
  }
}

function classifyStatus(status, ok) {
  if (status == null) return 'bad-row';
  if (ok === false || status >= 500) return 'bad-row';
  if (status >= 400) return 'warn-row';
  return 'ok-row';
}

function kvCard(el, rows, cls = '') {
  el.className = `rc-debug-card ${cls}`.trim();
  el.innerHTML = '';
  const kv = document.createElement('div');
  kv.className = 'rc-debug-kv';
  for (const [k, v] of rows) {
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = k;
    const val = document.createElement('span');
    val.className = 'v';
    val.textContent = String(v);
    kv.append(key, val);
  }
  el.appendChild(kv);
}

function renderToken(current) {
  if (!current || !current.token) {
    tokenEl.className = 'rc-debug-card warn';
    tokenEl.textContent = 'No token captured yet. This extension primarily uses service.ringcentral.com session cookies plus CSRF.';
    return;
  }

  const jwt = decodeJwt(current.token);
  const rows = [
    ['Sample', truncateToken(current.token)],
    ['Captured', fmtDate(current.at)],
  ];
  if (current.sourceUrl) rows.push(['From', current.sourceUrl]);
  if (current.accountIdHint) rows.push(['Account id', current.accountIdHint]);

  let cls = 'good';
  if (jwt.valid) {
    rows.push(['Type', 'JWT']);
    if (jwt.iss) rows.push(['Issuer', jwt.iss]);
    if (jwt.aud) rows.push(['Audience', Array.isArray(jwt.aud) ? jwt.aud.join(', ') : jwt.aud]);
    if (jwt.sub) rows.push(['Subject', jwt.sub]);
    if (jwt.scope) rows.push(['Scope', jwt.scope]);
    if (jwt.exp) {
      const expiresAt = new Date(jwt.exp * 1000);
      const seconds = jwt.expiresInSec;
      if (seconds < 0) cls = 'bad';
      else if (seconds < 120) cls = 'warn';
      rows.push(['Expires', `${expiresAt.toLocaleString()} (${seconds}s)`]);
    }
  } else {
    rows.push(['Type', 'opaque']);
  }
  kvCard(tokenEl, rows, cls);
}

function renderCsrf(csrf) {
  if (!csrf || !csrf.csrftoken) {
    csrfEl.className = 'rc-debug-card warn';
    csrfEl.textContent = 'No CSRF token seen yet.';
    return;
  }
  kvCard(csrfEl, [
    ['CSRF length', `${String(csrf.csrftoken).length} characters`],
    ['Captured', fmtDate(csrf.at)],
    ['From', csrf.sourceUrl || 'service.ringcentral.com'],
  ], 'good');
}

function emptyList(el, text) {
  const li = document.createElement('li');
  li.className = 'rc-debug-empty';
  li.textContent = text;
  el.appendChild(li);
}

function renderCaptureList(items) {
  capturesEl.innerHTML = '';
  capturesCount.textContent = items && items.length ? `(${items.length})` : '';
  if (!items || !items.length) {
    emptyList(capturesEl, 'No token captures recorded yet.');
    return;
  }
  for (const c of items) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'row-head';
    const sample = document.createElement('span');
    sample.className = 'url';
    sample.textContent = c.sample || '(no sample)';
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${c.length || 0}ch · ${ago(c.at)}`;
    head.append(sample, meta);
    li.appendChild(head);
    if (c.sourceUrl) {
      const src = document.createElement('div');
      src.className = 'meta';
      src.textContent = `from ${c.sourceUrl}`;
      li.appendChild(src);
    }
    capturesEl.appendChild(li);
  }
}

function addDetails(li, title, value, open = true) {
  if (value == null || value === '') return;
  const details = document.createElement('details');
  details.open = open;
  const summary = document.createElement('summary');
  summary.textContent = title;
  const pre = document.createElement('pre');
  pre.textContent = fmtBody(value);
  details.append(summary, pre);
  li.appendChild(details);
}

function renderCallList(items) {
  callsEl.innerHTML = '';
  callsCount.textContent = items && items.length ? `(${items.length})` : '';
  if (!items || !items.length) {
    emptyList(callsEl, 'No API calls yet.');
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
    const status = c.status != null ? c.status : (c.error ? 'ERR' : '—');
    meta.textContent = `${status} · ${c.latencyMs != null ? c.latencyMs + 'ms' : '—'} · ${ago(c.at)}`;
    head.append(url, meta);
    li.appendChild(head);

    if (c.error) {
      const err = document.createElement('div');
      err.className = 'meta rc-debug-error';
      err.textContent = `Network error: ${c.error}`;
      li.appendChild(err);
    }
    addDetails(li, 'Request body', c.requestBody, true);
    addDetails(li, 'Response body', c.responseBody, true);
    callsEl.appendChild(li);
  }
}

function renderEventList(items) {
  eventsEl.innerHTML = '';
  eventsCount.textContent = items && items.length ? `(${items.length})` : '';
  if (!items || !items.length) {
    emptyList(eventsEl, 'No events.');
    return;
  }
  for (const e of items) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'row-head';
    const msg = document.createElement('span');
    msg.className = 'url';
    msg.textContent = e.msg || '';
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = ago(e.at);
    head.append(msg, meta);
    li.appendChild(head);
    addDetails(li, 'Detail', e.detail, true);
    eventsEl.appendChild(li);
  }
}

async function renderDebug() {
  const res = await bgSend({ kind: 'get-debug-state' });
  if (!res || !res.ok) {
    statusEl.textContent = `Could not read debug state: ${res && res.reason || 'unknown error'}`;
    return;
  }
  const state = res.state || { tokenCaptures: [], apiCalls: [], events: [] };
  renderToken(res.current);
  renderCsrf(res.csrf);
  renderCallList(state.apiCalls);
  renderCaptureList(state.tokenCaptures);
  renderEventList(state.events);
  statusEl.textContent = `${state.apiCalls.length} API calls · ${state.events.length} events · last refreshed ${new Date().toLocaleTimeString()}`;
}

async function testConnection() {
  statusEl.textContent = 'Testing RingCentral session…';
  const res = await bgSend({ kind: 'test-connection' });
  if (res && res.ok) {
    statusEl.textContent = `Test connection OK (${res.latencyMs}ms).`;
  } else {
    statusEl.textContent = `Test connection failed: ${res && (res.reason || res.status) || 'unknown error'}`;
  }
  await renderDebug();
}

async function clearLog() {
  await bgSend({ kind: 'clear-debug-state' });
  await renderDebug();
}

refreshBtn.addEventListener('click', renderDebug);
testBtn.addEventListener('click', testConnection);
clearBtn.addEventListener('click', clearLog);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if (changes.rcAgentDebug || changes.rcAgentToken || changes.rcAgentCsrf) {
    renderDebug();
  }
});

renderDebug();
