/* dispatcher.js — turn a user utterance into a tool plan for AIR.
 *
 * The utterance surface is intentionally narrow. Non-technical admins
 * type things like:
 *
 *   • "create a receptionist that answers with a kind greeting and
 *     enables transfer to extensions"
 *   • "make my receptionist sound more friendly"
 *   • "attach the receptionist to extension 305"
 *   • "how many calls did I receive today?"
 *   • "how is my receptionist performing?"
 *
 * We pattern-match those five families here and hand them to the
 * side panel as a plan. Each plan can optionally include a `chips`
 * array — human-readable buttons that the side panel renders as
 * one-click follow-ups.
 *
 * Plan shape:
 *   { kind: 'chat' | 'walkthrough' | 'read' | 'write',
 *     tool?: string, args?: object,
 *     narrate?: string, reply?: string, intent?: string,
 *     chips?: [{ label, utterance }] }
 *
 * With an Anthropic API key configured in Options, free-form phrases
 * fall through to Claude for interpretation.
 */

import { TOOLS, defaultReceptionistTemplate,
         defaultGreeting,
         parsePersonaPhrase, parseAssignmentPhrase,
         parseCompanyPhrase, parseWebsitePhrase,
         findReceptionistVoice, voiceSelectionChips } from './tools.js';

// ─────────────────────────────────────────────────────────────
// public entrypoint
// ─────────────────────────────────────────────────────────────

export async function planUtterance(utterance, opts = {}) {
  const u = String(utterance || '').trim();
  if (!u) {
    return { kind: 'chat', reply: "I didn't catch that — could you say it again?" };
  }

  const patternPlan = matchPattern(u, opts);
  if (patternPlan) return patternPlan;

  // Fallback: hand off to Claude if a key is configured.
  if (opts.claudeKey) {
    try { return await planWithClaude(u, opts.claudeKey); }
    catch (e) {
      return { kind: 'chat', reply: catchall(e.message) };
    }
  }
  return { kind: 'chat', reply: catchall() };
}

function catchall(err) {
  return (
    (err ? `I hit an error routing that (${err}). ` : "I'm not sure what to do with that. ") +
    "I can help with:\n" +
    "• create an AI receptionist\n" +
    "• change how it sounds (friendly, professional, concise…)\n" +
    "• attach it to a phone number or extension\n" +
    "• check today's call activity or receptionist performance\n" +
    "Try one of the suggestions below."
  );
}

const HELPFUL_CHIPS = [
  { label: 'Create a receptionist',      utterance: "create a receptionist that answers with a kind greeting and enables transfer to extensions" },
  { label: 'List of receptionists',      utterance: 'list my receptionists' },
  { label: 'AIR minutes used',           utterance: "how many AIR minutes have I used?" },
  { label: 'Walk me through setup',      utterance: 'walk me through setup' },
];

const WEBSITE_UPDATED_CHIPS = [
  { label: 'Attach a number',            utterance: 'attach the receptionist to a phone number' },
  { label: 'Make it more friendly',      utterance: 'make my receptionist sound more friendly' },
  { label: 'Choose receptionist voice',  utterance: 'choose receptionist voice' },
];

// ─────────────────────────────────────────────────────────────
// Pattern matcher
// ─────────────────────────────────────────────────────────────

