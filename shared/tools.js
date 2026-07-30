/* tools.js — RingCentral AI Receptionist (AIR) REST operations.
 *
 * The endpoint surface here is derived from a live HAR capture of the
 * admin portal's AIR flow (create → skills → publish → attach). All
 * traffic goes through the portal's session-cookie proxy under an
 * app-mount ID:
 *
 *   /apps/{AIR_APP_ID}/api/proxy/ai/iva/v1/...   — AI Receptionist API
 *   /apps/{AIR_APP_ID}/api/proxy/restapi/v1.0/... — platform REST (v1)
 *   /apps/{AIR_APP_ID}/api/proxy/restapi/v2/...   — platform REST (v2)
 *   /mobile/restapi/v1.0/...                       — portal REST endpoints
 *
 * If your deployment uses a different AIR_APP_ID (they're stable per
 * bundle but not per account), edit the constant below.
 *
 * Terminology: in the UI, the object is a "receptionist." In the API
 * it's an "assistant" (with systemType=PBX_VOICE). We use the API's
 * term inside URLs but keep "receptionist" for user-facing strings.
 *
 * Lifecycle: an assistant is created in DRAFT (30-min expiration), gets
 * its skills attached (GREETING, LOCATION_AND_BH, CONTACT_DIRECTORY, QA),
 * then is PUT with lifecycleStatus=ACTIVE to publish. The dispatcher
 * orchestrates that sequence via composite tools (see below).
 */

// ── App-mount + base paths ──────────────────────────────────
export const AIR_APP_ID = '8IXrilMRAoyds1NHNAWc6u';
const AIR_PROXY  = `/apps/${AIR_APP_ID}/api/proxy/ai/iva/v1`;
const REST_V1    = `/apps/${AIR_APP_ID}/api/proxy/restapi/v1.0`;
const REST_V2    = `/apps/${AIR_APP_ID}/api/proxy/restapi/v2`;
const MOBILE_REST_V1 = '/mobile/restapi/v1.0';

// Default ElevenLabs voice used by the admin portal (Natalie). Users
// who wire their own ElevenLabs voice in Options can override this at
// call time via args.voiceName.
export const DEFAULT_VOICE_NAME = '11LABS:56AoDkrOh6qfVPDXZ7Pt:Natalie';

/* AIR receptionist voice choices shown by the RingCentral onboarding UI.
 * The AIR assistant API stores the selected voice on:
 *   assistant.systemSettings.voiceName = "{provider}:{providerVoiceId}:{label}"
 *
 * These values are from the admin portal's AIR voice picker constants and
 * matching assistant records captured in HAR traffic.
 */
export const RECEPTIONIST_VOICES = [
  { label: 'Natalie',   voiceName: DEFAULT_VOICE_NAME,                                  description: 'balanced and friendly' },
  { label: 'Kirsten',   voiceName: '11LABS:yM93hbw8Qtvdma2wCnJG:Kirsten',                description: 'calm and welcoming' },
  { label: 'Charlotte', voiceName: 'AZURE:en-US-SaraNeural:Charlotte',                   description: 'warm and polished' },
  { label: 'Naomi',     voiceName: 'AZURE:en-US-JaneNeural:Naomi',                       description: 'bright and conversational' },
  { label: 'Stanley',   voiceName: '11LABS:wWWn96OtTHu1sn8SRGEr:Stanley',                description: 'confident and steady' },
  { label: 'Jonah',     voiceName: '11LABS:rU18Fk3uSDhmg5Xh41o4:Jonah',                  description: 'casual and friendly' },
  { label: 'Jackson',   voiceName: 'AZURE:en-US-RyanMultilingualNeural:Jackson',         description: 'deep and reassuring' },
  { label: 'Antonio',   voiceName: 'AZURE:en-US-JasonNeural:Antonio',                    description: 'confident and gentle' },
];

