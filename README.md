# AIR_onboarding — RingCentral AI Receptionist setup assistant

Meet **Aria**, your RingCentral AI Receptionist (AIR) setup assistant.
She lives in a Chrome side panel that slides in from the right on
**service.ringcentral.com**, and she takes a non-technical admin from
"I've never used AIR" to a live-answering receptionist attached to a
phone number — using plain-English commands, typed or spoken.

Everything is chat-driven, with **suggested-action chips** after every
reply so you can drive Aria one click at a time instead of memorizing
commands.

## What Aria can do

- **Reads your RingCentral company info first.** Before creating a
  receptionist, Aria calls RingCentral's Company info endpoint and uses
  the returned **company name** and address by default. You can still
  override the name, website, or address in chat.
  The name goes into the receptionist's greeting so callers hear it
  right away — e.g. _"Hi, thanks for calling Northern Italian. I'm the AI
  receptionist…"_. The company name is also the default receptionist
  name unless you explicitly say something like _"named 123men"_. The
  website is saved on the assistant and folded into the company context
  used to build the receptionist. On an existing receptionist, saying
  _"my company website is yourdomain.com"_ now offers a confirmed
  company-info update, refreshes the Company info page afterward, then
  offers next-step actions to attach a number or tune the voice.
  Aria stores the profile in `chrome.storage.local` and reuses it. To
  change it, say _"my company is Northern Italian"_, _"my company
  website is yourdomain.com"_, or click the matching chip.
- **Create a receptionist** — _"create a receptionist that answers with
  a kind greeting and enables transfer to extensions"_. Aria assembles
  a default template (name, greeting, tone, transfer capability), reads
  it back for confirmation, then creates it via the AIR REST API. After
  the full multi-step create completes, Aria refreshes the main
  RingCentral tab to the new receptionist's Skills page.
- **Tune the voice/persona** — _"make my receptionist sound more
  friendly"_ opens AIR's curated voice choices. Pick Natalie, Kirsten,
  Charlotte, Naomi, Stanley, Jonah, Jackson, or Antonio and Aria updates
  the receptionist's AIR voice setting.
- **Change the greeting text** — _"change the greeting to \"Thanks for
  calling — how can I help?\""_.
- **Attach to a phone number or extension** — _"attach the receptionist
  to extension 305"_ or _"attach to (415) 555-1234"_. Aria creates the
  routing assignment, refreshes the main RingCentral tab to the
  receptionist connection view, and celebrates successful phone-number
  attachment with a short confetti flash.
- **Call-activity analytics** — _"how many calls did I receive today?"_.
  Pulls today's inbound call log and answers in plain language.
- **Receptionist performance** — _"how is my receptionist performing?"_.
  Reads calls-handled, resolution rate, transfer rate, avg handle time,
  and CSAT if the AIR analytics endpoint returns them.

A **progress checklist** at the top of the side panel tracks the core
setup steps — Create → Attach — and ticks each row green as the
matching REST write succeeds.

## Guardrails

- Every WRITE is **read back before it fires** and requires an explicit
  "yes" (button or the word "yes"). No silent updates.
- Aria never invents receptionist IDs, extension numbers, or metrics.
  If a downstream tool doesn't return the field, Aria says so.
- Voice output uses **ElevenLabs** when configured; falls back to the
  browser's speech-synthesis voices if the API key isn't set.

Documentation reference (the AIR product surface Aria drives):
**https://service.ringcentral.com/application/ringSenseAI/aiReceptionist**

---

## Install (developer load)

1. Open Chrome (or any Chromium browser at version 116+).
2. Go to `chrome://extensions`.
3. Toggle **Developer mode** on (top right).
4. Click **Load unpacked** and select this folder
   (`rc-onboarding-extension`).
5. Pin the extension to your toolbar so the action button is visible.

When packaging for distribution, zip the contents of this folder (not
the parent), and submit the zip to the Chrome Web Store.

## Use it

