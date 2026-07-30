/* background.js — MV3 service worker (module).
 *
 * Responsibilities:
 *  - Receive tokens sniffed by the content script and store them in
 *    chrome.storage.session (memory only, cleared on browser restart).
 *  - Mirror every capture into the debug log (debug.js) so the side
 *    panel's Debug pane can show what we've seen and when.
 *  - Open the side panel when the user clicks the floating launcher,
 *    the toolbar action, or sends a Cmd/Ctrl+E-style hotkey.
 *  - Relay DOM walkthrough messages from the side panel to the active
 *    tab's content script (highlight a selector, clear the highlight).
 *  - Service the Debug pane: get/clear debug state, set a manual token,
 *    run a Test Connection against /restapi/v1.0/account/~.
 *
 * No long-running state lives here — the service worker can be unloaded
 * at any time and re-spawned on demand. All state goes through
 * chrome.storage.session.
 */

import {
  logTokenCapture,
  logApiCall,
  logEvent,
  getDebugState,
  clearDebugState,
} from './shared/debug.js';

const TOKEN_KEY = 'rcAgentToken';
const CSRF_KEY = 'rcAgentCsrf';
let debugWindowId = null;
/* The portal hosts the platform REST API behind its own same-origin
 * proxy and authenticates via session cookies + a csrftoken header.
 * api.ringcentral.com Bearer auth is NOT what the modern admin portal
 * uses, so this host is only kept around for documentation / debug
 * panel copy. All real API traffic goes through service.ringcentral.com. */
const PORTAL_HOST = 'https://service.ringcentral.com';
const DIRECT_NUMBER_CONNECT_PAGE = 'connect?channel=direct-number#direct-number';

/* Find the most recent service.ringcentral.com tab to run page-context
 * API calls in. Cookies and the csrftoken cookie live there, so fetches
 * issued from that tab are authenticated automatically. */
async function findPortalTab() {
  let tabs = await chrome.tabs.query({ url: 'https://service.ringcentral.com/*' });
  if (!tabs.length) return null;
  tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return tabs[0];
}

async function getMainWindowForSideWindow() {
  try {
    const tab = await findPortalTab();
    if (tab && tab.windowId != null) {
      return await chrome.windows.get(tab.windowId);
    }
  } catch (_e) {}
  try {
    return await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  } catch (_e) {
    return null;
  }
}

async function openDebugSideWindow() {
  const url = chrome.runtime.getURL('sidepanel/debug.html');
  if (debugWindowId != null) {
    try {
      await chrome.windows.update(debugWindowId, { focused: true });
      return { ok: true, windowId: debugWindowId, reused: true };
    } catch (_e) {
      debugWindowId = null;
    }
  }

  const base = await getMainWindowForSideWindow();
  const width = 760;
  const height = Math.max(620, Math.min(1100, (base && base.height) || 840));
  const top = (base && typeof base.top === 'number') ? base.top : 40;
  const left = (base && typeof base.left === 'number' && typeof base.width === 'number')
    ? Math.max(0, base.left + base.width - width)
    : undefined;

  const win = await chrome.windows.create({
    url,
    type: 'popup',
    width,
    height,
    top,
    ...(left != null ? { left } : {}),
    focused: true,
  });
  debugWindowId = win && win.id;
  logEvent('debug side window opened', { windowId: debugWindowId });
  return { ok: true, windowId: debugWindowId, reused: false };
}

function receptionistPageUrl(assistantId, page) {
  if (!assistantId) return `${PORTAL_HOST}/application/ringSenseAI/aiReceptionist/assistants`;
  const id = encodeURIComponent(String(assistantId));
  const section = page || 'skills';
  return `${PORTAL_HOST}/application/ringSenseAI/aiReceptionist/assistants/${id}/${section}`;
}

