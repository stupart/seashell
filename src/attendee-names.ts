/**
 * The name a person on a calendar invite goes by. Google Calendar invites often carry only an
 * address, which macOS hands over as the name: "dana.whitfield@example.com". Such a name reads as
 * the address's own words, "Dana Whitfield", and nothing more is made up: no surname is guessed and
 * a role ("design", "team") is left out. An address with no person's words in it stays as it is.
 * The address itself is kept beside the name wherever it is stored.
 */

/** Words that say what an address is for, not who it is: "tmorgan.design@" is Tmorgan. */
const ROLE_WORDS = new Set([
  'admin', 'accounts', 'billing', 'calendar', 'careers', 'contact', 'design', 'designs', 'dev', 'eng', 'engineering',
  'finance', 'hello', 'help', 'hi', 'hr', 'inbox', 'info', 'jobs', 'legal', 'mail', 'marketing', 'media', 'no-reply',
  'noreply', 'notifications', 'office', 'ops', 'press', 'sales', 'security', 'support', 'team',
]);

/** Two-letter words that are given names, not initials: "jo.smith" is Jo Smith, "aj.abarca" is AJ Abarca. */
const SHORT_NAMES = new Set(['al', 'bo', 'cy', 'di', 'ed', 'jo', 'li', 'mo', 'ty', 'vi', 'wu', 'yu']);

const ADDRESS = /^(?:mailto:)?[^\s@]+@[^\s@]+$/iu;

/** Whether this reads as an email address rather than a name. */
export function isEmailAddress(text: string): boolean {
  return ADDRESS.test(text.trim());
}

/** One word of an address as a name is written: "abarca" is Abarca, "aj" is AJ, "mary-jane" is Mary-Jane. */
function nameWord(word: string): string {
  return word.split('-').filter(Boolean).map((part) => {
    if (/^\p{L}{1,2}$/u.test(part) && !SHORT_NAMES.has(part.toLocaleLowerCase('en-US'))) return part.toLocaleUpperCase('en-US');
    // An address written in one case says nothing about capitals; one in mixed case, "DeShawn", already does.
    const flat = part === part.toLocaleLowerCase('en-US') || part === part.toLocaleUpperCase('en-US');
    const rest = flat ? part.slice(1).toLocaleLowerCase('en-US') : part.slice(1);
    return part.charAt(0).toLocaleUpperCase('en-US') + rest;
  }).join('-');
}

/** The person's words in an address, as a name, or nothing when it has none: "team@" names no one. */
function nameFromAddress(address: string): string | undefined {
  const local = address.trim().replace(/^mailto:/iu, '').split('@')[0]!.replace(/\+.*$/u, '');
  const words = local.split(/[._]+/u)
    .map((word) => word.replace(/[^\p{L}-]+/gu, '').replace(/^-+|-+$/gu, ''))
    .filter((word) => word && !ROLE_WORDS.has(word.toLocaleLowerCase('en-US')));
  return words.length ? words.map(nameWord).join(' ') : undefined;
}

/**
 * The name to show and store for someone on an invite: their name when the invite has a real one,
 * otherwise their address's words as a name, otherwise whatever the invite said.
 */
export function attendeeDisplayName(person: { name?: string | undefined; email?: string | undefined }): string {
  const name = person.name?.trim() ?? '';
  const email = person.email?.trim() ?? '';
  if (name && !isEmailAddress(name)) return name;
  const address = email && isEmailAddress(email) ? email : name;
  return (address && nameFromAddress(address)) || name || email;
}
