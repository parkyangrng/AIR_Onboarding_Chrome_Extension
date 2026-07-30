/* token-capture.js — runs in the MAIN world of *.ringcentral.com pages.
 *
 * The admin portal calls api.ringcentral.com with a Bearer access_token in
 * the Authorization header on every XHR. We monkey-patch XMLHttpRequest and
 * fetch so that on each outgoing request that carries an Authorization
 * header, we mirror the token over to the content script via postMessage.
 * The content script forwards it to the background service worker, which
 * stores it in chrome.storage.session for the agent to use.
 *
 * Never logged, never persisted across browser restarts.
 */

(function () {
  if (window.__rcAgentTokenCaptureInstalled) return;
  window.__rcAgentTokenCaptureInstalled = true;

  function publish(token, sourceUrl, accountIdHint) {
    if (!token) return;
    // Strip "Bearer " prefix if present.
    var clean = String(token).replace(/^bearer\s+/i, '').trim();
    if (!clean) return;
    // Filter obvious non-JWTs that aren't useful (e.g. opaque session
    // cookies that show up in some Authorization-like headers). We still
    // forward anything that looks like a Bearer-style opaque token, but
    // skip values that are clearly not credentials.
    if (clean.length < 16) return;
    window.postMessage({
      type: 'rc-agent-token',
      source: 'rc-token-capture',
      token: clean,
      sourceUrl: sourceUrl || null,
      accountIdHint: accountIdHint || null,
      at: Date.now(),
    }, window.location.origin);
  }

  function isRingCentralUrl(url) {
    try {
      var u = new URL(url, window.location.href);
      // ANY *.ringcentral.com host — we don't filter by path because the
      // admin portal hits a growing set of endpoints (v2, scim,
      // account-provisioning, etc.) and we'd rather over-capture than miss.
      return /(^|\.)ringcentral\.com$/.test(u.hostname);
    } catch (e) {
      return false;
    }
  }

  function accountIdFromUrl(url) {
    try {
      var u = new URL(url, window.location.href);
      var m = u.pathname.match(/\/account\/(\d+)/);
      return m ? m[1] : null;
    } catch (e) { return null; }
  }

  /* ── XHR hook ────────────────────────────────────────────── */
  var XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    var origOpen = XHR.prototype.open;
    var origSet = XHR.prototype.setRequestHeader;
    var origSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      this.__rcUrl = url;
      this.__rcMethod = method;
      return origOpen.apply(this, arguments);
    };

    XHR.prototype.setRequestHeader = function (name, value) {
      try {
        if (String(name).toLowerCase() === 'authorization' && isRingCentralUrl(this.__rcUrl)) {
          publish(value, this.__rcUrl, accountIdFromUrl(this.__rcUrl));
        }
      } catch (e) {}
      return origSet.apply(this, arguments);
    };

    XHR.prototype.send = function () {
      return origSend.apply(this, arguments);
    };
  }

  /* ── fetch hook ──────────────────────────────────────────── */
  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      try {
        var url = (typeof input === 'string') ? input : (input && input.url);
        if (isRingCentralUrl(url)) {
          var headers = (init && init.headers) || (input && input.headers);
          var auth = null;
          if (headers) {
            if (typeof headers.get === 'function') {
              auth = headers.get('authorization') || headers.get('Authorization');
            } else if (typeof headers === 'object') {
              for (var k in headers) {
                if (Object.prototype.hasOwnProperty.call(headers, k) && k.toLowerCase() === 'authorization') {
                  auth = headers[k];
                  break;
                }
              }
            }
          }
          if (auth) publish(auth, url, accountIdFromUrl(url));
        }
      } catch (e) {}
      return origFetch.apply(this, arguments);
    };
  }

  /* ── localStorage / sessionStorage sweep at boot ─────────── */
  function jwtScan() {
    var hay = [];
    try { for (var i = 0; i < localStorage.length; i++) hay.push(localStorage.getItem(localStorage.key(i))); } catch (e) {}
    try { for (var j = 0; j < sessionStorage.length; j++) hay.push(sessionStorage.getItem(sessionStorage.key(j))); } catch (e) {}
    for (var k = 0; k < hay.length; k++) {
      var s = hay[k];
      if (typeof s !== 'string') continue;
      var m = s.match(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/);
      if (m) { publish(m[0], '(localStorage/sessionStorage sweep)'); return; }
    }
  }
  setTimeout(jwtScan, 250);
})();