1. Open `https://service.ringcentral.com/` and sign in as an admin.
2. Click the floating **Ask AIR** button at the bottom-right
   of the page, or the toolbar icon, or open the side panel directly.
3. Aria greets you. When you ask her to create a receptionist, she
   reads your RingCentral company info automatically. You can still tell
   her _"my company website is yourdomain.com"_ or _"my company is Northern Italian"_
   to override the saved profile.
4. Ask for the setup in plain English, for example
   _"create an AIR named 123men that answers with a kind greeting and
   enables transfer to extensions"_. Aria reads back a summary and waits
   for confirmation before creating anything.
5. Tune and attach in chat. Examples she'll happily handle:
   - "make my receptionist sound more friendly"
   - "set receptionist voice to Naomi"
   - "attach the receptionist to (415) 555-1234"
   - "how is my receptionist performing?"

Anything that changes a setting is read back to you first ("I'm about
to set your business hours to 9 AM to 5 PM Monday through Friday —
confirm?") and only fires after you click **Confirm** or say "yes".
Successful writes automatically tick the corresponding checklist row
green. Create and attach flows also refresh the main portal tab to the
newly relevant AIR page.

## Settings

Right-click the extension icon → **Options**. You can:

- **ElevenLabs voices (recommended).** Paste your ElevenLabs API key,
  click "Load voices" to populate the dropdown with the voices on
  your account, pick one (Rachel, Adam, Bella, Antoni, Domi, Josh,
  or any custom/cloned voice you have), pick a model
  (Turbo v2.5 by default — great latency/quality tradeoff), tune
  stability/similarity/style, and click "Preview with ElevenLabs"
  to hear how it sounds. Aria uses this voice when speaking.
- **Browser fallback voice.** If ElevenLabs isn't configured or the
  call fails, Aria falls back to the OS's built-in speech-synthesis
  voice. You can still pick the OS voice and tune rate/pitch here.
- **Anthropic API key (optional).** When set, free-form requests that
  don't match a built-in command get routed to Claude for natural-
  language understanding. Without a key, the canonical commands still
  all work.
- **Clear cache.** Clears AIR working state — saved company profile,
  checklist progress, cached account/extension IDs, captured portal
  token/CSRF, and debug log — while keeping voice settings and API keys.

All API keys are stored in `chrome.storage.local` on your machine
only; they never leave your browser except in direct calls to
`api.elevenlabs.io` and `api.anthropic.com`.

In chat, **"open settings"** opens the current AI receptionist page in
the RingCentral portal. Use **"/options"** or the gear icon for this
extension's Options page.

## How it works

The modern RingCentral admin portal authenticates by **session cookies
on `service.ringcentral.com`** plus a **`csrftoken` HTTP header**. It
does not use bearer tokens against `api.ringcentral.com` — those calls
always come back as "OAuth token is invalid" / 401 because the portal
never issues a bearer token to begin with. Instead, all REST traffic
goes through the portal's own same-origin proxy:

- `https://service.ringcentral.com/api/proxy/restapi/v1.0/...` — platform REST v1
- `https://service.ringcentral.com/api/proxy/restapi/v2/...` — newer endpoints
- `https://service.ringcentral.com/mobile/api/...` — legacy portal endpoints

To make a call with the right cookies + csrftoken, Aria routes every
request **through the content script** running on the portal tab. The
fetch happens in the page context, so the browser attaches the session
cookies automatically and the content script reads the csrftoken
value out of `document.cookie` and copies it into the request header.

```
                            sidepanel/sidepanel.js
                                    │
                                    │  chrome.runtime.sendMessage
                                    ▼
                            background.js (service worker)
                                    │
                                    │  chrome.tabs.sendMessage
                                    ▼
service.ringcentral.com tab — content/content.js (ISOLATED world)
                                    │
                                    │  fetch(same-origin) — cookies attached,
                                    │  csrftoken header pulled from cookie
                                    ▼
                  https://service.ringcentral.com/api/proxy/restapi/...
```

- `content/content.js` exposes an `rc-api-call` message that performs
  the actual `fetch()` from the portal's origin with
  `credentials: 'include'`, the `csrftoken` header read from
  `document.cookie`, and `nocache` / `uuid` query params (mirroring the
  portal's own request shape). The response is returned via
  `sendResponse` back through the service worker to the side panel.

- `shared/api.js` no longer makes any direct call to
  `api.ringcentral.com`. It builds the path (`/restapi/v1.0/...`),
  normalises it to the proxy (`/api/proxy/restapi/v1.0/...`), and
  hands the whole request off via `chrome.runtime.sendMessage({
  kind: 'rc-api-call-via-portal', ... })`.

- `content/token-capture.js` is still present and still mirrors any
  bearer token it sees off the portal's XHRs into the Debug pane —
  but no API call depends on it any more. It exists purely so the
  Debug pane has something to show on the "Current token" row when
  one is captured. The Debug pane is also fed a `csrftoken` capture
  every time the content script sees the cookie.

- `shared/tools.js` is a registry of REST operations Aria can call:
  each entry describes the HTTP method, path, request body, plus a
  `narrate()` (what she says before a write) and a `summarize()`
  (what she says after).
  Company defaults come from the HAR-confirmed non-`/mobile/api` REST
  endpoint: `GET /mobile/restapi/v1.0/account/{accountId}/extension/{extensionId}`.
  Aria reads `contact.company` and `contact.businessAddress` from that
  response before creating a receptionist. If the portal still does not
  return a name, she falls back to a real admin-entered company name from
  chat rather than asking again immediately.
  Greeting edits mirror the portal flow: first list the assistant's
  skills, find the existing `GREETING` skill ID, then `PUT` the full
  skill record to
  `/apps/{AIR_APP_ID}/api/proxy/ai/iva/v1/accounts/:accountId/skills/:skillId`
  with the new `skill.businessHours.text`.
  The "tune voice/persona" flow uses the AIR assistant update API:
  `PUT /apps/{AIR_APP_ID}/api/proxy/ai/iva/v1/accounts/:accountId/assistants/:assistantId`,
  preserving the current assistant object and changing
  `systemSettings.voiceName`.

- `shared/dispatcher.js` turns a user utterance into a tool plan. The
  default mode is a deterministic pattern matcher tuned for the
  customer-facing onboarding intents; with an Anthropic key configured,
  free-form requests fall back to Claude.

- `shared/walkthrough.js` defines the two-step script (address →
  hours), the URLs to navigate to, and the per-step progress key that
  ties each step to the checklist widget.

- The side-panel's **progress widget** is driven by
  `chrome.storage.local['rcAgentProgress']`, which Aria auto-writes
  on a successful API write (`setBusinessAddress` → `address` done,
  `setBusinessHours` → `hours` done). Clicking any row jumps back to
  that step; the "mark done" chip on each navigate step lets users
  who completed the change in the portal web UI tick the row
  manually.

- Every write is gated: Aria reads the proposed change back to you
  and waits for explicit confirmation (button click or "yes") before
  issuing the API call.

- After a successful **create receptionist** flow, Aria refreshes the
  main `service.ringcentral.com` tab to
  `/application/ringSenseAI/aiReceptionist/assistants/{assistantId}/skills`.
  It waits until the composite create is finished, so the refresh does
  not interrupt the draft, skill-creation, and publish API calls.

- After a successful **attach to phone number** flow, Aria refreshes the
  main `service.ringcentral.com` tab to the receptionist connection
  view so the attached number is visible. When a Direct number save is
  detected in the web UI, Aria marks onboarding done, says "Your
  receptionist is ready to use.", and shows the confetti flash in the
  side panel.

- If you ask to **connect a phone number** before naming the number,
  Aria refreshes the main tab to the receptionist's Direct number
  configuration view so you can finish in the web UI or continue by chat.

- After a successful **company website** update, Aria refreshes the main
  tab to
  `/application/ringSenseAI/aiReceptionist/assistants/{assistantId}/company-info`.

## Debug side window

If something feels off — "session expired" errors, calls that 401 or
403, "OAuth token is invalid" — click the debug button in the
side-panel header. It opens a separate orange AIR log window beside the
portal so you can keep the chat panel focused on the setup conversation:

- **Current token.** Truncated to `first8…last8` so it's recognisable
  without exposing the secret. If the token is a JWT, its issuer,
  audience, subject, scope and expiry are decoded locally and displayed.
  The expiry shows a live countdown.
- **Token captures.** A rolling log of every token we've sniffed, the
  request URL it came from, length, and how long ago.
- **API calls.** Every call the assistant has made — method, path,
  status, latency, request body, and the **full response body**. Rows
  are expanded by default so you can see exactly what RingCentral
  returned.
- **Events.** Notable lifecycle events (token cleared, debug log
  cleared, etc.).
- **Test connection.** One click pings
  `/api/proxy/restapi/oauth/session-info` through the portal tab and
  shows what came back — quickest way to verify the session is still
  good. A successful response includes your `account_id` and the
  scopes the portal session has.
- **Clear log** wipes the buffers (the live token stays).

All debug data is held in `chrome.storage.session` (memory-only) and
goes away when the browser closes. Nothing is ever sent off-machine.

## Privacy

- The extension only requests host permission for
  `*.ringcentral.com`, `api.anthropic.com` and `api.elevenlabs.io`.
- The captured RingCentral access token is stored in
  `chrome.storage.session` (memory-only, cleared on browser close).
- The progress checklist state is stored in `chrome.storage.local`
  on your computer (it's just two booleans).
- The Anthropic and ElevenLabs API keys, if you set them, are stored
  in `chrome.storage.local` on your computer. No analytics or
  telemetry are collected.

## File layout

```
manifest.json
background.js                – service worker (token storage, side panel, relays,
                                navigate-active-tab handler)
content/
  content.js                 – isolated-world content script (launcher, message relay)
  content.css                – styling for the floating launcher + DOM highlight ring
  token-capture.js           – MAIN-world script that sniffs the API bearer token
shared/
  tools.js                   – REST operation registry + free-form-hours parser
  api.js                     – fetch wrapper around the tool registry
  dispatcher.js              – utterance → plan (pattern matcher + optional Claude)
  walkthrough.js             – two-step onboarding script + CHECKLIST export
  tts.js                     – ElevenLabs voice + speechSynthesis fallback
  debug.js                   – debug-pane data model
sidepanel/
  sidepanel.html / .css / .js – the chat + voice UI + progress checklist
  debug.html / debug-window.js – separate AIR log window with API details
options/
  options.html / .js         – settings page
icons/
  icon16.png  icon48.png  icon128.png
```

## Customising the script

To extend what Aria can do, add an entry to `shared/tools.js` (any
RingCentral REST operation works), wire a regex in
`shared/dispatcher.js` (or rely on the Claude fallback), and — if it
should appear in the checklist — add a new entry to `CHECKLIST` and
`STEPS` in `shared/walkthrough.js` plus map the tool name to its
progress key in `TOOL_PROGRESS` (see `sidepanel/sidepanel.js`).

## Known limitations

- API calls require an open, signed-in `service.ringcentral.com` tab
  — that's where the session cookies and csrftoken cookie live. If
  you close all RC portal tabs, the next call from Aria will tell
  you to sign back in. (You can keep the portal tab in the
  background; Aria will route calls to it.)
- Web Speech voice quality varies by operating system. macOS and
  Windows ship reasonable voices; if you want something better, the
  options page leaves a hookpoint for cloud TTS providers
  (ElevenLabs is built in).
- The current build covers chat-driven AIR creation, curated voice
  selection, phone-number assignment, company website updates, and
  basic call/performance reads. Deeper call-handling rules and custom
  knowledge-base ingestion are still intentionally narrow.
