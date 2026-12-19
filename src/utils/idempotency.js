import { UniqueConstraintError } from 'sequelize';

// Idempotent creates. On a slow connection a POST can fail on the client after
// the server saved it; the client then resends the same key, and the route
// returns what the first attempt saved instead of saving it twice.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The optional client-generated UUID of a create: `{ value }` (lower-case, or
 * null when not sent) or `{ error: true }` when it is not a UUID.
 */
export function parseRequestKey(value) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string' || !UUID_RE.test(value)) return { error: true };
  return { value: value.toLowerCase() };
}

/** True when a create lost the race against another attempt with its key. */
export const isDuplicateKey = (err, key) =>
  Boolean(key) && err instanceof UniqueConstraintError;