async function showReceptionistPage(assistantId, page, eventName) {
  const tab = await findPortalTab();
  if (!tab || !tab.id) {
    return {
      ok: false,
      reason: 'No service.ringcentral.com tab is open.',
    };
  }
  const targetUrl = receptionistPageUrl(assistantId, page);
  await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 350));
    await chrome.tabs.reload(tab.id, { bypassCache: true });
  } catch (_e) {}
  if (tab.windowId != null) {
    try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (_e) {}
  }
  logEvent(eventName || 'portal navigated/refreshed to receptionist page', {
    assistantId: assistantId || null,
    page: page || null,
    url: targetUrl,
  });
  return { ok: true, tabId: tab.id, url: targetUrl };
}

async function showCreatedReceptionist(assistantId) {
  return showReceptionistPage(
    assistantId,
    'skills',
    'portal navigated/refreshed to created receptionist skills page',
  );
}

async function showReceptionistConnection(assistantId, phoneNumber) {
  const res = await showReceptionistPage(
    assistantId,
    DIRECT_NUMBER_CONNECT_PAGE,
    'portal navigated/refreshed to receptionist direct number configuration',
  );
  if (res && res.ok) {
    logEvent('portal navigated to receptionist direct number configuration', {
      assistantId: assistantId || null,
      phoneNumber: phoneNumber || null,
      url: res.url,
    });
  }
  return res;
}

async function showReceptionistCompanyInfo(assistantId) {
  return showReceptionistPage(
    assistantId,
    'company-info',
    'portal navigated/refreshed to receptionist company info',
  );
}

/* Allow the toolbar action to open the side panel on whatever tab the
 * user clicked. (sidePanel.open() must be called from a user gesture.) */
chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (_e) {
    // Older Chrome may not support this; that's fine.
  }
  logEvent('extension installed/updated');
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.kind) return;

  if (msg.kind === 'rc-token') {
    chrome.storage.session.set({
      [TOKEN_KEY]: {
        token: msg.token,
        accountIdHint: msg.accountIdHint || null,
        sourceUrl: msg.sourceUrl || null,
        at: msg.at || Date.now(),
      },
    });
    // Fire-and-forget: persist a debug breadcrumb of the capture.
    logTokenCapture(msg.token, msg.sourceUrl || null, msg.accountIdHint || null);
    return;
  }

  if (msg.kind === 'rc-csrf') {
    /* The content script publishes the csrftoken cookie value it sees on
     * the portal. We stash the most recent one for the Debug pane. The
     * actual API calls don't depend on this value — the content script
     * reads it fresh from document.cookie at call time — but having it
     * here makes the debug pane useful. */
    chrome.storage.session.set({
      [CSRF_KEY]: {
        csrftoken: msg.csrftoken,
        sourceUrl: msg.sourceUrl || null,
        at: msg.at || Date.now(),
      },
    });
    logEvent('csrftoken seen', { length: (msg.csrftoken || '').length });
    return;
  }

  if (msg.kind === 'rc-api-call-via-portal') {
    /* Side panel → background → service.ringcentral.com content script
     * fetch. Cookies + csrftoken header are attached automatically in
     * the page context. */
    (async () => {
      const started = Date.now();
      const tab = await findPortalTab();
      if (!tab || !tab.id) {
        await logApiCall({
          method: msg.method || 'GET',
          url: PORTAL_HOST + (msg.path || ''),
          status: null,
          latencyMs: 0,
          ok: false,
          requestBody: msg.body || null,
          error: 'No service.ringcentral.com tab is open',
        });
        sendResponse({
          ok: false,
          status: null,
          error:
            'No service.ringcentral.com tab is open. Sign in to the ' +
            'admin portal in this browser, then try again.',
        });
        return;
      }
      let res;
      try {
        res = await chrome.tabs.sendMessage(tab.id, {
          kind: 'rc-api-call',
          method: msg.method || 'GET',
          path: msg.path,
          query: msg.query || null,
          body: msg.body || null,
        });
      } catch (e) {
        const latencyMs = Date.now() - started;
        await logApiCall({
          method: msg.method || 'GET',
          url: PORTAL_HOST + (msg.path || ''),
          status: null,
          latencyMs,
          ok: false,
          requestBody: msg.body || null,
          error: `tabs.sendMessage failed: ${e && e.message || e}. ` +
                 `The content script may not be loaded on that tab yet — try reloading service.ringcentral.com.`,
        });
        sendResponse({
          ok: false,
          status: null,
          error: 'Could not reach the content script on the portal tab. ' +
                 'Reload the service.ringcentral.com tab and try again.',
        });
        return;
      }
      // Log the call result for the Debug pane.
      await logApiCall({
        method: res && res.method,
        url: res && res.url,
        status: res && res.status,
        latencyMs: res && res.latencyMs,
        ok: res && res.ok,
        requestBody: res && res.requestBody,
        responseBody: res && res.body,
        error: res && res.error,
      });
      sendResponse(res || { ok: false, status: null, error: 'Empty response from content script' });

      /* NOTE: we intentionally do NOT auto-reload the portal tab after a
       * write. Doing so aborts any in-flight follow-up fetch (a common
       * failure mode in the composite createReceptionist flow, where a
       * reload triggered by step 1 killed step 2's fetch with "Failed to
       * fetch"). The AIR admin surface reads its state live from the API,
       * so a page reload isn't needed to see the change reflected. If a
       * user does want to see the classic-portal UI redraw, they can
       * refresh the tab themselves. */
    })();
    return true;
  }

  if (msg.kind === 'rc-save-clicked') {
    /* The content script saw the admin click a Save button. Log the
     * event for the debug pane and re-broadcast so the side panel can
     * pick it up and have Aria review what was just saved. Side panels
     * are in the same extension messaging bus, but the original
     * sendMessage above the service worker is consumed here — so we
     * re-emit it explicitly. */
    logEvent('save button clicked on portal', {
      path: msg.path,
      buttonLabel: msg.buttonLabel,
      fieldCount: Array.isArray(msg.fields) ? msg.fields.length : 0,
    });
    chrome.runtime.sendMessage({
      kind: 'rc-save-clicked-broadcast',
      path: msg.path,
      href: msg.href,
      buttonLabel: msg.buttonLabel,
      fields: msg.fields,
      at: msg.at,
    }).catch(function () { /* no listener (side panel closed) is fine */ });
    return;
  }

  if (msg.kind === 'open-side-panel') {
    /* Chrome propagates the user-gesture activation from the content
     * script's sendMessage call into this onMessage callback — BUT
     * only on the first synchronous turn. Any awaited API call before
     * chrome.sidePanel.open() strips the activation and Chrome rejects
     * the open. So: call sidePanel.open() synchronously (no awaited
     * setOptions, no IIFE wrapping it). The manifest's default_path
     * already points sidepanel/sidepanel.html, so setOptions isn't
     * needed for the normal open path. */
    const windowId = sender.tab && sender.tab.windowId;
    const tabId = sender.tab && sender.tab.id;
    const target = (windowId != null) ? { windowId } : (tabId != null ? { tabId } : null);
    if (!target) {
      sendResponse({ ok: false, reason: 'no tab/window context' });
      return true;
    }
    chrome.sidePanel.open(target).then(
      () => {
        logEvent('side panel opened from launcher', { ...target });
        sendResponse({ ok: true });
      },
      (e) => {
        logEvent('side panel open failed', { reason: String(e && e.message || e), ...target });
        sendResponse({ ok: false, reason: String(e && e.message || e) });
      }
    );
    return true; // keep channel open for async sendResponse
  }

  if (msg.kind === 'highlight' || msg.kind === 'clear-highlight') {
    // Relay to the active tab on the focused window.
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          sendResponse({ ok: false, reason: 'no active tab' });
          return;
        }
        const res = await chrome.tabs.sendMessage(tab.id, msg).catch((e) => ({ ok: false, reason: String(e) }));
        sendResponse(res || { ok: true });
      } catch (e) {
        sendResponse({ ok: false, reason: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.kind === 'open-options') {
    (async () => {
      try {
        await chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
      } catch (e) {
        // Fallback: open the options HTML directly in a new tab.
        try {
          const url = chrome.runtime.getURL('options/options.html');
          await chrome.tabs.create({ url });
          sendResponse({ ok: true });
        } catch (e2) {
          sendResponse({ ok: false, reason: String(e2 && e2.message || e2) });
        }
      }
    })();
    return true;
  }

  if (msg.kind === 'navigate-active-tab') {
    /* Force the user's RingCentral portal tab to `msg.url`. We prefer an
     * existing service.ringcentral.com tab in the same window; failing
     * that, any RingCentral portal tab; failing that, we open a new tab.
     */
    (async () => {
      const url = msg.url;
      if (!url) {
        sendResponse({ ok: false, reason: 'no url' });
        return;
      }
      try {
        // Try the focused window first so the navigation is visible.
        const focusedWindow = await chrome.windows.getLastFocused({ populate: false }).catch(() => null);
        const winId = (focusedWindow && focusedWindow.id) || (sender.tab && sender.tab.windowId) || undefined;

        // 1. Best match: a service.ringcentral.com tab in the focused window.
        let tabs = await chrome.tabs.query({
          url: 'https://service.ringcentral.com/*',
          ...(winId ? { windowId: winId } : {}),
        });
        // 2. Fallback: any service.ringcentral.com tab anywhere.
        if (!tabs.length) {
          tabs = await chrome.tabs.query({ url: 'https://service.ringcentral.com/*' });
        }
        // 3. Final fallback: open a new tab.
        if (!tabs.length) {
          const created = await chrome.tabs.create({ url, active: true });
          sendResponse({ ok: true, tabId: created.id, opened: true });
          return;
        }
        // Pick the most recently active tab in this set.
        tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        const target = tabs[0];
        await chrome.tabs.update(target.id, { url, active: true });
        if (target.windowId != null) {
          try { await chrome.windows.update(target.windowId, { focused: true }); } catch (_e) {}
        }
        sendResponse({ ok: true, tabId: target.id, opened: false });
      } catch (e) {
        sendResponse({ ok: false, reason: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.kind === 'open-debug-window') {
    (async () => {
      try {
        sendResponse(await openDebugSideWindow());
      } catch (e) {
        const reason = String(e && e.message || e);
        logEvent('debug side window open failed', { reason });
        sendResponse({ ok: false, reason });
      }
    })();
    return true;
  }

  if (msg.kind === 'show-created-receptionist') {
    (async () => {
      try {
        sendResponse(await showCreatedReceptionist(msg.assistantId || null));
      } catch (e) {
        const reason = String(e && e.message || e);
        logEvent('portal navigation to created receptionist failed', {
          assistantId: msg.assistantId || null,
          reason,
        });
        sendResponse({ ok: false, reason });
      }
    })();
    return true;
  }

  if (msg.kind === 'show-receptionist-connect') {
    (async () => {
      try {
        sendResponse(await showReceptionistConnection(msg.assistantId || null, msg.phoneNumber || null));
      } catch (e) {
        const reason = String(e && e.message || e);
        logEvent('portal navigation to receptionist connection failed', {
          assistantId: msg.assistantId || null,
          phoneNumber: msg.phoneNumber || null,
          reason,
        });
        sendResponse({ ok: false, reason });
      }
    })();
    return true;
  }

  if (msg.kind === 'show-receptionist-company-info') {
    (async () => {
      try {
        sendResponse(await showReceptionistCompanyInfo(msg.assistantId || null));
      } catch (e) {
        const reason = String(e && e.message || e);
        logEvent('portal navigation to receptionist company info failed', {
          assistantId: msg.assistantId || null,
          reason,
        });
        sendResponse({ ok: false, reason });
      }
    })();
    return true;
  }

  if (msg.kind === 'get-active-tab-url') {
    (async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      sendResponse({ url: tab && tab.url, id: tab && tab.id });
    })();
    return true;
  }

  /* ── Debug pane messages ─────────────────────────────────── */

  if (msg.kind === 'get-debug-state') {
    (async () => {
      const state = await getDebugState();
      const out = await new Promise((r) => chrome.storage.session.get([TOKEN_KEY, CSRF_KEY], (o) => r(o || {})));
      sendResponse({
        ok: true,
        state,
        current: out[TOKEN_KEY] || null,
        csrf: out[CSRF_KEY] || null,
      });
    })();
    return true;
  }

  if (msg.kind === 'clear-debug-state') {
    (async () => {
      await clearDebugState();
      logEvent('debug state cleared by user');
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.kind === 'set-manual-token') {
    (async () => {
      const clean = String(msg.token || '').replace(/^bearer\s+/i, '').trim();
      if (!clean) {
        sendResponse({ ok: false, reason: 'empty token' });
        return;
      }
      await new Promise((r) => chrome.storage.session.set({
        [TOKEN_KEY]: { token: clean, accountIdHint: null, sourceUrl: '(manual paste)', at: Date.now() },
      }, r));
      logEvent('manual token set by user', { length: clean.length });
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.kind === 'clear-token') {
    (async () => {
      await new Promise((r) => chrome.storage.session.remove([TOKEN_KEY], r));
      logEvent('token cleared by user');
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.kind === 'test-connection') {
    /* The modern RingCentral admin portal authenticates by session
     * cookies on service.ringcentral.com plus a csrftoken header, not by
     * a bearer token. So Test Connection now runs the same proxy path
     * the portal itself uses ( /api/proxy/restapi/oauth/session-info ),
     * which echoes back the signed-in account and scopes if the session
     * is valid. */
    (async () => {
      const started = Date.now();
      const tab = await findPortalTab();
      if (!tab || !tab.id) {
        sendResponse({
          ok: false,
          reason:
            'No service.ringcentral.com tab is open. Sign in to the ' +
            'admin portal in this browser, then click Test connection again.',
        });
        return;
      }
      let res;
      try {
        res = await chrome.tabs.sendMessage(tab.id, {
          kind: 'rc-api-call',
          method: 'GET',
          path: '/api/proxy/restapi/oauth/session-info',
        });
      } catch (e) {
        sendResponse({
          ok: false,
          reason:
            `Could not reach the portal tab (${e && e.message || e}). ` +
            'Reload service.ringcentral.com and try again.',
        });
        return;
      }
      await logApiCall({
        method: res && res.method,
        url: res && res.url,
        status: res && res.status,
        latencyMs: res && res.latencyMs,
        ok: res && res.ok,
        responseBody: res && res.body,
        error: res && res.error,
      });
      sendResponse({
        ok: !!(res && res.ok),
        status: res && res.status,
        latencyMs: res && res.latencyMs,
        body: res && res.body,
        reason: (res && res.error) || (res && !res.ok ? `HTTP ${res.status}` : undefined),
      });
    })();
    return true;
  }

  if (msg.kind === 'log-api-call') {
    // Side panel asks us to persist an API call entry into the debug log.
    (async () => {
      await logApiCall(msg.entry || {});
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.kind === 'log-event') {
    (async () => {
      await logEvent(msg.msg || '', msg.detail || null);
      sendResponse({ ok: true });
    })();
    return true;
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === debugWindowId) debugWindowId = null;
});

/* If the user clicks the toolbar action while on a non-RingCentral page,
 * we still want the side panel to come up. */
chrome.action.onClicked.addListener(async (tab) => {
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (_e) { /* setPanelBehavior should already handle this */ }
});
