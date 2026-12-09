import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { recordTrustedSignup, grantWelcomeCredits } from '../src/signup-welcome-bonus.mjs';

test('welcome service binds account proof, never a caller amount', async () => {
  const calls = [];
  const pool = { async query(statement, values) {
    calls.push({ statement, values });
    return { rows: [{ result: { status: 'fixture' } }] };
  } };
  const proof = { authenticatedUserId: 'fixture-user', eventId: 'fixture-signup',
    source: 'email', accountCreatedAt: '2026-12-09T12:00:00Z', credits: 500 };
  assert.equal((await recordTrustedSignup(pool, proof)).status, 'fixture');
  assert.equal((await grantWelcomeCredits(pool, proof)).status, 'fixture');
  assert.deepEqual(calls.map(x => x.values), [
    ['fixture-user', 'fixture-signup', 'email', '2026-12-09T12:00:00Z'],
    ['fixture-user', 'fixture-signup'],
  ]);
});

const dbUrl = process.env.DATABASE_URL;
const url = dbUrl ? new URL(dbUrl) : null;
const disposable = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  && url.pathname === '/caronex_test';

test('disposable PostgreSQL: welcome grant is prospective, atomic and idempotent', {
  skip: !disposable && 'requires the disposable local caronex_test database',
}, async () => {
  const control = new pg.Client({ connectionString: dbUrl });
  const tag = randomUUID();
  // A separate empty database prevents this test's legitimate bonus projection
  // from changing the queue read by another test file in the same CI job.
  const database = 'caronex_welcome_' + tag.replaceAll('-', '');
  const isolatedUrl = new URL(dbUrl);
  isolatedUrl.pathname = '/' + database;
  let pool;
  let created = false;
  const proof = { authenticatedUserId: 'welcome-' + tag, eventId: 'signup-' + tag, source: 'email' };
  const other = { authenticatedUserId: 'other-' + tag, eventId: proof.eventId };
  const legacy = 'legacy-' + tag;
  try {
    await control.connect();
    await control.query('CREATE DATABASE ' + database);
    created = true;
    pool = new pg.Pool({ connectionString: isolatedUrl.toString(), max: 8 });
    for (const script of ['schema.sql', 'migrations/003_financial_reconciliation.sql',
      'migrations/010_signup_welcome_bonus.sql']) {
      await pool.query(await readFile(new URL('../' + script, import.meta.url), 'utf8'));
    }
    assert.equal((await recordTrustedSignup(pool, {
      ...proof, accountCreatedAt: '2020-01-01T00:00:00Z',
    })).status, 'disabled');
    await pool.query('UPDATE bubble_integrity.signup_welcome_policy SET eligible_since=clock_timestamp(), enabled=true WHERE singleton');
    await pool.query('SELECT pg_sleep(0.025)');
    const { rows: [clock] } = await pool.query('SELECT clock_timestamp() AS now');
    proof.accountCreatedAt = clock.now;
    assert.equal((await grantWelcomeCredits(pool, proof)).status, 'not_eligible');
    assert.equal((await recordTrustedSignup(pool, {
      authenticatedUserId: legacy, eventId: 'legacy-' + tag, source: 'email',
      accountCreatedAt: '2020-01-01T00:00:00Z',
    })).status, 'not_eligible');

    const recordings = await Promise.all(Array.from({ length: 8 }, () => recordTrustedSignup(pool, proof)));
    assert.equal(recordings.filter(x => x.status === 'recorded' && !x.repeated).length, 1);
    assert.equal(recordings.filter(x => x.status === 'recorded' && x.repeated).length, 7);
    assert.equal((await grantWelcomeCredits(pool, other)).status, 'not_eligible');
    await assert.rejects(recordTrustedSignup(pool, { ...proof, eventId: 'conflict-' + tag }),
      { code: '23505' });
    const grants = await Promise.all(Array.from({ length: 12 }, () => grantWelcomeCredits(pool, proof)));
    assert.equal(grants.filter(x => x.status === 'granted' && !x.repeated).length, 1);
    assert.equal(grants.filter(x => x.status === 'granted' && x.repeated).length, 11);
    assert.ok(grants.every(x => x.credits === 40 && x.balance_before === 0 && x.balance_after === 40));

    const { rows: [saved] } = await pool.query(`
      SELECT w.balance, e.granted_at IS NOT NULL AS granted,
        (SELECT count(*)::int FROM bubble_integrity.ledger
          WHERE bubble_user_id=w.bubble_user_id AND kind='bonus' AND delta=40) AS ledger,
        (SELECT count(*)::int FROM bubble_integrity.projection_outbox
          WHERE source_id=e.ledger_operation_key) AS projections
      FROM bubble_integrity.wallets w JOIN bubble_integrity.signup_welcome_events e USING(bubble_user_id)
      WHERE w.bubble_user_id=$1`, [proof.authenticatedUserId]);
    assert.deepEqual(saved, { balance: 40, granted: true, ledger: 1, projections: 1 });
    await pool.query(`
      WITH changed AS (
        UPDATE bubble_integrity.wallets SET balance=balance-1
        WHERE bubble_user_id=$1 RETURNING bubble_user_id, balance
      )
      INSERT INTO bubble_integrity.ledger (operation_key,bubble_user_id,delta,balance_after,kind)
      SELECT $2,bubble_user_id,-1,balance,'admin' FROM changed`, [proof.authenticatedUserId, 'qa-admin-' + tag]);
    const replay = await grantWelcomeCredits(pool, proof);
    assert.equal(replay.balance_after, 40, 'retry returns historical grant result');
    const { rows: [wallet] } = await pool.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1',
      [proof.authenticatedUserId]);
    assert.equal(wallet.balance, 39, 'retry does not rewrite the current balance');
  } finally {
    try {
      if (pool) await pool.end();
      if (created) await control.query('DROP DATABASE ' + database);
    } finally {
      await control.end();
    }
  }
});
