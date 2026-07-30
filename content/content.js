/* content.js — runs in the ISOLATED world on every *.ringcentral.com page.
 *
 * Responsibilities:
 *  1. Inject token-capture.js into the page's MAIN world so we can sniff
 *     Authorization headers off the portal's own XHRs.
 *  2. Listen for window.postMessage from token-capture.js and forward
 *     captured tokens to the background service worker.
 *  3. Render the floating "Ask RingCentral" launcher button that opens the
 *     side panel. (Side panel itself is sidepanel/sidepanel.html.)
 */

(function () {
  if (window.__rcAgentContentLoaded) return;
  window.__rcAgentContentLoaded = true;

  /* ── 1. Inject MAIN-world token capture ──────────────────── */
  try {
    var s = document.createElement('script');
    s.src = chrome.runtime.getURL('content/token-capture.js');
    s.async = false;
    s.onload = function () { s.remove(); };
    (document.head || document.documentElement).appendChild(s);
  } catch (e) {
    console.warn('[RC Agent] failed to inject token-capture:', e);
  }

  /* ── 2. Forward tokens to background ─────────────────────── */
  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.source !== 'rc-token-capture' || ev.data.type !== 'rc-agent-token') return;
    if (ev.origin !== window.location.origin) return;
    chrome.runtime.sendMessage({
      kind: 'rc-token',
      token: ev.data.token,
      sourceUrl: ev.data.sourceUrl || null,
      accountIdHint: ev.data.accountIdHint || null,
      at: ev.data.at || Date.now(),
    }).catch(function () { /* SW may be napping; safe to drop */ });
  });

  /* ── 3. Floating launcher (segmented: chat pill + settings gear) ── */
  function makeLauncher() {
    if (document.getElementById('rc-agent-launcher-wrap')) return;

    // Wrapper so the chat pill and the settings gear sit side by side.
    var wrap = document.createElement('div');
    wrap.id = 'rc-agent-launcher-wrap';

    // Main "Ask RingCentral" pill → opens the side panel.
    var btn = document.createElement('button');
    btn.id = 'rc-agent-launcher';
    btn.type = 'button';
    btn.title = 'Open the RingCentral AIR setup assistant';
    btn.setAttribute('aria-label', 'Open the RingCentral AIR setup assistant');
    btn.innerHTML =
      '<span class="rc-agent-launcher-dot"></span>' +
      '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M21 12a8 8 0 1 1-3-6.245V3l3 3-3 3v-2.755A6 6 0 1 0 19 12"/>' +
      '<circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/>' +
      '</svg>' +
      '<span class="rc-agent-launcher-label">Ask AIR</span>';
    btn.addEventListener('click', function () {
      chrome.runtime.sendMessage({ kind: 'open-side-panel' }).then(function (r) {
        if (r && r.ok === false) showHint(
          'Couldn\'t open the side panel automatically — click the RingCentral AIR Onboarding ' +
          'icon in your Chrome toolbar (top-right) to open it.'
        );
      }).catch(function () {
        showHint('Click the RingCentral AIR Onboarding icon in your Chrome toolbar to open the side panel.');
      });
    });

    // Settings gear → opens the Options page in a new tab.
    var gear = document.createElement('button');
    gear.id = 'rc-agent-launcher-gear';
    gear.type = 'button';
    gear.title = 'Open extension options (voice, ElevenLabs key, cache)';
    gear.setAttribute('aria-label', 'Open onboarding-assistant extension options');
    gear.innerHTML =
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="3"/>' +
      '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' +
      '</svg>';
    gear.addEventListener('click', function () {
      chrome.runtime.sendMessage({ kind: 'open-options' }).catch(function () {});
    });

    wrap.appendChild(btn);
    wrap.appendChild(gear);
    document.documentElement.appendChild(wrap);
  }

  /* Lightweight inline hint toast — only used when sidePanel.open fails
   * (typically because Chrome lost the user-gesture chain across the
   * message hop). */
  function showHint(text) {
    var existing = document.getElementById('rc-agent-hint');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    var hint = document.createElement('div');
    hint.id = 'rc-agent-hint';
    hint.textContent = text;
    document.documentElement.appendChild(hint);
    setTimeout(function () {
      if (hint.parentNode) hint.parentNode.removeChild(hint);
    }, 7000);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', makeLauncher, { once: true });
  } else {
    makeLauncher();
  }

  /* ── Same-origin API helpers ──────────────────────────────
   *
   * The RingCentral admin portal authenticates via session cookies on
   * service.ringcentral.com plus a `csrftoken` HTTP header (whose value
   * is also published in a cookie of the same name). Bearer tokens are
   * NOT used by the modern portal.
   *
   * So instead of capturing a bearer token and calling api.ringcentral.com
   * from the side panel, we run the fetches from THIS content script —
   * which already has the session cookies and the csrftoken cookie —
   * and route everything through the portal's same-origin proxy at
   * /api/proxy/restapi/... (the legacy /mobile/api/... endpoints work
   * the same way).
   *
   * Side panel → background → content.js → fetch(same-origin) → result.
   */

  function readCookie(name) {
    var prefix = name + '=';
    var parts = (document.cookie || '').split(';');
    for (var i = 0; i < parts.length; i++) {
      var c = parts[i].trim();
      if (c.indexOf(prefix) === 0) return decodeURIComponent(c.substring(prefix.length));
    }
    return null;
  }

  /* The portal sometimes uses one of several cookie names for CSRF
   * (csrftoken on the admin portal, XSRF-TOKEN / csrf-token on others).
   * Try them in order. */
  function readCsrfToken() {
    return readCookie('csrftoken')
        || readCookie('XSRF-TOKEN')
        || readCookie('csrf-token')
        || readCookie('CSRF-TOKEN')
        || readCookie('XSRFToken')
        || null;
  }

  /* Echo the csrftoken into chrome.storage.session whenever we see one,
   * so the side panel's Debug pane can show it. */
  function publishCsrfToken() {
    try {
      var t = readCsrfToken();
      if (t) {
        chrome.runtime.sendMessage({ kind: 'rc-csrf', csrftoken: t, sourceUrl: location.href, at: Date.now() })
              .catch(function () {});
      }
    } catch (_e) {}
  }
  // Publish once on load and again whenever the page navigates client-side.
  publishCsrfToken();
  var lastHref = location.href;
  setInterval(function () { if (location.href !== lastHref) { lastHref = location.href; publishCsrfToken(); } }, 2000);

  /* Build a uuid that mirrors the format the portal uses on its own
   * requests (account_timestamp_random_account). We don't have the
   * account_id here, so we use 0 — the proxy still accepts it. */
  function makeRequestUuid() {
    var ts = Date.now();
    var rand = Math.floor(Math.random() * 1e9);
    return '0_' + ts + '_' + rand + '_0';
  }

  /* Perform an API call from the page context (same-origin, cookies
   * automatically attached). Returns { ok, status, latencyMs, body } via
   * sendResponse. */
  function performApiCall(msg, sendResponse) {
    var path = msg.path || '';
    if (!/^\//.test(path)) path = '/' + path;
    // For relative paths, default to the proxy prefix so legacy
    // /restapi/... entries still work.
    if (!/^\/api\/proxy\//.test(path) && !/^\/mobile\//.test(path) && /^\/restapi\//.test(path)) {
      path = '/api/proxy' + path;
    }
    var url = location.origin + path;
    if (msg.query) {
      var u = new URL(url);
      for (var k in msg.query) {
        if (Object.prototype.hasOwnProperty.call(msg.query, k)) {
          var v = msg.query[k];
          if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
        }
      }
      // Mimic the portal's `nocache` + `uuid` query params so the response
      // never gets cached or de-duped.
      if (!u.searchParams.has('nocache')) u.searchParams.set('nocache', String(Date.now()));
      if (!u.searchParams.has('uuid')) u.searchParams.set('uuid', makeRequestUuid());
      url = u.toString();
    } else {
      var sep = url.indexOf('?') >= 0 ? '&' : '?';
      url = url + sep + 'nocache=' + Date.now() + '&uuid=' + encodeURIComponent(makeRequestUuid());
    }

    var headers = {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    };
    var csrf = readCsrfToken();
    if (csrf) headers['csrftoken'] = csrf;

    var opts = {
      method: msg.method || 'GET',
      headers: headers,
      credentials: 'include',
      mode: 'same-origin',
    };
    if (msg.body !== undefined && msg.body !== null) {
      opts.body = typeof msg.body === 'string' ? msg.body : JSON.stringify(msg.body);
    }

    var started = Date.now();
    fetch(url, opts).then(function (res) {
      return res.text().then(function (text) {
        var body = text;
        try { body = JSON.parse(text); } catch (_e) {}
        var latencyMs = Date.now() - started;
        sendResponse({
          ok: res.ok,
          status: res.status,
          latencyMs: latencyMs,
          url: url,
          method: opts.method,
          requestBody: msg.body || null,
          body: body,
        });
      });
    }).catch(function (e) {
      var latencyMs = Date.now() - started;
      sendResponse({
        ok: false,
        status: null,
        latencyMs: latencyMs,
        url: url,
        method: opts.method,
        requestBody: msg.body || null,
        error: String(e && e.message || e),
      });
    });
  }

  /* ── DOM walkthrough helpers (called from background → SW
   *    forwards messages from the side panel to the active tab).
   *    Highlight a CSS selector, wait for a click on it, etc.
   * ────────────────────────────────────────────────────────── */
  var highlightEl = null;
  chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    if (!msg || !msg.kind) return;
    if (msg.kind === 'rc-api-call') {
      try {
        performApiCall(msg, sendResponse);
      } catch (e) {
        sendResponse({ ok: false, status: null, error: String(e && e.message || e) });
      }
      return true; // keep channel open for async sendResponse
    }
    if (msg.kind === 'rc-read-csrf') {
      sendResponse({ ok: true, csrftoken: readCsrfToken(), url: location.href });
      return true;
    }
    if (msg.kind === 'highlight') {
      clearHighlight();
      try {
        var el = document.querySelector(msg.selector);
        if (el) {
          var rect = el.getBoundingClientRect();
          highlightEl = document.createElement('div');
          highlightEl.className = 'rc-agent-highlight';
          highlightEl.style.left = (rect.left + window.scrollX - 6) + 'px';
          highlightEl.style.top = (rect.top + window.scrollY - 6) + 'px';
          highlightEl.style.width = (rect.width + 12) + 'px';
          highlightEl.style.height = (rect.height + 12) + 'px';
          document.body.appendChild(highlightEl);
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          sendResponse({ ok: true });
          return true;
        }
        sendResponse({ ok: false, reason: 'selector did not match' });
      } catch (e) {
        sendResponse({ ok: false, reason: String(e && e.message || e) });
      }
      return true;
    }
    if (msg.kind === 'clear-highlight') {
      clearHighlight();
      sendResponse({ ok: true });
      return true;
    }
  });
  function clearHighlight() {
    if (highlightEl && highlightEl.parentNode) highlightEl.parentNode.removeChild(highlightEl);
    highlightEl = null;
  }

  /* ── Save-button sanity-check hook ────────────────────────
   *
   * When the admin clicks "Save" anywhere in the portal we capture a
   * snapshot of the visible form values and ship it to the side panel
   * so Aria can review the change before — well, technically just
   * after — it lands. We do NOT block the click; we just shadow it so
   * Aria has something concrete to comment on.
   *
   * "Save" detection is intentionally loose (button text / aria-label /
   * title contains the word "save"), but we exclude the common false
   * positives ("save as", "save draft", "save and add another", etc.
   * are still allowed — those are real saves). Cancel/Close/Discard
   * obviously do not count.
   *
   * The snapshot is deduped per (path + 1.5s window) so multiple
   * rapid-fire clicks don't spam the side panel.
   * ─────────────────────────────────────────────────────── */
  var lastSaveSig = null;
  var lastSaveAt = 0;

  function looksLikeSaveButton(el) {
    if (!el) return false;
    // Walk up to the nearest button-like ancestor (max 4 hops).
    var n = el;
    for (var i = 0; i < 4 && n; i++) {
      var tag = (n.tagName || '').toLowerCase();
      var role = (n.getAttribute && n.getAttribute('role')) || '';
      var type = (n.getAttribute && n.getAttribute('type')) || '';
      if (tag === 'button' || role === 'button' || (tag === 'input' && /^(submit|button)$/i.test(type)) || tag === 'a') {
        var txt = ((n.textContent || '') + ' ' + (n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('title') || '') + ' ' + (n.getAttribute('value') || '')).trim().toLowerCase();
        // Strict positive: token "save" or "update" appearing as a word.
        if (/\bsave\b/.test(txt) || /\b(save and exit|update|apply|done|finish)\b/.test(txt)) {
          // Exclude obvious negatives.
          if (/\b(cancel|discard|delete|remove|close|back)\b/.test(txt)) return false;
          // Exclude disabled controls.
          if (n.disabled || n.getAttribute('aria-disabled') === 'true') return false;
          return n;
        }
      }
      n = n.parentElement;
    }
    return false;
  }

  function findLabelFor(el) {
    if (!el) return '';
    try {
      if (el.id) {
        var lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl && lbl.textContent) return lbl.textContent.trim();
      }
    } catch (_e) {}
    var p = el.closest && el.closest('label');
    if (p && p.textContent) return p.textContent.trim();
    var aria = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
    if (aria) return aria.trim();
    if (el.placeholder) return String(el.placeholder).trim();
    if (el.name) return String(el.name).trim();
    return '';
  }

  function isVisible(el) {
    if (!el) return false;
    if (el.type === 'hidden') return false;
    if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function scrapeFormSnapshot() {
    var out = [];
    var fields = document.querySelectorAll('input, select, textarea, [contenteditable="true"]');
    for (var i = 0; i < fields.length; i++) {
      var el = fields[i];
      var tag = (el.tagName || '').toLowerCase();
      var type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && (type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset' || type === 'file' || type === 'password')) continue;
      if (!isVisible(el)) continue;
      var label = findLabelFor(el);
      var value;
      if (tag === 'select') {
        var opt = el.options && el.options[el.selectedIndex];
        value = opt ? (opt.textContent || opt.value || '').trim() : el.value || '';
      } else if (type === 'checkbox' || type === 'radio') {
        value = !!el.checked;
      } else if (el.getAttribute && el.getAttribute('contenteditable') === 'true') {
        value = (el.textContent || '').trim();
      } else {
        value = (el.value != null ? String(el.value) : '').trim();
      }
      // Skip wholly empty unlabeled fields — too noisy.
      if (!label && (value === '' || value === false)) continue;
      out.push({
        label: label.slice(0, 120),
        name: (el.getAttribute && el.getAttribute('name')) || null,
        id: el.id || null,
        type: type || tag,
        value: typeof value === 'string' ? value.slice(0, 400) : value,
      });
      if (out.length >= 120) break; // safety cap
    }
    return out;
  }

  document.addEventListener('click', function (ev) {
    try {
      var hit = looksLikeSaveButton(ev.target);
      if (!hit) return;
      // Debounce: same path within 1.5s = same click.
      var sig = location.pathname + '|' + (hit.textContent || '').trim().slice(0, 40);
      var now = Date.now();
      if (sig === lastSaveSig && (now - lastSaveAt) < 1500) return;
      lastSaveSig = sig;
      lastSaveAt = now;

      var snapshot = scrapeFormSnapshot();
      chrome.runtime.sendMessage({
        kind: 'rc-save-clicked',
        path: location.pathname,
        href: location.href,
        buttonLabel: (hit.textContent || hit.getAttribute('aria-label') || '').trim().slice(0, 80),
        fields: snapshot,
        at: now,
      }).catch(function () { /* SW may be napping; ignore */ });
    } catch (e) {
      // Never let our hook interfere with the actual click.
      console.warn('[RC Agent] save hook error:', e);
    }
  }, true);
})();
