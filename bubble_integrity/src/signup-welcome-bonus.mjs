/** Internal only. Derive this proof from a committed account-created event, never request fields. */
export async function recordTrustedSignup(pool, { authenticatedUserId, eventId, source, accountCreatedAt }) {
  const { rows } = await pool.query(
    'SELECT bubble_integrity.record_signup_welcome_event($1, $2, $3, $4::timestamptz) AS result',
    [authenticatedUserId, eventId, source, accountCreatedAt],
  );
  return rows[0].result;
}

/** A login alone cannot grant anything: the durable event must match this authenticated user. */
export async function grantWelcomeCredits(pool, { authenticatedUserId, eventId }) {
  const { rows } = await pool.query(
    'SELECT bubble_integrity.grant_signup_welcome_bonus($1, $2) AS result',
    [authenticatedUserId, eventId],
  );
  return rows[0].result;
}

// JSON comes from the authenticated backend connector, not the signup form.
// Keep probe shape stable for initialization without touching a database.
const grantKeys = ['authenticated_user_id', 'event_id'];
const recordKeys = [...grantKeys, 'source', 'account_created_at'];
const probeValue = 'schema-preview';
const hasExactKeys = (body, expected) => Object.keys(body).length === expected.length
  && expected.every(key => Object.hasOwn(body, key));

export function parseSignupWelcomeRequest(operation, data) {
  const keys = operation === 'record' ? recordKeys : operation === 'grant' ? grantKeys : null;
  if (!keys || !data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.schema_only === true) {
    if (hasExactKeys(data, ['schema_only']) ||
        (hasExactKeys(data, ['schema_only', ...keys]) && keys.every(key => data[key] === probeValue))) {
      return { preview: true };
    }
    return null;
  }
  if (Object.hasOwn(data, 'schema_only') && data.schema_only !== false) return null;
  const expected = Object.hasOwn(data, 'schema_only') ? [...keys, 'schema_only'] : keys;
  if (!hasExactKeys(data, expected)) return null;

  const { authenticated_user_id: authenticatedUserId, event_id: eventId, source, account_created_at: accountCreatedAt } = data;
  if (typeof authenticatedUserId !== 'string' || !/^\d{13}x\d{10,24}$/.test(authenticatedUserId) ||
      typeof eventId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(eventId) || eventId === probeValue) return null;

  const args = { authenticatedUserId, eventId };
  if (operation === 'grant') return { preview: false, args };
  if (!['email', 'google', 'facebook'].includes(source) ||
      typeof accountCreatedAt !== 'string' ||
      !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(accountCreatedAt)) return null;
  const stamp = new Date(accountCreatedAt);
  const expectedIso = accountCreatedAt.includes('.') ? accountCreatedAt : accountCreatedAt.replace(/Z$/, '.000Z');
  if (!Number.isFinite(stamp.getTime()) || stamp.toISOString() !== expectedIso) return null;
  return { preview: false, args: { ...args, source, accountCreatedAt } };
}