export function findReceptionistVoice(text) {
  const t = String(text || '');
  for (const voice of RECEPTIONIST_VOICES) {
    const re = new RegExp(`\\b${voice.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(t)) return voice;
  }
  // People often say "Kristen" when they mean the AIR voice shown as Kirsten.
  if (/\bkristen\b/i.test(t)) return RECEPTIONIST_VOICES.find(v => v.label === 'Kirsten');
  // The public ElevenLabs legacy voice is "Antoni"; AIR's picker labels it Antonio.
  if (/\bantoni\b/i.test(t)) return RECEPTIONIST_VOICES.find(v => v.label === 'Antonio');
  return null;
}

export function voiceSelectionChips() {
  return RECEPTIONIST_VOICES.map((v) => ({
    label: v.label,
    utterance: `set receptionist voice to ${v.label}`,
  }));
}

export function voiceLabelFromValue(value) {
  const s = String(value || '');
  if (!s) return '';
  const known = RECEPTIONIST_VOICES.find(v => v.voiceName === s || v.voiceName.startsWith(`${s}:`));
  if (known) return known.label;
  const parts = s.split(':');
  return parts.length >= 3 ? parts.slice(2).join(':') : '';
}

// ── Tool descriptors ────────────────────────────────────────
// Each entry:
//   method       — HTTP verb
//   path         — request path (may contain :param placeholders)
//   buildBody(a) — shape the JSON body (for POST/PUT/PATCH)
//   defaultQuery — GET query defaults
//   narrate(a)   — read-back before a write fires
//   summarize(r,a) — one-line success message after a call
//   isWrite      — writes gate on explicit confirmation
//   isComposite  — true for tools that dispatch a sequence via
//                  runComposite() rather than a single fetch

export const TOOLS = {

  // ── Portal account/company context ───────────────────────

  getCompanyInfo: {
    // HAR-confirmed non-/mobile/api endpoint. The Company Info page
    // loads the current extension through mobile/restapi; the company
    // name lives at contact.company.
    method: 'GET',
    path: `${MOBILE_REST_V1}/account/:accountId/extension/:extensionId`,
    narrate: () => 'Reading your RingCentral company info…',
    summarize: (r) => {
      const cp = companyProfileFromCompanyInfo(r);
      if (!cp.name) return 'I could not find a company name in RingCentral company info.';
      return `Company info: ${cp.name}${cp.address ? ` — ${cp.address}` : ''}.`;
    },
    isWrite: false,
  },

  // ── Receptionist ("assistant") lifecycle ──────────────────

  listReceptionists: {
    // Search endpoint — it's a POST (with a filter body) that behaves
    // like a GET.
    method: 'POST',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/search`,
    buildBody: () => ({
      page: 1,
      perPage: 100,
      sortOrder: 'desc',
      sortBy: 'lastModified',
      systemTypes: ['PBX_VOICE'],
    }),
    narrate: () => 'Fetching your AI receptionists…',
    summarize: (r) => {
      const rec = (r && r.records) || [];
      if (!rec.length) return "You don't have any AI receptionists yet.";
      const list = rec.map(x => {
        const ext = x.extensionNumber ? ` (ext ${x.extensionNumber})` : '';
        const st  = x.lifecycleStatus ? ` — ${x.lifecycleStatus.toLowerCase()}` : '';
        return `• ${x.name || x.id}${ext}${st}`;
      }).join('\n');
      return `You have ${rec.length} AI receptionist${rec.length === 1 ? '' : 's'}:\n${list}`;
    },
    isWrite: false,
  },

  getReceptionist: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    narrate: () => 'Loading receptionist details…',
    summarize: (r) => r && r.name ? `Loaded "${r.name}" (${r.lifecycleStatus}).` : 'Loaded receptionist.',
    isWrite: false,
  },

  // Low-level POST used by the composite provision flow. Callers can
  // also invoke this directly if they want to skip skills/publish.
  createReceptionistDraft: {
    method: 'POST',
    path: `${AIR_PROXY}/accounts/:accountId/assistants`,
    buildBody: (a) => {
      const body = {
        name: a.name || 'Front Desk',
        systemSettings: {
          voiceName: a.voiceName || DEFAULT_VOICE_NAME,
          systemType: 'PBX_VOICE',
        },
        languages: a.languages || ['en-US'],
        lifecycleStatus: 'DRAFT',
      };
      if (a.extensionNumber)     body.extensionNumber    = String(a.extensionNumber);
      if (a.companyDescription)  body.companyDescription = a.companyDescription;
      if (a.website)             body.website            = a.website;
      return body;
    },
    narrate: (a) => `I'll create a draft receptionist called "${a.name}" for ${a.companyName || 'your company'}.`,
    summarize: (r) => r && r.id
      ? `Draft receptionist "${r.name}" created (extension ${r.extensionNumber}).`
      : 'Draft receptionist created.',
    isWrite: true,
  },

  publishReceptionist: {
    // PUT the assistant object with lifecycleStatus = ACTIVE. The AIR
    // API replaces the object on PUT, so we ship a complete body.
    method: 'PUT',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    buildBody: (a) => {
      // If the caller passed a full assistant object (from a prior GET),
      // use it as the base. Otherwise construct a minimal ACTIVE body.
      const base = a.fullAssistant || {};
      return {
        ...base,
        extensionNumber: a.extensionNumber || base.extensionNumber,
        name: a.name || base.name,
        systemSettings: {
          voiceName: a.voiceName || (base.systemSettings && base.systemSettings.voiceName) || DEFAULT_VOICE_NAME,
          systemType: 'PBX_VOICE',
        },
        companyDescription: a.companyDescription || base.companyDescription,
        languages: a.languages || base.languages || ['en-US'],
        website: a.website || base.website,
        fallbackExtension: a.fallbackExtension || base.fallbackExtension,
        lifecycleStatus: 'ACTIVE',
      };
    },
    narrate: () => "I'll publish the receptionist so it starts answering calls. Confirm?",
    summarize: () => 'Receptionist is now Active and ready to answer calls.',
    isWrite: true,
  },

  deleteReceptionist: {
    method: 'DELETE',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    narrate: (a) => `I'll delete "${a.name || a.assistantId}". This can't be undone. Confirm?`,
    summarize: () => 'Receptionist deleted.',
    isWrite: true,
  },

  checkReceptionistAssignment: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId/check-assignment`,
    narrate: () => 'Checking whether that receptionist is attached to a number…',
    summarize: (r) => r && r.isAssigned
      ? 'This receptionist is attached to a phone number or extension.'
      : 'This receptionist is not attached to any number yet.',
    isWrite: false,
  },

  listReceptionistSkills: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId/skills`,
    defaultQuery: () => ({ page: 1, perPage: 30 }),
    narrate: () => 'Loading receptionist skills…',
    summarize: (r) => {
      const rec = (r && r.records) || [];
      if (!rec.length) return 'No skills configured yet.';
      return `Skills configured: ${rec.map(s => (s.skill && s.skill.skillType) || s.skillType).filter(Boolean).join(', ')}.`;
    },
    isWrite: false,
  },

  // ── Facet reads: same endpoint, different summarizer ──────
  // These four tools all fetch /skills but each summarizes only the
  // one skill facet the user asked about. Cheap because the endpoint
  // is small; keeps the API surface simple.

  getReceptionistGreeting: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId/skills`,
    defaultQuery: () => ({ page: 1, perPage: 30 }),
    narrate: () => 'Loading the current greeting…',
    summarize: (r) => {
      const g = pickSkill(r, 'GREETING');
      if (!g) return "No greeting configured yet — say \"change the greeting\" to add one.";
      const text = g.skill && g.skill.businessHours && g.skill.businessHours.text;
      const afterText = g.skill && g.skill.afterHours && g.skill.afterHours.text;
      const parts = [];
      if (text)      parts.push(`Business-hours greeting:\n  "${text}"`);
      if (afterText) parts.push(`After-hours greeting:\n  "${afterText}"`);
      return parts.length ? parts.join('\n\n') : 'Greeting is set but empty.';
    },
    isWrite: false,
  },

  getReceptionistBusinessHours: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId/skills`,
    defaultQuery: () => ({ page: 1, perPage: 30 }),
    narrate: () => 'Loading the receptionist\'s business hours + location…',
    summarize: (r) => {
      const lb = pickSkill(r, 'LOCATION_AND_BH');
      if (!lb) return 'No location or business-hours skill configured.';
      const locs = (lb.skill && lb.skill.locations) || [];
      if (!locs.length) return 'Location skill is configured but has no locations.';
      const parts = locs.map((l) => {
        const bits = [];
        const loc = l.location || {};
        if (loc.locationName) bits.push(loc.locationName);
        if (loc.businessAddress) bits.push(`Address: ${formatAddress(loc.businessAddress)}`);
        if (l.timezone) bits.push(`Timezone: ${l.timezone}`);
        if (l.schedule) bits.push(summarizeSchedule(l.schedule));
        return bits.join('\n  · ');
      });
      return `Location + business hours:\n  · ${parts.join('\n\n  · ')}`;
    },
    isWrite: false,
  },

  getReceptionistDirectorySettings: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId/skills`,
    defaultQuery: () => ({ page: 1, perPage: 30 }),
    narrate: () => 'Checking the receptionist\'s directory + transfer settings…',
    summarize: (r) => {
      const d = pickSkill(r, 'CONTACT_DIRECTORY');
      if (!d) return 'Contact-directory skill is not configured — the receptionist can\'t transfer by name yet.';
      const sync = d.skill && d.skill.syncDialByNameDirectory;
      return sync
        ? 'Transfer-by-name is ON — the receptionist can transfer callers to any extension in your directory.'
        : 'Transfer-by-name is OFF — enable it so the receptionist can route callers by name.';
    },
    isWrite: false,
  },

  getReceptionistFAQ: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId/skills`,
    defaultQuery: () => ({ page: 1, perPage: 30 }),
    narrate: () => 'Loading the receptionist\'s FAQ knowledge…',
    summarize: (r) => {
      const q = pickSkill(r, 'QA');
      if (!q) return 'No FAQ knowledge configured — the receptionist has no product/company Q&A yet.';
      const corpus = (q.skill && q.skill.corpus) || [];
      if (!corpus.length) return 'FAQ skill exists but has no entries.';
      const preview = corpus.slice(0, 3).map((e, i) => `  ${i + 1}. Q: ${e.question}\n     A: ${clip(e.answer, 140)}`).join('\n');
      const more = corpus.length > 3 ? `\n  … and ${corpus.length - 3} more` : '';
      return `FAQ: ${corpus.length} entries.\n${preview}${more}`;
    },
    isWrite: false,
  },

  // ── Facet reads pulled from the assistant object ──────────

  getReceptionistVoice: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    narrate: () => 'Loading the receptionist\'s voice…',
    summarize: (r) => {
      if (!r || !r.systemSettings) return 'No voice configured.';
      const raw = r.systemSettings.voiceName || '';
      const label = voiceLabelFromValue(raw);
      const provider = raw.startsWith('11LABS:') ? 'ElevenLabs'
        : raw.startsWith('AZURE:') ? 'Azure'
        : '';
      if (label && provider) return `Voice: ${label} (${provider}).`;
      if (label) return `Voice: ${label}.`;
      return raw ? `Voice: ${raw}.` : 'No voice configured.';
    },
    isWrite: false,
  },

  getReceptionistCompanyDescription: {
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    narrate: () => 'Loading the receptionist\'s company description…',
    summarize: (r) => {
      if (!r || !r.companyDescription) return 'No company description on the receptionist.';
      return `Company description used by the receptionist:\n"${r.companyDescription}"`;
    },
    isWrite: false,
  },

  // ── Attached phone numbers ────────────────────────────────
  // Reuses the phone-numbers endpoint but filters to numbers whose
  // extension.id matches the receptionist's extension.id (which we
  // pass in as args.assistantExtensionId after resolution).

  findAttachedPhoneNumbers: {
    method: 'GET',
    path: `${REST_V2}/accounts/:accountId/phone-numbers`,
    defaultQuery: () => ({ perPage: 100 }),
    narrate: () => 'Checking which phone numbers route to the receptionist…',
    summarize: (r, args) => {
      const recs = (r && r.records) || [];
      if (!recs.length) return "No phone numbers on this account.";
      const extId = args && args.assistantExtensionId;
      if (!extId) return `Found ${recs.length} phone number(s) on the account.`;
      const matched = recs.filter(p => p.extension && String(p.extension.id) === String(extId));
      if (!matched.length) {
        return "No phone numbers are currently pointed at this receptionist. " +
               "Say \"attach to <number>\" to route one.";
      }
      const list = matched.map(p => `  · ${p.phoneNumber} (${p.usageType || 'DirectNumber'})`).join('\n');
      return `${matched.length} phone number${matched.length === 1 ? '' : 's'} route${matched.length === 1 ? 's' : ''} to this receptionist:\n${list}`;
    },
    isWrite: false,
  },

  // Same endpoint as listPhoneNumbers — kept as a separate tool so
  // the dispatcher can route "what numbers can I attach?" here with a
  // more attach-oriented framing in the reply.
  findAvailablePhoneNumbers: {
    method: 'GET',
    path: `${REST_V2}/accounts/:accountId/phone-numbers`,
    defaultQuery: () => ({ perPage: 100 }),
    narrate: () => 'Looking at which phone numbers you could attach to the receptionist…',
    summarize: (r) => summarizePhoneNumbers(r, 'Numbers you could attach to a receptionist'),
    mute: true,
    deriveChips: (data) => phoneNumberChips(data),
    isWrite: false,
  },


  // ── Skill creation (per-skill POSTs) ──────────────────────
  // The admin portal's create flow POSTs each skill type separately.
  // Composite `createReceptionist` orchestrates all four in sequence.

  addGreetingSkill: {
    method: 'POST',
    path: `${AIR_PROXY}/accounts/:accountId/skills`,
    buildBody: (a) => ({
      assistantId: a.assistantId,
      skill: {
        skillType: 'GREETING',
        businessHours: { text: a.greeting || defaultGreeting(a.companyName) },
      },
    }),
    narrate: (a) => `I'll set the greeting to "${a.greeting || defaultGreeting(a.companyName)}".`,
    summarize: () => 'Greeting saved.',
    isWrite: true,
  },

  addLocationSkill: {
    method: 'POST',
    path: `${AIR_PROXY}/accounts/:accountId/skills`,
    buildBody: (a) => ({
      assistantId: a.assistantId,
      skill: {
        skillType: 'LOCATION_AND_BH',
        locations: [{ siteId: a.siteId || 'main-site', disabled: false }],
      },
    }),
    narrate: () => "I'll link the receptionist to your business address and hours.",
    summarize: () => 'Location + business hours attached.',
    isWrite: true,
  },

  addDirectorySkill: {
    method: 'POST',
    path: `${AIR_PROXY}/accounts/:accountId/skills`,
    buildBody: (a) => ({
      assistantId: a.assistantId,
      skill: {
        skillType: 'CONTACT_DIRECTORY',
        syncDialByNameDirectory: a.syncDialByNameDirectory !== false,
      },
    }),
    narrate: () => "I'll turn on transfer-by-name so callers can reach anyone in your directory.",
    summarize: () => 'Contact directory enabled.',
    isWrite: true,
  },

  addQASkill: {
    method: 'POST',
    path: `${AIR_PROXY}/accounts/:accountId/skills`,
    buildBody: (a) => ({
      assistantId: a.assistantId,
      skill: {
        skillType: 'QA',
        corpus: (a.corpus || []).map(q => ({
          question: q.question,
          answer:   q.answer,
          origin:   q.origin || 'MANUAL',
          disabled: q.disabled || false,
        })),
      },
    }),
    narrate: (a) => `I'll load ${(a.corpus || []).length} FAQ entries into the receptionist's knowledge.`,
    summarize: () => 'FAQ knowledge saved.',
    isWrite: true,
  },

  // ── Composite: full create ────────────────────────────────
  // Runs createReceptionistDraft → addGreetingSkill → addLocationSkill
  // → addDirectorySkill → publishReceptionist. api.js's callTool()
  // recognises isComposite and calls runComposite() (below) instead of
  // firing a single fetch.
  createReceptionist: {
    isComposite: true,
    // Runs before the steps below — fetches a free extension number
    // and injects it as args.extensionNumber. The AIR create endpoint
    // requires this field.
    prepare: async (args, runOne) => {
      if (args.extensionNumber) return;
      const free = await runOne('getFreeExtensionNumbers', {});
      const nums = (free && free.extensionNumbers) || [];
      if (!nums.length) {
        throw new Error(
          'No free extension numbers on this account. ' +
          'Free one up (Admin → Users) before creating a receptionist.'
        );
      }
      args.extensionNumber = nums[0];
    },
    steps: ['createReceptionistDraft', 'addGreetingSkill', 'addLocationSkill', 'addDirectorySkill', 'publishReceptionist'],
    narrate: (a) =>
      `I'll set up a new AI receptionist for ${a.companyName || 'your company'}:\n` +
      `  • Name it "${a.name || 'Front Desk'}"\n` +
      `  • Give it its own extension (I'll pick a free number)\n` +
      `  • Greeting: "${a.greeting || defaultGreeting(a.companyName)}"\n` +
      `  • Voice: ${a.voiceLabel || 'Natalie (ElevenLabs)'}\n` +
      (a.website ? `  • Use ${a.website} as the company website for setup context\n` : '') +
      `  • Enable transfer-by-name to anyone in your directory\n` +
      `  • Attach it to your business address + hours\n` +
      `  • Publish it as Active.\n\nConfirm?`,
    summarize: (r) => r && r.id
      ? `All set — "${r.name || 'Receptionist'}" is Active on extension ${r.extensionNumber}.`
      : 'Receptionist created and published.',
    isWrite: true,
  },

  // ── Existing-receptionist tune-ups ────────────────────────
  // The portal edits an existing greeting by first loading the
  // assistant's GREETING skill, then PUTting the full skill record to
  // /skills/:skillId with only businessHours.text changed.

  updateReceptionistGreeting: {
    isComposite: true,
    prepare: async (args, runOne) => {
      const skills = await runOne('listReceptionistSkills', {
        assistantId: args.assistantId,
      });
      const records = (skills && skills.records) || [];
      const greeting = records.find(r => r && r.skill && r.skill.skillType === 'GREETING');
      if (greeting && greeting.id) {
        args.skillId = greeting.id;
        args.fullGreetingSkill = greeting;
      }
    },
    steps: (state) => state.skillId ? ['putGreetingSkill'] : ['addGreetingSkill'],
    narrate: (a) => `I'll change the receptionist's greeting to "${a.greeting}". Confirm?`,
    summarize: () => 'Greeting updated.',
    isWrite: true,
  },

  putGreetingSkill: {
    method: 'PUT',
    path: `${AIR_PROXY}/accounts/:accountId/skills/:skillId`,
    buildBody: (a) => {
      const base = a.fullGreetingSkill || {};
      const skill = base.skill || {};
      const businessHours = skill.businessHours || {};
      return {
        ...base,
        assistantId: a.assistantId || base.assistantId,
        skill: {
          ...skill,
          skillType: 'GREETING',
          businessHours: {
            ...businessHours,
            text: a.greeting,
            announcement: businessHours.announcement || '',
            announcementDisabled: businessHours.announcementDisabled !== false,
            announcementFirst: !!businessHours.announcementFirst,
          },
        },
      };
    },
    narrate: (a) => `I'll change the receptionist's greeting to "${a.greeting}". Confirm?`,
    summarize: () => 'Greeting updated.',
    isWrite: true,
  },

  updateReceptionistPersona: {
    // Voice + persona live in the assistant object, not in a skill.
    // We PUT the full object with a new voiceName. Callers pass either
    // a full base object OR pass a friendly voice label.
    method: 'PUT',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    buildBody: (a) => {
      const base = a.fullAssistant || {};
      return {
        ...base,
        systemSettings: {
          ...(base.systemSettings || {}),
          voiceName: a.voiceName || (base.systemSettings && base.systemSettings.voiceName) || DEFAULT_VOICE_NAME,
          systemType: 'PBX_VOICE',
        },
      };
    },
    narrate: (a) => `I'll change the receptionist's voice to ${a.voiceLabel || voiceLabelFromValue(a.voiceName) || 'the selected voice'}. Confirm?`,
    summarize: (_r, a) => `Voice updated to ${a && (a.voiceLabel || voiceLabelFromValue(a.voiceName)) || 'the selected voice'}.`,
    isWrite: true,
  },

  updateReceptionistCompanyInfo: {
    // HAR-confirmed company-info save: the portal PUTs the full
    // assistant object to /assistants/:assistantId with website and
    // companyDescription updated.
    method: 'PUT',
    path: `${AIR_PROXY}/accounts/:accountId/assistants/:assistantId`,
    buildBody: (a) => buildAssistantCompanyInfoBody(a),
    narrate: (a) => `I'll update the receptionist company website to ${a.website}. Confirm?`,
    summarize: (_r, a) => `Company website updated to ${a.website}.`,
    isWrite: true,
  },

  // ── Phone-number attach / detach ──────────────────────────

  listPhoneNumbers: {
    // v2 endpoint — the admin portal uses this. Filters to numbers
    // owned by the account.
    method: 'GET',
    path: `${REST_V2}/accounts/:accountId/phone-numbers`,
    defaultQuery: () => ({ perPage: 100 }),
    narrate: () => 'Listing the phone numbers on your account…',
    summarize: (r) => summarizePhoneNumbers(r),
    // Suppress voice — reading digit strings aloud is noise.
    mute: true,
    // Every number becomes a clickable chip that attaches it.
    deriveChips: (data) => phoneNumberChips(data),
    isWrite: false,
  },

  attachReceptionistToNumber: {
    // Point a phone number at the receptionist's extension so incoming
    // calls route to the AI. args.assistantExtensionId is the assistant
    // object's `extension.id` (returned by createReceptionistDraft).
    method: 'PATCH',
    path: `${REST_V2}/accounts/:accountId/phone-numbers/:phoneNumberId`,
    buildBody: (a) => ({
      usageType: 'DirectNumber',
      extension: { id: a.assistantExtensionId },
    }),
    narrate: (a) => `I'll route calls from ${a.phoneNumberDisplay || 'that number'} to the receptionist. Confirm?`,
    summarize: (r) => r && r.phoneNumber
      ? `Attached — ${r.phoneNumber} now rings the receptionist.`
      : 'Number attached to the receptionist.',
    isWrite: true,
  },

  attachReceptionistToBusinessHoursRule: {
    // Alternative: route the company's main business-hours answering
    // rule to the receptionist extension. Used when the account's
    // main number is governed by a rule (most orgs).
    method: 'PUT',
    path: `${REST_V1}/account/~/answering-rule/business-hours-rule`,
    buildBody: (a) => {
      const base = a.currentRule || {
        id: 'business-hours-rule',
        type: 'BusinessHours',
        enabled: true,
        schedule: { ref: 'BusinessHours' },
        callHandlingAction: 'Bypass',
      };
      return { ...base, extension: { id: a.assistantExtensionId }, callHandlingAction: 'Bypass' };
    },
    narrate: () => "I'll route your company's business-hours calls to the receptionist. Confirm?",
    summarize: () => 'Business-hours calls now route to the receptionist.',
    isWrite: true,
  },

  // ── Extension provisioning helpers ────────────────────────

  getFreeExtensionNumbers: {
    // The admin portal calls this before create so the assistant gets a
    // valid, unused extension number. Response shape: { extensionNumbers: ["1009"] }.
    method: 'GET',
    path: `${REST_V1}/account/~/extension/free-numbers`,
    defaultQuery: () => ({ extensionType: 'ApplicationExtension' }),
    narrate: () => 'Looking up a free extension number for your receptionist…',
    summarize: (r) => {
      const nums = (r && r.extensionNumbers) || [];
      return nums.length
        ? `Free extension number${nums.length === 1 ? '' : 's'} available: ${nums.join(', ')}.`
        : 'No free extension numbers available. Free one up in Admin → Users before creating a receptionist.';
    },
    isWrite: false,
  },

  // ── Extensions + directory helpers ────────────────────────

  listExtensions: {
    method: 'GET',
    path: `${REST_V1}/account/~/extension`,
    defaultQuery: () => ({ perPage: 100 }),
    narrate: () => 'Listing extensions on your account…',
    summarize: (r) => {
      const n = ((r && r.records) || []).length;
      return `Found ${n} extension${n === 1 ? '' : 's'}.`;
    },
    isWrite: false,
  },

  getAccountBusinessAddress: {
    method: 'GET',
    path: `${REST_V1}/account/~/business-address`,
    narrate: () => 'Loading your business address…',
    summarize: (r) => r && r.businessAddress
      ? `Business address on file: ${formatAddress(r.businessAddress)}.`
      : 'No business address on file.',
    isWrite: false,
  },

  getAccountBusinessHours: {
    method: 'GET',
    path: `${REST_V1}/account/~/business-hours`,
    narrate: () => 'Loading your business hours…',
    summarize: (r) => r && r.schedule
      ? summarizeSchedule(r.schedule)
      : 'No business hours on file.',
    isWrite: false,
  },

  // ── Analytics / performance ──────────────────────────────

  getAirBillingUsage: {
    // AIR-specific: minutes used vs limit. This is the closest we get
    // to "how is my receptionist performing" from the admin proxy.
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/billing-usage`,
    narrate: () => 'Pulling AIR usage for this billing cycle…',
    summarize: (r) => {
      if (!r) return 'No usage data yet.';
      const used = Number(r.airMinutesUsed || 0);
      const lim  = Number(r.airMinutesLimit || 0);
      const pct  = lim > 0 ? Math.round((used / lim) * 100) : 0;
      const start = r.billingCycleStartDate ? new Date(r.billingCycleStartDate).toLocaleDateString() : '';
      const end   = r.billingCycleEndDate   ? new Date(r.billingCycleEndDate).toLocaleDateString()   : '';
      return `Receptionist has used ${used.toFixed(1)} of ${lim.toFixed(0)} AI minutes this cycle (${pct}%)${start && end ? `, ${start} – ${end}` : ''}.`;
    },
    isWrite: false,
  },

  getCallStatsToday: {
    // Falls through to the standard call log — filtered to today, on
    // the standard restapi proxy under the app-mount.
    method: 'GET',
    path: `${REST_V1}/account/~/call-log`,
    narrate: () => 'Pulling call activity for today…',
    defaultQuery: () => {
      const start = new Date(); start.setHours(0, 0, 0, 0);
      return {
        direction: 'Inbound',
        dateFrom: start.toISOString(),
        view: 'Simple',
        perPage: 250,
      };
    },
    summarize: (r) => {
      const n = ((r && r.records) || []).length;
      const bumped = r && r.paging && r.paging.totalElements != null ? r.paging.totalElements : n;
      const total  = typeof bumped === 'number' ? bumped : n;
      return total === 0
        ? "You haven't received any calls today yet."
        : `You've received ${total} call${total === 1 ? '' : 's'} today.`;
    },
    isWrite: false,
  },

  getReceptionistMetrics: {
    // Alias: for AIR-specific metrics, the billing-usage endpoint is
    // what the portal shows. If you have a richer analytics endpoint
    // in your deployment, drop it in here.
    method: 'GET',
    path: `${AIR_PROXY}/accounts/:accountId/billing-usage`,
    narrate: () => 'Pulling receptionist performance…',
    summarize: (r) => TOOLS.getAirBillingUsage.summarize(r),
    isWrite: false,
  },

  // ── Website / auto-provisioning tasks ────────────────────

  getWebsiteScanStatus: {
    method: 'GET',
    path: `${AIR_PROXY}/receptionist/accounts/:accountId/website`,
    narrate: () => 'Checking whether a website scan is available…',
    summarize: (r) => r && r.exists
      ? 'A website FAQ scan is available.'
      : 'No website scan yet — Aria will build FAQ from scratch if you have content.',
    isWrite: false,
  },

  listAutoProvisionTasks: {
    method: 'GET',
    path: `${AIR_PROXY}/receptionist/accounts/:accountId/extensions/:extensionId/tasks`,
    defaultQuery: () => ({ page: 1, perPage: 10 }),
    narrate: () => 'Looking for any auto-provisioning tasks…',
    summarize: (r) => {
      const rec = (r && r.records) || [];
      return rec.length === 0
        ? 'No auto-provisioning tasks running.'
        : `${rec.length} auto-provisioning task${rec.length === 1 ? '' : 's'} on file.`;
    },
    isWrite: false,
  },
};

