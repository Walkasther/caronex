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
