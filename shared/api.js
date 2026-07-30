/* api.js — RingCentral REST client.
 *
 * Auth model: the modern RingCentral admin portal at service.ringcentral.com
 * authenticates by HTTP session cookies + a `csrftoken` request header.
 * It does NOT use bearer tokens against api.ringcentral.com — those calls
 * always come back as "OAuth token is invalid" / 401 because the portal
 * never issues a bearer token to begin with.
 *
 * So all REST traffic is routed through the portal's same-origin proxy:
 *
 *   https://service.ringcentral.com/api/proxy/restapi/v1.0/...    (platform REST API)
 *   https://service.ringcentral.com/api/proxy/restapi/v2/...       (newer endpoints)
 *   https://service.ringcentral.com/mobile/api/...                 (legacy portal endpoints)
 *
 * Cookies and the csrftoken header are supplied by the content script
 * running in the portal tab — the side panel sends a message to the
 * service worker, which forwards it to that content script and the
 * fetch happens in the page context.
 *
 * Every call is logged to the Debug pane via logApiCall().
 */

import { TOOLS, AIR_APP_ID, runComposite } from './tools.js';
import { logApiCall } from './debug.js';

/* ── accountId + extensionId auto-resolution ──────────────────
 * The AIR API requires the numeric account/extension IDs — the "~"
 * alias only works on the plain restapi. On first use we hit
 * /api/proxy/restapi/v1.0/account/~/business-address (mounted under
 * the AIR app) which returns the account URI with the numeric ID; we
 * cache it in chrome.storage.session so subsequent calls skip the
 * lookup. */

const ACCOUNT_ID_KEY   = 'airAccountId';
const EXTENSION_ID_KEY = 'airExtensionId';

let cachedAccountId = null;
let cachedExtensionId = null;

async function getCachedIds() {
  if (cachedAccountId && cachedExtensionId) return { accountId: cachedAccountId, extensionId: cachedExtensionId };
  const out = await new Promise((resolve) => {
    chrome.storage.session.get([ACCOUNT_ID_KEY, EXTENSION_ID_KEY], resolve);
  });
  cachedAccountId  = (out && out[ACCOUNT_ID_KEY])   || null;
  cachedExtensionId = (out && out[EXTENSION_ID_KEY]) || null;
  return { accountId: cachedAccountId, extensionId: cachedExtensionId };
}

async function saveCachedIds(accountId, extensionId) {
  cachedAccountId  = accountId  || cachedAccountId;
  cachedExtensionId = extensionId || cachedExtensionId;
  return new Promise((resolve) => {
    const patch = {};
    if (accountId)   patch[ACCOUNT_ID_KEY]   = String(accountId);
    if (extensionId) patch[EXTENSION_ID_KEY] = String(extensionId);
    chrome.storage.session.set(patch, resolve);
  });
}

if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    if (changes[ACCOUNT_ID_KEY] && changes[ACCOUNT_ID_KEY].newValue == null) cachedAccountId = null;
    if (changes[EXTENSION_ID_KEY] && changes[EXTENSION_ID_KEY].newValue == null) cachedExtensionId = null;
  });
}

export async function resolveAccountId() {
  const cached = await getCachedIds();
  if (cached.accountId) return cached.accountId;
  // GET /apps/{appId}/api/proxy/restapi/v1.0/account/~/ returns { id: <number>, ... }
  const path = `/apps/${AIR_APP_ID}/api/proxy/restapi/v1.0/account/~/`;
  const body = await rcFetch({ method: 'GET', path, query: null, body: null });
  const accountId = body && (body.id || body.accountId);
  if (!accountId) throw new Error('Could not resolve accountId from /account/~');
  await saveCachedIds(String(accountId), null);
  return String(accountId);
}

export async function resolveExtensionId() {
  const cached = await getCachedIds();
  if (cached.extensionId) return cached.extensionId;
  // GET /apps/{appId}/api/proxy/restapi/v1.0/account/~/extension/~/ returns the current user's extension.
  const path = `/apps/${AIR_APP_ID}/api/proxy/restapi/v1.0/account/~/extension/~/`;
  const body = await rcFetch({ method: 'GET', path, query: null, body: null });
  const extensionId = body && (body.id || body.extensionId);
  if (!extensionId) throw new Error('Could not resolve extensionId from /extension/~');
  await saveCachedIds(null, String(extensionId));
  return String(extensionId);
}