// ── Composite runner ─────────────────────────────────────
// Executed by api.js's callTool() when tool.isComposite is true.
// Each step is looked up in TOOLS and invoked; results from earlier
// steps flow into later ones (assistantId from createReceptionistDraft
// feeds into the skill POSTs; the final publish uses the last assistant
// object we've seen). Returns the final assistant object.
export async function runComposite(name, args, runOne) {
  const spec = TOOLS[name];
  if (!spec || !spec.isComposite) throw new Error(`${name} is not a composite tool.`);
  const state = { ...args };
  // Optional pre-step: mutate `state` in place (e.g. fetch a free
  // extension number for the create flow).
  if (typeof spec.prepare === 'function') {
    await spec.prepare(state, runOne);
  }
  let assistant = null;
  let lastResult = null;
  const stepNames = typeof spec.steps === 'function' ? spec.steps(state) : spec.steps;
  for (const stepName of stepNames) {
    const stepArgs = { ...state };
    if (assistant) {
      stepArgs.assistantId = assistant.id;
      stepArgs.assistantExtensionId = assistant.extension && assistant.extension.id;
      stepArgs.fullAssistant = assistant;
    }
    const result = await runOne(stepName, stepArgs);
    lastResult = result;
    // createReceptionistDraft returns the whole assistant object.
    if (stepName === 'createReceptionistDraft') assistant = result;
    // publishReceptionist returns the updated assistant.
    if (stepName === 'publishReceptionist' && result && result.id) assistant = result;
  }
  return assistant || lastResult;
}

