import { randomInt } from 'node:crypto';

// Short code people share to find each other (debt sharing): XXXX-XXXX from
// an alphabet without look-alikes (no 0/O, 1/I), so it survives being read
// aloud or copied by hand. 32^8 ≈ 10^12 codes.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

export function generateUserCode() {
  let raw = '';
  for (let i = 0; i < 8; i += 1) raw += ALPHABET[randomInt(ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * The canonical 'XXXX-XXXX' form of what someone typed (any case, with or
 * without the dash or spaces), or null when it can't be a code.
 */
export function normalizeUserCode(input) {
  if (typeof input !== 'string') return null;
  const raw = input.toUpperCase().replace(/[\s-]/g, '');
  if (raw.length !== 8) return null;
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return CODE_RE.test(code) ? code : null;
}

/** A code no other user has; collisions are astronomically rare but checked. */
export async function uniqueUserCode(User, options = {}) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = generateUserCode();
    if (!(await User.count({ where: { userCode: code }, ...options }))) return code;
  }
  throw new Error('Could not generate a unique user code');
}

/**
 * How another user sees someone: first name and the initial of the last
 * ("María G."), so a code lookup confirms the person without exposing more.
 */
export function shortName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}