/* ── token store ─────────────────────────────────────────── */
/* Kept for backward compatibility with the Debug pane's
 * "current token" widget — but tokens are no longer required to make
 * calls. The csrftoken cookie + session cookies on
 * service.ringcentral.com do all the work. */

const TOKEN_KEY = 'rcAgentToken';

export async function getToken() {
  return new Promise((resolve) => {
    chrome.storage.session.get([TOKEN_KEY], (out) => {
      resolve((out && out[TOKEN_KEY]) || null);
    });
  });
}

export async function setToken(token, accountIdHint) {
  return new Promise((resolve) => {
    chrome.storage.session.set({
      [TOKEN_KEY]: {
        token,
        accountIdHint: accountIdHint || null,
        at: Date.now(),
      },
    }, resolve);
  });
}

export async function clearToken() {
  return new Promise((resolve) => {
    chrome.storage.session.remove([TOKEN_KEY], resolve);
  });
}

/* ── path normalisation ──────────────────────────────────── */

function normalisePath(rawPath) {
  let path = String(rawPath || '');
  if (!path.startsWith('/')) path = '/' + path;
  // Tool definitions still use `/restapi/v1.0/...` — route them through
  // the portal's REST proxy automatically.
  if (path.startsWith('/restapi/')) {
    path = '/api/proxy' + path;
  }
  return path;
}

/* Best-effort short error message extracted from a response body. */
function extractErrorMessage(body, status) {
  if (body && typeof body === 'object') {
    if (body.message) return body.message;
    if (body.error_description) return body.error_description;
    if (body.errorCode && body.errors && body.errors[0] && body.errors[0].message) {
      return `${body.errorCode}: ${body.errors[0].message}`;
    }
    if (body.errorCode) return body.errorCode;
    if (body.error) return typeof body.error === 'string' ? body.error : JSON.stringify(body.error);
    if (body.status && body.status.message) return body.status.message;
  }
  if (typeof body === 'string' && body.length < 240) return body;
  return `RingCentral API returned HTTP ${status}.`;
}

/* ── core fetch wrapper ──────────────────────────────────── */

export async function rcFetch({ method, path, query, body }) {
  const fullPath = normalisePath(path);
  // Send through background → content script in the service.ringcentral.com tab.
  const started = Date.now();
  let res;
  try {
    res = await chrome.runtime.sendMessage({
      kind: 'rc-api-call-via-portal',
      method: method || 'GET',
      path: fullPath,
      query: query || null,
      body: body === undefined ? null : body,
    });
  } catch (e) {
    const latencyMs = Date.now() - started;
    await logApiCall({
      method: method || 'GET',
      url: 'https://service.ringcentral.com' + fullPath,
      status: null,
      latencyMs,
      ok: false,
      requestBody: body || null,
      error: String(e && e.message || e),
    });
    throw new Error(`Could not reach the extension service worker: ${e && e.message || e}`);
  }
  if (!res) {
    throw new Error(
      'Empty response from the portal tab. Reload service.ringcentral.com ' +
      'and try again.'
    );
  }
  if (!res.ok) {
    const status = res.status;
    const msg = extractErrorMessage(res.body, status);
    if (status === 401 || status === 403) {
      const err = new Error(
        `RingCentral rejected the request (HTTP ${status}). Server said: ${msg}. ` +
        `This usually means the session on service.ringcentral.com expired — ` +
        `reload that tab to sign in again. (Open the Debug panel for full details.)`
      );
      err.status = status;
      err.body = res.body;
      throw err;
    }
    if (res.error && !status) {
      const err = new Error(
        res.error.includes('content script')
          ? res.error
          : `Network error talking to RingCentral: ${res.error}`
      );
      err.body = res.body;
      throw err;
    }
    const err = new Error(`${msg} (HTTP ${status})`);
    err.status = status;
    err.body = res.body;
    throw err;
  }
  return res.body;
}

/* ── tool invocation ─────────────────────────────────────── */

/* Substitute :param placeholders in a path from an args object.
 * Values consumed here are stripped from the args before they're
 * shipped as a body/query — so `attachReceptionistToNumber` args like
 * `{ receptionistId: 'r-123', assignmentType, assignmentValue }` fills
 * `/receptionists/:receptionistId/assignments` without leaking the ID
 * into the request body. Unmatched placeholders throw so we never
 * fire a request with a literal ":receptionistId" in the URL. */