// ── Persona shortcuts ─────────────────────────────────────
// "make my receptionist sound more friendly" maps to a small set of
// tone presets. Each entry becomes the body-patch payload sent by
// updateReceptionistPersona.
export const PERSONA_STYLES = {
  friendly:      { persona: { tone: 'friendly',     warmth: 'high',   pace: 'medium' } },
  professional:  { persona: { tone: 'professional', warmth: 'medium', pace: 'medium' } },
  concise:       { persona: { tone: 'concise',      warmth: 'medium', pace: 'brisk'  } },
  warm:          { persona: { tone: 'warm',         warmth: 'high',   pace: 'gentle' } },
  formal:        { persona: { tone: 'formal',       warmth: 'low',    pace: 'measured' } },
  playful:       { persona: { tone: 'playful',      warmth: 'high',   pace: 'medium' } },
};

// ── Capability shortcuts (informational only — for chip labels) ────
export const CAPABILITY_LABELS = {
  transferToExtension: 'transfer callers to an extension',
  transferToNumber:    'transfer callers to an outside number',
  captureVoicemail:    'take a voicemail if the caller wants one',
  answerFAQ:           'answer frequent questions from a knowledge base',
  scheduleAppointment: 'book an appointment on the calendar',
  routeByIntent:       'route callers by intent (sales, support, billing…)',
};

