/* save-review.js — read back what the admin just saved.
 *
 * When the content script sees a Save click on the RingCentral admin
 * portal it ships a snapshot of every visible form field to the side
 * panel. This module turns that snapshot into a short, human-friendly
 * confirmation sentence that Aria reads back — "Saved your business
 * hours as Monday through Friday, 9 AM to 5 PM." — so the user knows
 * we caught the change. The side panel then advances the walkthrough
 * to the next step.
 *
 * Output:
 *   { message: string, pageKey: 'address'|'hours'|'users'|null }
 *
 * pageKey lets the side panel map the save to a walkthrough step.
 */

/* Match a field by its label / name / id (case-insensitive substring,
 * all needles must appear). */
function findField(fields, ...needles) {
  if (!Array.isArray(fields)) return null;
  const ns = needles.map((s) => String(s).toLowerCase());
  for (const f of fields) {
    const hay = (
      (f.label || '') + ' ' + (f.name || '') + ' ' + (f.id || '')
    ).toLowerCase();
    if (ns.every((n) => hay.includes(n))) return f;
  }
  return null;
}

/* Try a list of candidate needle-sets in order, return first match. */
function findAny(fields, candidates) {
  for (const cand of candidates) {
    const arr = Array.isArray(cand) ? cand : [cand];
    const m = findField(fields, ...arr);
    if (m) return m;
  }
  return null;
}

function strVal(f) {
  if (!f) return '';
  return (f.value == null ? '' : String(f.value)).trim();
}

/* ── Per-page readback ──────────────────────────────────── */

function readbackAddress(fields) {
  const street1 = strVal(findAny(fields, [['street'], ['address', '1'], ['address', 'line']]));
  const street2 = strVal(findAny(fields, [['address', '2'], ['street', '2'], ['suite'], ['apt']]));
  const city    = strVal(findAny(fields, ['city']));
  const state   = strVal(findAny(fields, ['state']));
  const zip     = strVal(findAny(fields, [['zip', 'code'], ['postal']]));
  const country = strVal(findAny(fields, ['country']));

  const lineOne = [street1, street2].filter(Boolean).join(' ');
  const cityState = [city, state].filter(Boolean).join(', ');
  const parts = [lineOne, cityState, zip, country]
    .map((s) => s.trim())
    .filter(Boolean);

  if (!parts.length) return "Saved your company address.";
  return `Saved your company address as ${parts.join(', ')}.`;
}

function readbackHours(fields) {
  const alwaysOn = findAny(fields, [['24/7'], ['24', '7'], ['always']]);
  if (alwaysOn && alwaysOn.value === true) {
    return "Saved your business hours as 24/7.";
  }

  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const labels = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const dayRanges = [];
  for (let i = 0; i < days.length; i++) {
    const opener =
      findField(fields, days[i], 'from') ||
      findField(fields, days[i], 'open') ||
      findField(fields, days[i], 'start');
    const closer =
      findField(fields, days[i], 'to') ||
      findField(fields, days[i], 'close') ||
      findField(fields, days[i], 'end');
    const fromVal = strVal(opener);
    const toVal   = strVal(closer);
    if (fromVal && toVal) {
      dayRanges.push({ index: i, label: labels[i], from: fromVal, to: toVal });
    }
  }
  if (!dayRanges.length) return "Saved your business hours.";

  /* Compress contiguous days with identical hours into "Monday through
   * Friday, 9 AM to 5 PM". Days are only "contiguous" if their calendar
   * indices differ by exactly 1 AND the hours match — so a gap (e.g.
   * Tue set, Wed/Thu skipped, Fri set) doesn't accidentally merge into
   * "Tuesday through Friday". */
  const groups = [];
  let start = dayRanges[0];
  let end = dayRanges[0];
  for (let i = 1; i < dayRanges.length; i++) {
    const r = dayRanges[i];
    if (r.index === end.index + 1 && r.from === end.from && r.to === end.to) {
      end = r;
    } else {
      groups.push({ from: start.from, to: end.to, span: start === end ? start.label : `${start.label} through ${end.label}` });
      start = r;
      end = r;
    }
  }
  groups.push({ from: start.from, to: end.to, span: start === end ? start.label : `${start.label} through ${end.label}` });

  const phrase = groups.map((g) => `${g.span}, ${g.from} to ${g.to}`).join('; ');
  return `Saved your business hours: ${phrase}.`;
}

function readbackUserAdd(fields) {
  const first = strVal(findAny(fields, [['first', 'name']]));
  const last  = strVal(findAny(fields, [['last', 'name']]));
  const email = strVal(findAny(fields, [['email'], ['e-mail']]));
  const ext   = strVal(findAny(fields, [['extension', 'number'], ['ext']]));
  const userType = strVal(findAny(fields, [['user', 'type']]));

  const name = [first, last].filter(Boolean).join(' ').trim();
  if (!name && !email && !ext) {
    return "Saved your user changes.";
  }
  const bits = [];
  if (name)  bits.push(name);
  if (email) bits.push(`<${email}>`);
  if (ext)   bits.push(`extension ${ext}`);
  const who = bits.join(' ');
  if (userType) {
    return `Added ${who} as a ${userType}.`;
  }
  return `Added ${who}.`;
}

/* Choose the readback based on URL path. */
export function readbackForSave(payload) {
  const path = String((payload && payload.path) || '').toLowerCase();
  const fields = (payload && payload.fields) || [];

  if (/companyinfo\/companyaddress/.test(path)) {
    return { message: readbackAddress(fields), pageKey: 'address' };
  }
  if (/companyhours|generalsettings\/sections\/companyhours/.test(path)) {
    return { message: readbackHours(fields), pageKey: 'hours' };
  }
  if (/users\/users/.test(path)) {
    return { message: readbackUserAdd(fields), pageKey: 'users' };
  }
  return { message: 'Saved your changes.', pageKey: null };
}