function substitutePath(rawPath, args) {
  const consumedKeys = new Set();
  const filled = String(rawPath || '').replace(/:([A-Za-z][A-Za-z0-9_]*)/g, (_m, key) => {
    if (args && Object.prototype.hasOwnProperty.call(args, key) && args[key] != null) {
      consumedKeys.add(key);
      return encodeURIComponent(String(args[key]));
    }
    throw new Error(
      `Missing "${key}" for this action. ` +
      (key === 'receptionistId'
        ? 'Say "list my receptionists" first, or include the receptionist name/ID in your request.'
        : `Include ${key} in the request.`)
    );
  });
  return { path: filled, consumedKeys };
}

/* Args that are structural (path params, dispatcher-only hints) and
 * must NOT be shipped in the request body. Path substitution already
 * consumes the ones present in the URL, but these might not be — e.g.
 * updateReceptionistGreeting's assistantId is used by the buildBody
 * only. Filtering here keeps them out of the JSON payload. */
/* Keys that get stripped from the auto-body only. buildBody functions
 * still see them via the second argument (full args). */
const NON_BODY_ARG_KEYS = new Set([
  'needsReceptionistId',
  'needsPhoneNumberLookup',
  'phoneNumberInput',
  'receptionistId',
  'assignmentId',
  'voiceLabel',
  'companyName',
  'companyAddress',
  'phoneNumberDisplay',
  'fullAssistant',
  'fullGreetingSkill',
  'currentRule',
  'assistantId',           // consumed via path or buildBody; never in body
  'assistantExtensionId',
]);

export async function callTool(name, args = {}) {
  const tool = TOOLS[name];
  if (!tool) throw new Error(`Unknown tool: ${name}`);

  // Composite tools (createReceptionist etc.) are orchestrated by the
  // tools module — each sub-step calls back into callTool.
  if (tool.isComposite) {
    return runComposite(name, args, (stepName, stepArgs) => callTool(stepName, stepArgs));
  }

  // Auto-fill :accountId / :extensionId placeholders from the cached
  // resolvers so callers don't have to pass them on every call.
  const enrichedArgs = { ...args };
  if (/(:accountId)\b/.test(tool.path) && !enrichedArgs.accountId) {
    enrichedArgs.accountId = await resolveAccountId();
  }
  if (/(:extensionId)\b/.test(tool.path) && !enrichedArgs.extensionId) {
    enrichedArgs.extensionId = await resolveExtensionId();
  }

  const { path, consumedKeys } = substitutePath(tool.path, enrichedArgs);

  // Strip path-substituted and structural keys before shaping the
  // request body/query.
  const rest = {};
  for (const [k, v] of Object.entries(enrichedArgs || {})) {
    if (consumedKeys.has(k)) continue;
    if (NON_BODY_ARG_KEYS.has(k)) continue;
    rest[k] = v;
  }

  const method = (tool.method || 'GET').toUpperCase();
  const isBodyMethod = method === 'POST' || method === 'PUT' || method === 'PATCH';

  // buildBody receives the enriched args as the 2nd param so it can
  // reach path-substituted keys (assistantId, assistantExtensionId,
  // fullAssistant, etc.) — those are excluded from `rest` (the auto-
  // body) but still needed by builders.
  const body = isBodyMethod
    ? (tool.buildBody ? tool.buildBody(enrichedArgs, enrichedArgs) : rest)
    : undefined;

  const query = !isBodyMethod
    ? (tool.buildQuery ? tool.buildQuery(enrichedArgs, enrichedArgs)
       : (tool.defaultQuery ? { ...(tool.defaultQuery() || {}), ...rest } : (Object.keys(rest).length ? rest : null)))
    : null;

  return rcFetch({ method, path, query, body });
}

/* High-level helpers used by the side panel — run the tool, then run
 * the tool's summarize() to produce a friendly sentence.
 *
 * Read/write is decided by `tool.isWrite` (true = mutation). */

export async function readTool(name, args) {
  const tool = TOOLS[name];
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (tool.isWrite) throw new Error(`${name} is a write action — use writeTool.`);
  const data = await callTool(name, args);
  return { data, text: tool.summarize ? tool.summarize(data, args) : null };
}

export async function writeTool(name, args) {
  const tool = TOOLS[name];
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (!tool.isWrite) throw new Error(`${name} is a read action — use readTool.`);
  const data = await callTool(name, args);
  return { data, text: tool.summarize ? tool.summarize(data, args) : null };
}

/* Narrate the proposed write so the side panel can read it back to the
 * user before actually firing the call. */
export function narrateWrite(name, args) {
  const tool = TOOLS[name];
  if (!tool || !tool.narrate) return null;
  return tool.narrate(args);
}