// ── Default receptionist template ──────────────────────────
// Assembles the args that createReceptionist (composite) expects.
// Anything the user says (and their saved company profile) gets merged in.
export function defaultReceptionistTemplate(overrides = {}, companyProfile = null) {
  const cn = (companyProfile && companyProfile.name) || null;
  const ca = (companyProfile && companyProfile.address) || null;
  const cw = normalizeWebsite((companyProfile && companyProfile.website) || '');

  const companyDescription = cn
    ? `${cn} is a business${ca ? ` located at ${ca}` : ''}${cw ? ` with company website ${cw}` : ''}. Callers may be customers, prospects, partners, or team members looking for help. Answer with warmth, offer to transfer them by name or extension, or take a message if the person they want is unavailable.`
    : `A business that answers calls with an AI receptionist${cw ? ` and uses ${cw} as its company website` : ''}. Callers may be customers, prospects, or team members. Answer with warmth, offer to transfer by name or extension, or take a message.`;

  const base = {
    name: cn || 'Front Desk',
    greeting: defaultGreeting(cn),
    voiceName: DEFAULT_VOICE_NAME,
    voiceLabel: 'Natalie (ElevenLabs)',
    languages: ['en-US'],
    companyDescription,
    companyName: cn || undefined,
    companyAddress: ca || undefined,
    website: cw || undefined,
  };
  return { ...base, ...overrides };
}

