/* walkthrough.js — AIR setup checklist.
 *
 * A tight three-step checklist that a non-technical admin can complete
 * end-to-end:
 *
 *   1. Create a receptionist.
 *   2. Set its greeting + tone.
 *   3. Attach it to a phone number or extension.
 *
 * Each step is a chat-driven interaction. Unlike the earlier onboarding
 * walkthrough (which navigated between admin-portal pages), AIR setup is
 * conversational — the sidepanel prompts, the user answers, and Aria
 * calls the right tool.
 *
 * Step kinds:
 *   - { kind: 'say',  text, chips }
 *   - { kind: 'prompt', text, chips, progressKey }
 */

export const HELP_URL =
  'https://service.ringcentral.com/application/ringSenseAI/aiReceptionist';

// Portal URLs the walkthrough can jump to (the sidepanel's navigate helper
// still works — but AIR setup mostly stays in-chat).
export const AIR_HOME_URL =
  'https://service.ringcentral.com/application/ringSenseAI/aiReceptionist/assistants/auto-provisioning';

/* The checklist shown at the top of the side panel. Progress items
 * flip to green when the corresponding tool succeeds — see
 * TOOL_PROGRESS in sidepanel.js. */
export const CHECKLIST = [
  { key: 'created',  label: 'Create receptionist', stepId: 'company-info' },
  { key: 'attached', label: 'Attach to number',    stepId: 'attach-page'  },
];

export const STEPS = [
  {
    id: 'company-info',
    kind: 'prompt',
    text:
      "First, I'll use your RingCentral company info by default — the " +
      "company name goes into the receptionist's name and greeting. You " +
      "can override the company name, website, or address here if needed.",
    chips: [
      { label: 'Type company name',                                  utterance: 'my company is ' },
      { label: 'Add company website',                                utterance: 'my company website is ' },
      { label: 'Add company address',                                utterance: 'my company is ' },
      { label: 'Skip company info',                                  utterance: 'skip company info' },
    ],
  },
  {
    id: 'create-page',
    kind: 'prompt',
    progressKey: 'created',
    text:
      "Let's set up your AI Receptionist. I can create one that answers " +
      "with a friendly greeting and can transfer callers to any extension " +
      "in your company. Want the standard setup, or do you want to " +
      "describe your own?",
    chips: [
      { label: 'Use the standard setup', utterance: "create a receptionist that answers with a kind greeting and enables transfer to extensions" },
      { label: 'Add company website', utterance: 'my company website is ' },
      { label: 'List what I already have', utterance: 'list my receptionists' },
    ],
  },
  {
    id: 'attach-page',
    kind: 'prompt',
    progressKey: 'attached',
    text:
      "Last step: attach the receptionist to a phone number or extension " +
      "so it starts answering calls. Which one should it answer?",
    chips: [
      { label: 'List my phone numbers', utterance: 'list my phone numbers' },
      { label: 'List my extensions',    utterance: 'list my extensions' },
      { label: "Skip — I'll do this later", utterance: 'skip attach' },
    ],
  },
  {
    id: 'done',
    kind: 'say',
    text:
      "That's it — your AI Receptionist is live. You can ask me any time " +
      "how it's doing (\"how is my receptionist performing?\") or how " +
      "many calls you've received today.",
    chips: [
      { label: 'How is it performing?', utterance: 'how is my receptionist performing?' },
      { label: "Today's calls",         utterance: 'how many calls did I receive today?' },
    ],
  },
];

export function findStep(id)   { return STEPS.find((s) => s.id === id); }
export function nextStep(id)   {
  const i = STEPS.findIndex((s) => s.id === id);
  if (i < 0 || i + 1 >= STEPS.length) return null;
  return STEPS[i + 1];
}
export function firstStep()    { return STEPS[0]; }