function matchPattern(u, opts = {}) {
  const t = u.toLowerCase();

  // 0) "Skip company info" — proceed with generic template. Comes from
  //    a chip on the company-info ask.
  if (/^(?:skip(?:\s+company(?:\s+info)?)?|no\s+company|no\s+name)\b/i.test(t)) {
    return {
      kind: 'save_company',
      companyProfile: { name: '', address: '', website: '' },
      mergeCompanyProfile: false,
      reply:
        "No problem — I'll leave the company name off the greeting for now. " +
        "You can tell me any time by saying \"my company is\" followed by the company name.",
      resumePendingCreate: true,
      chips: HELPFUL_CHIPS,
    };
  }

  // 1) Company-info phrase — "my company is Northern Italian",
  //    "we're Northern Italian at 500 Howard St", "company name is …".
  //    Save it and,
  //    if there's a pending create, resume it.
  if (/^(?:my\s+company\s+is|company\s+(?:name\s+)?is|we(?:'re|\s+are|\s*re)\s+(?:called\s+)?|it(?:'s|\s+is|\s*s)\s+called|our\s+company\s+is|company\s+name\s+)/i.test(u)) {
    const cp = parseCompanyPhrase(u);
    if (cp && cp.name) {
      return {
        kind: 'save_company',
        companyProfile: cp,
        mergeCompanyProfile: true,
        reply:
          `Got it — I'll use "${cp.name}"` +
          (cp.address ? ` (${cp.address})` : '') +
          (cp.website ? ` and ${cp.website}` : '') +
          ' in the receptionist greeting.',
        resumePendingCreate: true,
        chips: [
          { label: 'Create the receptionist now', utterance: 'create a receptionist that answers with a kind greeting and enables transfer to extensions' },
          { label: 'Add company website',        utterance: 'my company website is ' },
          { label: 'Update company',             utterance: 'my company is ' },
          { label: 'List my receptionists',       utterance: 'list my receptionists' },
        ],
      };
    }
  }

  // 2) Greeting / help
  if (/^(hi|hello|hey|help|what can you do|start)\b/.test(t)) {
    return {
      kind: 'chat',
      reply:
        "Hi, I'm Aria — I help you set up and manage your AI Receptionist (AIR). " +
        "You don't need to know the technical bits; just tell me in plain English what you want. " +
        "Here are the common things people ask me:",
      chips: HELPFUL_CHIPS,
    };
  }

  if (/\b(?:walk|guide|take)\b.*\b(?:through|thru|setup|set\s?up)\b/.test(t)
      || /\b(?:setup|set\s?up)\b.*\b(?:walkthrough|walk-through|guide)\b/.test(t)) {
    return {
      kind: 'walkthrough',
      intent: 'start',
    };
  }

  // 2.5) Query the receptionist's current state
  //
  // These have to come BEFORE the create/persona matchers, otherwise
  // "what's the current voice" would fall through to the persona-change
  // path (which contains the word "voice"). Every query is a READ.

  // Full describe — "tell me everything", "show config", "how is it set up"
  if (/\b(?:tell me|show|describe|what)\b.*\b(?:everything|all|full|complete|config|configuration|setup|set\s?up|settings)\b.*\b(receptionist|air|it)\b/.test(t)
      || /\b(?:describe|inspect|audit)\b.*\b(receptionist|air)\b/.test(t)
      || /\breceptionist\b.*\b(?:config|configuration|settings|details|status|state)\b/.test(t)) {
    return {
      kind: 'describe',
      intent: 'describe.receptionist',
      chips: [
        { label: 'Change greeting',           utterance: 'change the greeting' },
        { label: 'Attach a phone number',     utterance: 'attach a phone number' },
        { label: 'How many minutes used?',    utterance: "what's my AIR usage?" },
      ],
    };
  }

  // Query: current greeting
  if (/\b(?:what|show|read)\b.*\b(?:current|the)?\s*greeting\b/.test(t)
      || /\breceptionist(?:'|)s?\s+greeting\b/.test(t)
      || /\bhow\s+does\s+(?:my\s+)?receptionist\s+answer\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistGreeting',
      args: { needsReceptionistId: true },
      intent: 'query.greeting',
      chips: [
        { label: 'Change the greeting',      utterance: 'change the greeting to something warmer' },
        { label: 'Make it more friendly',    utterance: 'make my receptionist sound more friendly' },
      ],
    };
  }

  // Query: current business hours / location
  if (/\b(?:what|show|read)\b.*\b(?:business hours|hours|schedule|when.*open|opening hours|location)\b/.test(t)
      || /\bwhen\s+is\s+(?:my\s+)?(?:business|company)\s+open\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistBusinessHours',
      args: { needsReceptionistId: true },
      intent: 'query.hours',
      chips: [
        { label: 'Current greeting', utterance: "what's the current greeting?" },
        { label: 'Attached phone numbers', utterance: 'which phone numbers are attached to the receptionist?' },
      ],
    };
  }

  // Query: current voice / persona
  if (/\b(?:what|which|show)\b.*\b(?:voice|persona)\b/.test(t)
      || /\bwhich\s+voice\s+(?:is|does)\s+(?:my\s+)?receptionist\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistVoice',
      args: { needsReceptionistId: true },
      intent: 'query.voice',
      chips: [
        { label: 'Change to friendly',    utterance: 'make my receptionist sound more friendly' },
        { label: 'Change to professional', utterance: 'make my receptionist sound more professional' },
      ],
    };
  }

  // Query: company description used by the receptionist
  if (/\b(?:what|show|read)\b.*\b(?:company\s+description|what.*know(?:s)? about (?:the|my|our) company|receptionist knowledge)\b/.test(t)
      || /\bwhat does (?:my )?receptionist know\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistCompanyDescription',
      args: { needsReceptionistId: true },
      intent: 'query.companyDescription',
      chips: [
        { label: 'Show the greeting',  utterance: "what's the current greeting?" },
        { label: 'Show the FAQ',       utterance: 'what FAQs does my receptionist have?' },
      ],
    };
  }

  // Query: FAQ / QA corpus
  if (/\b(?:what|show|list|read)\b.*\b(?:faq|faqs|questions|q\s*&\s*a|knowledge|corpus)\b/.test(t)
      || /\bwhat\s+questions\s+can\s+(?:my\s+)?receptionist\s+answer\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistFAQ',
      args: { needsReceptionistId: true },
      intent: 'query.faq',
      chips: [
        { label: 'Change the greeting', utterance: 'change the greeting' },
        { label: 'Show company description', utterance: 'what does my receptionist know about the company?' },
      ],
    };
  }

  // Query: transfer / directory settings
  if (/\b(?:transfer|dial\s?by\s?name|directory|route\s+by\s+name)\b/.test(t)
      && /\b(?:can|does|is|setup|configured|on|off|check|show)\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistDirectorySettings',
      args: { needsReceptionistId: true },
      intent: 'query.directory',
      chips: [
        { label: 'List my extensions', utterance: 'list my extensions' },
      ],
    };
  }

  // Query: which phone numbers are attached
  if (/\b(?:which|what)\b.*\b(?:phone\s+numbers?|numbers?)\b.*\b(?:attach|assigned|route|point|connect|linked|hooked)\b/.test(t)
      || /\breceptionist\b.*\b(?:attached|assigned|routed|pointed|hooked)\b.*\b(?:phone|number|to)\b/.test(t)
      || /\b(?:is|are)\b.*\breceptionist\b.*\b(?:attached|assigned|routed|hooked)\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'findAttachedPhoneNumbers',
      args: { needsReceptionistId: true },
      intent: 'query.attachedNumbers',
      chips: [
        { label: 'Attach a number',       utterance: 'attach the receptionist to a phone number' },
        { label: 'List available numbers', utterance: 'what phone numbers can I attach?' },
      ],
    };
  }

  // Query: available numbers to attach
  if (/\b(?:which|what|available|free)\b.*\b(?:numbers?|phone)\b.*\b(?:attach|assign|available|can|could|route)\b/.test(t)
      || /\bnumbers?\s+I\s+can\s+attach\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'findAvailablePhoneNumbers',
      args: {},
      intent: 'query.availableNumbers',
      chips: [
        { label: 'Attach to a number', utterance: 'attach the receptionist to a phone number' },
      ],
    };
  }

  // Query: AIR minutes usage
  if (/\b(?:minutes?|usage|air\s+usage|billing|used)\b/.test(t)
      && /\b(?:used|left|remaining|how many|how much|status)\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getAirBillingUsage',
      args: {},
      intent: 'query.usage',
      chips: [
        { label: "Today's calls",             utterance: "how many calls did I receive today?" },
        { label: 'How is it performing?',     utterance: 'how is my receptionist performing?' },
      ],
    };
  }

  // Query: free extension numbers
  if (/\b(?:free|available|unused|open)\b.*\bextension(?:s)?\b/.test(t)
      || /\bwhich\s+extension(?:s)?\s+(?:can|could|are)\s+(?:I|available|free)\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getFreeExtensionNumbers',
      args: {},
      intent: 'query.freeExtensions',
      chips: [
        { label: 'Create a receptionist', utterance: 'create a receptionist' },
      ],
    };
  }

  // Query: is the receptionist attached to anything at all?
  if (/\b(?:is|has)\b.*\breceptionist\b.*\b(?:attached|assigned|hooked\s+up|live|active|on)\b/.test(t)
      || /\bcheck\b.*\b(?:if|whether)\b.*\breceptionist\b.*\battached\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'checkReceptionistAssignment',
      args: { needsReceptionistId: true },
      intent: 'query.assignment',
      chips: [
        { label: 'Which numbers?',           utterance: 'which phone numbers are attached to the receptionist?' },
        { label: 'List available numbers',    utterance: 'what phone numbers can I attach?' },
      ],
    };
  }

  // 3) Change receptionist voice. "Make it friendlier" now asks the admin
  //    to pick one of the AIR voices rather than pretending there is a
  //    separate tone patch endpoint.
  if (/\b(?:set|change|choose|select|use|switch|make)\b.*\bvoice\b/.test(t)
      || /\bvoice\b.*\b(?:to|as)\b/.test(t)) {
    return planVoice(u);
  }

  // 3.5) Change persona / tone
  if (/\b(friendly|friendlier|nicer|kinder|warmer|more warm|professional|concise|shorter|snappier|formal|playful|casual)\b/.test(t)
      && /\b(receptionist|air|it|sound|voice|tone)\b/.test(t)) {
    return planPersona(u);
  }
  if (/\bmake\b.*\bsound\b/.test(t)) return planPersona(u);
  if (/\btone\b/.test(t) && /\b(change|update|set)\b/.test(t)) return planPersona(u);

  // 4) Create a receptionist
  //    Trigger phrases:
  //      "create a receptionist that…"
  //      "make an AI receptionist…"
  //      "set up a receptionist…"
  //      "new receptionist…"
  if (/\b(create|make|set\s?up|new|add|start)\b.*\b(receptionist|air|ai\s+receptionist)\b/.test(t)
      || /\breceptionist\b.*\b(create|make|set\s?up)\b/.test(t)) {
    return planCreateReceptionist(u, opts);
  }

  // 4.5) Company website — save it into the local profile and, when an
  //      AIR already exists, offer a confirmed company-info update too.
  if (/\b(?:website|web\s*site|site|url|domain)\b/i.test(u) || /\bhttps?:\/\//i.test(u) || /\bwww\./i.test(u)) {
    const website = parseWebsitePhrase(u);
    if (website) {
      return {
        kind: 'save_company',
        companyProfile: { website },
        mergeCompanyProfile: true,
        reply: `Got it — I'll use ${website} as the company website.`,
        resumePendingCreate: true,
        updateExistingReceptionist: true,
        updateTool: 'updateReceptionistCompanyInfo',
        updateArgs: { needsReceptionistId: true, website },
        updateNarrate: TOOLS.updateReceptionistCompanyInfo.narrate({ website }),
        updateChips: WEBSITE_UPDATED_CHIPS,
        chips: [
          { label: 'Create the receptionist now', utterance: 'create a receptionist that answers with a kind greeting and uses my website' },
          { label: 'Update company',              utterance: 'my company is ' },
          { label: 'List my receptionists',        utterance: 'list my receptionists' },
        ],
      };
    }
    return {
      kind: 'chat',
      reply: 'What company website should I use? Send your company domain or full website URL.',
      chips: [
        { label: 'Type website', utterance: 'my company website is ' },
      ],
    };
  }

  // 5) Attach to a phone number or extension
  if (/\b(attach|assign|bind|connect|link|route|point)\b.*\b(receptionist|air)\b/.test(t)
      || /\bhook\s+(?:it|the receptionist|the air)\s+up\b/.test(t)
      || /\bpoint\b.*(?:number|extension|ext)\b/.test(t)
      || /\b(?:attach|assign|bind|connect|link|route|point)\b.*\b(?:phone\s+numbers?|numbers?|extension|ext)\b/.test(t)
      || /\b(?:phone\s+numbers?|numbers?|extension|ext)\b.*\b(?:attach|assign|bind|connect|link|route|point)\b/.test(t)) {
    return planAttach(u);
  }

  // 5) Analytics — "how many calls today"
  if (/\b(how many|how much|number of|total)\b.*\bcalls?\b/.test(t)
      || /\bcalls?\b.*\btoday\b/.test(t)
      || /\btoday'?s?\s+calls?\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'getCallStatsToday',
      args: {},
      intent: 'analytics.today',
      chips: [
        { label: 'How is my receptionist performing?', utterance: 'how is my receptionist performing?' },
        { label: 'List my receptionists',              utterance: 'list my receptionists' },
      ],
    };
  }

  // 6) Performance — "how is my receptionist performing"
  if (/\b(how|what)\b.*\b(perform|doing|working|effective|success)/.test(t)
      || /\breceptionist\b.*\b(stats|metrics|analytics|score|report)/.test(t)) {
    return {
      kind: 'read',
      tool: 'getReceptionistMetrics',
      args: { needsReceptionistId: true },
      intent: 'analytics.performance',
      chips: [
        { label: "Today's calls",             utterance: "how many calls did I receive today?" },
        { label: 'Make it more friendly',     utterance: 'make my receptionist sound more friendly' },
      ],
    };
  }

  // 7) Listing helpers
  if (/\b(list|show|which)\b.*\b(receptionists|air agents)\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'listReceptionists',
      args: {},
      chips: [
        { label: 'Create a receptionist', utterance: "create a receptionist that answers with a kind greeting" },
      ],
    };
  }
  if (/\b(list|show|which)\b.*\b(phone numbers|numbers)\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'listPhoneNumbers',
      args: {},
      chips: [
        { label: 'Attach to a number', utterance: 'attach the receptionist to a phone number' },
      ],
    };
  }
  if (/\b(list|show|which)\b.*\bextensions?\b/.test(t)) {
    return {
      kind: 'read',
      tool: 'listExtensions',
      args: {},
    };
  }

  // 8) Greeting update
  if (/\b(change|update|edit|reword|rewrite)\b.*\bgreeting\b/.test(t) ||
      /\bgreeting\b.*\b(should say|to say)\b/.test(t)) {
    return planGreeting(u);
  }

  // 9) Delete a receptionist
  if (/\b(delete|remove|get rid of|kill)\b.*\breceptionist\b/.test(t)) {
    return {
      kind: 'write',
      tool: 'deleteReceptionist',
      args: { needsReceptionistId: true },
      narrate: "I'll delete the selected receptionist. This can't be undone. Confirm?",
    };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────
// Planners for each intent
// ─────────────────────────────────────────────────────────────

function planCreateReceptionist(u, opts = {}) {
  const t = u.toLowerCase();
  const cp = opts.companyProfile || null;
  const requestedName = extractReceptionistName(u);
  const requestedWebsite = parseWebsitePhrase(u);

  // ── Gate: the side panel tries RingCentral company info first. If
  //    that lookup cannot provide a company name, ask the admin for one.
  //    The sidepanel stores the utterance in `pendingCreate` so it can
  //    re-fire this planner once the profile is saved.
  const alreadyProvidedName = /\bfor\s+(?:my\s+)?company\s+/i.test(u)
    || /\bcompany\s+(?:name\s+)?is\s+/i.test(u);
  if ((!cp || !cp.name) && !alreadyProvidedName) {
    return {
      kind: 'chat',
      intent: 'ask.companyProfile',
      awaitCompanyProfile: true,
      pendingCreateUtterance: u,
      reply:
        "I couldn't find a company name automatically. What's the name of your company? " +
        "I'll use it as the receptionist name and put it in the greeting so callers hear it right away. " +
        "You can also tell me the website or address if you'd like it on file.",
      chips: [
        { label: 'Type company name',                                  utterance: 'my company is ' },
        { label: 'Add company website',                                utterance: 'my company website is ' },
        { label: 'Add company address',                                utterance: 'my company is ' },
        { label: 'Skip company info',                                  utterance: 'skip company info' },
      ],
    };
  }

  const createProfile = requestedWebsite
    ? { ...(cp || {}), website: requestedWebsite }
    : cp;
  const template = defaultReceptionistTemplate({}, createProfile);

  // Explicit user-provided AIR names always win over the RingCentral
  // company name. This preserves commands like "create AIR named 123men".
  if (requestedName) template.name = requestedName;
  if (requestedWebsite) template.website = requestedWebsite;

  // We intentionally do NOT extract a custom greeting or tone here.
  // Create uses the standard portal greeting; users tune it AFTER via
  // "change the greeting to …" or "make it more friendly".

  return {
    kind: 'write',
    tool: 'createReceptionist',           // composite: draft → skills → publish
    args: template,
    narrate: TOOLS.createReceptionist.narrate(template),
    intent: 'create.receptionist',
    chips: [
      { label: 'Add company website',        utterance: 'my company website is ' },
      { label: 'Change the greeting',           utterance: 'change the greeting to something warmer' },
      { label: 'Make it more friendly',         utterance: 'make my receptionist sound more friendly' },
      { label: 'Attach to a phone number',      utterance: 'attach the receptionist to a phone number' },
    ],
  };
}

function extractReceptionistName(text) {
  const u = String(text || '').trim();
  const quoted = u.match(/\b(?:called|named|name(?:\s+it)?)\s*[:=]?\s+["']([^"']{1,80})["']/i);
  if (quoted && quoted[1]) return cleanReceptionistName(quoted[1]);

  const phrase = u.match(/\b(?:called|named|name(?:\s+it)?)\s*[:=]?\s+([A-Za-z0-9][A-Za-z0-9 _.-]{0,79}?)(?:\s+(?:that|which|with|and|to|for|using|as)\b|[,.!?;:]|$)/i);
  if (phrase && phrase[1]) return cleanReceptionistName(phrase[1]);

  return '';
}

function cleanReceptionistName(name) {
  return String(name || '')
    .replace(/\s+/g, ' ')
    .replace(/^[ "'`]+|[ "'`,.!?;:]+$/g, '')
    .trim()
    .slice(0, 80);
}

function planPersona(u) {
  const selected = findReceptionistVoice(u);
  if (selected) return planVoice(u);

  const tone = parsePersonaPhrase(u) || 'friendly';
  const suggestions = voiceSelectionChips();
  return {
    kind: 'chat',
    intent: 'choose.voice',
    reply:
      `Let's make the receptionist sound ${tone}. Pick the voice you want and I'll update the AIR voice setting.`,
    chips: suggestions,
  };
}

function planVoice(u) {
  const selected = findReceptionistVoice(u);
  if (!selected) {
    return {
      kind: 'chat',
      intent: 'choose.voice',
      reply:
        'Which receptionist voice should I use? Pick one below.',
      chips: voiceSelectionChips(),
    };
  }
  return {
    kind: 'write',
    tool: 'updateReceptionistPersona',
    args: {
      needsReceptionistId: true,
      voiceName: selected.voiceName,
      voiceLabel: selected.label,
    },
    narrate: TOOLS.updateReceptionistPersona.narrate({
      voiceName: selected.voiceName,
      voiceLabel: selected.label,
    }),
    intent: 'update.voice',
    chips: [
      ...voiceSelectionChips().filter(c => c.label !== selected.label).slice(0, 4),
      { label: 'How is it performing?', utterance: 'how is my receptionist performing?' },
    ],
  };
}

function planAttach(u) {
  const parsed = parseAssignmentPhrase(u);
  if (!parsed) {
    return {
      kind: 'chat',
      openConnectPage: true,
      reply:
        "I'll open the receptionist Direct number configuration page so you can attach a number in the web UI. " +
        "You can also tell me which phone number should route to the receptionist. " +
        "Say the number itself (\"attach to (415) 555-1234\"). " +
        "Note: incoming calls to the AI Receptionist route through phone " +
        "numbers on your account.",
      chips: [],
    };
  }
  // We have a phone number string but not its API ID yet — hand it to
  // the sidepanel, which will call listPhoneNumbers to look up the ID
  // before firing the PATCH. See `attachPhoneNumberFlow` handling.
  return {
    kind: 'write',
    tool: 'attachReceptionistToNumber',
    args: {
      needsReceptionistId: true,
      needsPhoneNumberLookup: true,
      phoneNumberInput: parsed.assignmentValue,
      phoneNumberDisplay: parsed.assignmentValue,
    },
    narrate: `I'll route calls from ${parsed.assignmentValue} to your AI receptionist. Confirm?`,
    intent: 'attach.receptionist',
    chips: [
      { label: "Today's calls",         utterance: "how many calls did I receive today?" },
      { label: 'How is it performing?', utterance: 'how is my receptionist performing?' },
    ],
  };
}

function planGreeting(u) {
  const m = u.match(/"([^"]{2,240})"/) ||
            u.match(/(?:to say|says|to)\s+["']?([^"']{5,240})["']?$/i);
  if (!m) {
    return {
      kind: 'chat',
      reply: "What should the new greeting say? Give me the exact wording " +
             "you want callers to hear, or say something like 'change the " +
             "greeting to \"Thanks for calling, how can I help?\"'.",
      chips: [
        { label: 'A warmer greeting', utterance: 'change the greeting to "Hi there, thanks for calling. How can I help you today?"' },
      ],
    };
  }
  const greeting = m[1].trim();
  return {
    kind: 'write',
    tool: 'updateReceptionistGreeting',
    args: { needsReceptionistId: true, greeting },
    narrate: TOOLS.updateReceptionistGreeting.narrate({ greeting }),
    intent: 'update.greeting',
    chips: [
      { label: 'Make it more friendly', utterance: 'make my receptionist sound more friendly' },
      { label: 'Attach to a number',    utterance: 'attach the receptionist to a phone number' },
    ],
  };
}

// ─────────────────────────────────────────────────────────────
// Claude fallback — same shape as the pattern matcher.
// ─────────────────────────────────────────────────────────────

async function planWithClaude(utterance, apiKey) {
  const system =
    "You are the routing brain for Aria, a customer-facing RingCentral AI Receptionist " +
    "setup assistant. Turn the user's plain-English request into one of the following " +
    "plans and reply ONLY with a single JSON object matching that plan.\n\n" +
    "Available tools (all under Aria's control):\n" +
    Object.keys(TOOLS).map((k) => `  - ${k}`).join('\n') + "\n\n" +
    "Return JSON shaped as { kind, tool?, args?, narrate?, reply?, chips? } where:\n" +
    "  kind ∈ 'chat' | 'read' | 'write'\n" +
    "  args is an object of tool arguments; if the tool needs a receptionist ID\n" +
    "       and one isn't stated, set args.needsReceptionistId = true.\n" +
    "  chips is an array of { label, utterance } suggesting next actions.\n" +
    "Do not invent tools. If the request doesn't map cleanly to a tool, return\n" +
    "  { kind: 'chat', reply: '...', chips: [...] }.";
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 512,
      system,
      messages: [{ role: 'user', content: utterance }],
    }),
  });
  if (!resp.ok) throw new Error(`Claude HTTP ${resp.status}`);
  const body = await resp.json();
  const text = (body.content || []).map((c) => c.text || '').join('').trim();
  const jsonStart = text.indexOf('{');
  const jsonEnd = text.lastIndexOf('}');
  if (jsonStart < 0 || jsonEnd < 0) throw new Error('Claude reply had no JSON');
  const plan = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
  if (!plan.kind) throw new Error('Claude plan had no kind');
  return plan;
}

// ─────────────────────────────────────────────────────────────
// Helper: return the default help chips (used by the sidepanel
// after every reply that doesn't include its own).
// ─────────────────────────────────────────────────────────────

export function defaultChips() {
  return HELPFUL_CHIPS.slice();
}