function buildAssistantCompanyInfoBody(a = {}) {
  const base = a.fullAssistant || {};
  const website = normalizeWebsite(a.website || base.website || '');
  const companyName = cleanCompanyName(a.companyName || base.companyName || base.name || '');
  const companyAddress = a.companyAddress || base.companyAddress || '';
  const systemSettings = {
    ...(base.systemSettings || {}),
    systemType: 'PBX_VOICE',
  };
  if (!systemSettings.voiceName) systemSettings.voiceName = DEFAULT_VOICE_NAME;

  const body = {
    ...base,
    id: base.id || a.assistantId,
    extensionNumber: a.extensionNumber || base.extensionNumber,
    name: a.name || base.name || companyName || 'Front Desk',
    systemSettings,
    companyDescription: companyDescriptionWithWebsite(
      a.companyDescription || base.companyDescription,
      website,
      companyName,
      companyAddress,
      normalizeWebsite(base.website || '')
    ),
    languages: a.languages || base.languages || ['en-US'],
    fallbackExtension: a.fallbackExtension || base.fallbackExtension,
    lifecycleStatus: a.lifecycleStatus || base.lifecycleStatus || 'ACTIVE',
  };
  if (website) body.website = website;
  return dropUndefined(body);
}

function companyDescriptionWithWebsite(description, website, companyName, companyAddress, previousWebsite) {
  const current = String(description || '').trim();
  if (!website) {
    return current || defaultReceptionistTemplate({}, {
      name: companyName,
      address: companyAddress,
      website: '',
    }).companyDescription;
  }
  if (current) {
    if (previousWebsite && previousWebsite !== website) {
      const re = new RegExp(escapeRegex(previousWebsite), 'ig');
      if (re.test(current)) return current.replace(re, website);
    }
    if (current.toLowerCase().includes(website.toLowerCase())) return current;
    return `${current.replace(/\s+$/g, '')} Company website: ${website}.`;
  }
  return defaultReceptionistTemplate({}, {
    name: companyName,
    address: companyAddress,
    website,
  }).companyDescription;
}

function dropUndefined(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function companyProfileFromCompanyInfo(info = {}) {
  const mailboxInfo = info.mailboxInfo || {};
  const contact = info.contact || {};
  const name = cleanCompanyName(
    info.companyName ||
    info.company ||
    mailboxInfo.companyName ||
    contact.company ||
    info.name
  );
  const address = formatCompanyInfoAddress(info);
  return {
    ...(name ? { name } : {}),
    ...(address ? { address } : {}),
  };
}

function cleanCompanyInfoValue(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function formatCompanyInfoAddress(info = {}) {
  const source = info.address || info.businessAddress || (info.contact && info.contact.businessAddress) || info;
  const street = cleanCompanyInfoValue(source.addressLine || source.addressLine1 || source.street);
  const street2 = cleanCompanyInfoValue(source.addressLine2 || source.street2 || source.unit);
  const city = cleanCompanyInfoValue(source.city);
  const state = cleanCompanyInfoValue(source.state || source.stateName);
  const zip = cleanCompanyInfoValue(source.zip || source.zipCode || source.postalCode);
  const country = cleanCompanyInfoValue(source.countryName || source.country || source.countryShortName);
  const cityState = [city, state].filter(Boolean).join(', ');
  return [[street, street2].filter(Boolean).join(' '), cityState, zip, country].filter(Boolean).join(', ');
}

export function defaultGreeting(companyName) {
  return companyName
    ? `Hello, thanks for calling ${companyName}. I'm your AI Receptionist. This call is being recorded. How can I help you?`
    : "Hello, thanks for calling. I'm your AI Receptionist. This call is being recorded. How can I help you?";
}

/* Turn a phone-numbers response into a list of clickable chips.
 * Each chip's label is the phone number itself; clicking it submits
 * "attach the receptionist to <number>" as a fresh utterance so the
 * user doesn't have to type it. */
function phoneNumberChips(data) {
  const recs = (data && data.records) || [];
  if (!recs.length) return [];
  // Show up to 8 numbers as chips so the row doesn't overflow the panel.
  return recs.slice(0, 8).map(p => {
    const num = p.phoneNumber || '';
    const ext = p.extension && (p.extension.extensionNumber || p.extension.name);
    const suffix = ext ? ` (→ ${ext})` : '';
    return {
      label: `${num}${suffix}`,
      utterance: `attach the receptionist to ${num}`,
    };
  });
}

/* Render a phone-numbers list into a readable multi-line block. Shows
 * the actual number, usage type, and current routing (extension it
 * points at, if any). Used by listPhoneNumbers, findAvailablePhoneNumbers,
 * and any future phone-number summarizer. */
function summarizePhoneNumbers(response, header) {
  const recs = (response && response.records) || [];
  if (!recs.length) return "You don't have any phone numbers on this account.";
  const rows = recs.slice(0, 25).map(p => {
    const number = p.phoneNumber || '(unknown)';
    const usage  = p.usageType   || 'DirectNumber';
    const type   = p.type ? ` · ${p.type}` : '';
    let routing;
    if (p.extension && (p.extension.extensionNumber || p.extension.id)) {
      const ext = p.extension.extensionNumber
        ? `ext ${p.extension.extensionNumber}`
        : `ext id ${p.extension.id}`;
      routing = ` → ${ext}${p.extension.name ? ` (${p.extension.name})` : ''}`;
    } else {
      routing = ' → unassigned';
    }
    const callerId = p.callerIdName ? ` · CID "${p.callerIdName}"` : '';
    return `  · ${number} · ${usage}${type}${routing}${callerId}`;
  });
  const more = recs.length > 25 ? `\n  … and ${recs.length - 25} more` : '';
  const label = header || `Phone numbers on your account`;
  return `${label} (${recs.length} total):\n${rows.join('\n')}${more}`;
}

/* Given the /skills response ({ records: [{ skill: { skillType, ... } }] }),
 * pull out the entry for a single skill type. Returns the record or null. */
function pickSkill(response, skillType) {
  const recs = (response && response.records) || [];
  return recs.find(r => (r && r.skill && r.skill.skillType) === skillType) || null;
}

function clip(s, n) {
  s = String(s || '');
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function formatAddress(a) {
  if (!a) return '';
  const parts = [a.street, [a.city, a.state].filter(Boolean).join(', '), a.zip, a.country].filter(Boolean);
  return parts.join(', ');
}

function summarizeSchedule(sched) {
  const wk = (sched && sched.weeklyRanges) || {};
  const days = Object.keys(wk);
  if (!days.length) return 'Business hours: not set.';
  // Group contiguous days with the same "from-to" range.
  const order = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'];
  const rows = order.filter(d => wk[d]).map(d => {
    const r = wk[d][0] || {};
    return { d, key: `${r.from}-${r.to}` };
  });
  if (!rows.length) return 'Business hours: not set.';
  // Simple summary
  const first = rows[0].key;
  const same = rows.every(r => r.key === first);
  if (same) return `Business hours: ${rows[0].d.slice(0,3)}–${rows[rows.length-1].d.slice(0,3)} ${first}.`;
  return `Business hours: ${rows.map(r => `${r.d.slice(0,3)} ${r.key}`).join(', ')}.`;
}

// ── Parser: extract a company name (+ optional address) ─────
export function parseCompanyPhrase(text) {
  const t = String(text || '').trim();
  if (!t) return null;

  let name = t;
  let address = null;
  const website = parseWebsitePhrase(t);
  name = stripWebsitePhrase(name);
  const addrM = t.match(/(?:,?\s+(?:at|located at|address(?:\s+is)?)\s+)(.+)$/i);
  if (addrM) {
    address = stripWebsitePhrase(addrM[1]).trim().replace(/[.]+$/, '');
    name = t.slice(0, addrM.index).trim().replace(/[,]+$/, '');
    name = stripWebsitePhrase(name);
  }

  const patterns = [
    /^(?:my\s+company\s+is|company\s+is|company\s+name\s+is|company\s+name)\s*[:=]?\s*["'“”‘’]?(.{1,80}?)["'“”‘’]?$/i,
    /^(?:we(?:'re|\s+are|\s*re)\s+called|we(?:'re|\s+are|\s*re))\s+["'“”‘’]?(.{1,80}?)["'“”‘’]?$/i,
    /^(?:it(?:'s|\s+is|\s*s)\s+called|called)\s+["'“”‘’]?(.{1,80}?)["'“”‘’]?$/i,
    /^(?:our\s+company\s+is)\s+["'“”‘’]?(.{1,80}?)["'“”‘’]?$/i,
  ];
  for (const re of patterns) {
    const m = name.match(re);
    if (m) { name = m[1]; break; }
  }

  name = cleanCompanyName(name);
  if (/^(?:my\s+company\s+is|company\s+(?:name\s+)?is|company\s+name|our\s+company\s+is)$/i.test(name)) return null;
  if (/^(?:hi|hello|hey|yes|no|ok|thanks|thank you|skip)\b/i.test(name)) return null;
  if (!/[A-Za-z]/.test(name) || name.length > 80 || name.length < 1) return null;

  return { name, address, website: website || undefined };
}

function cleanCompanyName(value) {
  let s = String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'`“”‘’]+|[\s"'`“”‘’,.!?;:]+$/g, '')
    .trim();
  s = s
    .replace(/^(?:my\s+company\s+is|company\s+(?:name\s+)?is|company\s+name|our\s+company\s+is)\s*[:=]?\s*/i, '')
    .replace(/^(?:we(?:'re|\s+are|\s*re)\s+called|we(?:'re|\s+are|\s*re)|it(?:'s|\s+is|\s*s)\s+called|called)\s+/i, '')
    .replace(/^[\s"'`“”‘’]+|[\s"'`“”‘’,.!?;:]+$/g, '')
    .trim();
  return s;
}

export function normalizeWebsite(value) {
  let s = String(value || '').trim();
  if (!s) return '';
  s = s.replace(/^[<("']+|[>)"',.]+$/g, '').trim();
  s = s.replace(/^https?:\/\//i, '');
  s = s.replace(/^www\./i, '');
  s = s.replace(/\/+$/g, '');
  if (!s || /\s/.test(s)) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,}(?:\/[^\s]*)?$/.test(s)) return '';
  return s.toLowerCase();
}

export function parseWebsitePhrase(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  const m = t.match(/\b(?:website|web\s*site|site|url|domain)\s*(?:is|=|:|at|to)?\s*(https?:\/\/[^\s,;]+|www\.[^\s,;]+|[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/[^\s,;]*)?)/i)
         || t.match(/\b(https?:\/\/[^\s,;]+|www\.[^\s,;]+|[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/[^\s,;]*)?)\b/i);
  return m ? normalizeWebsite(m[1]) : '';
}

function stripWebsitePhrase(text) {
  return String(text || '')
    .replace(/\b(?:and\s+)?(?:website|web\s*site|site|url|domain)\s*(?:is|=|:|at|to)?\s*(?:https?:\/\/[^\s,;]+|www\.[^\s,;]+|[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/[^\s,;]*)?)/ig, '')
    .replace(/\bhttps?:\/\/[^\s,;]+|\bwww\.[^\s,;]+/ig, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[,;]\s*$/g, '')
    .trim();
}

// ── Parser: turn a persona phrase into a tone key ─────────
export function parsePersonaPhrase(text) {
  const t = String(text || '').toLowerCase();
  const keys = Object.keys(PERSONA_STYLES);
  for (const k of keys) {
    if (t.includes(k)) return k;
  }
  if (/\b(warm|kind|nice|welcoming)\b/.test(t)) return 'warm';
  if (/\b(fun|casual|playful|light)\b/.test(t)) return 'playful';
  if (/\b(quick|snappy|short|concise|brief)\b/.test(t)) return 'concise';
  if (/\b(formal|corporate)\b/.test(t)) return 'formal';
  if (/\b(professional|business)\b/.test(t)) return 'professional';
  return null;
}

// ── Parser: extract an assignment target (extension or number) ──
export function parseAssignmentPhrase(text) {
  const t = String(text || '');
  const extM = t.match(/\bext(?:ension)?\.?\s*(\d{2,7})\b/i);
  if (extM) return { assignmentType: 'extension', assignmentValue: extM[1] };
  const phoneM = t.match(/(\+?\d[\d\s().\-]{7,})/);
  if (phoneM) {
    const digits = phoneM[1].replace(/[^\d+]/g, '');
    if (digits.length >= 7) return { assignmentType: 'phoneNumber', assignmentValue: digits };
  }
  return null;
}
