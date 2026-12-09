import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../src/index.mjs';

const dev = 'https://br-floral-shadow-bd22pz8o-caronexintegrity.compute.c-8.us-east-2.aws.neon.tech';
const request = (url, data, auth = true) => new Request(url, {
  method: 'POST', body: JSON.stringify(data),
  headers: auth ? { 'x-integration-key': process.env.BUBBLE_INTEGRATION_KEY } : {},
});
const realId = '1790000000000x111111111111111111';
const record = {
  authenticated_user_id: realId, event_id: 'signup-record',
  source: 'email', account_created_at: '2026-12-09T12:00:00.000Z',
};

test('read-only fixture previews and disabled mutations remain server-only', async () => {
  const keys = ['BUBBLE_INTEGRATION_KEY', 'MP_LIVE_MODE', 'INTEGRITY_WRITES_ENABLED', 'SIGNUP_WELCOME_BONUS_ENABLED'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    BUBBLE_INTEGRATION_KEY: 'qa-signup-integration-fixture',
    MP_LIVE_MODE: 'false', INTEGRITY_WRITES_ENABLED: 'true', SIGNUP_WELCOME_BONUS_ENABLED: 'false',
  });
  try {
    const path = dev + '/internal/signup-welcome/';
    const sentinel = 'schema-preview';
    const recordPreview = {
      schema_only: true, authenticated_user_id: sentinel, event_id: sentinel,
      source: sentinel, account_created_at: sentinel,
    };
    assert.equal((await handler.fetch(request(path + 'record', recordPreview, false))).status, 401);
    assert.equal((await handler.fetch(request('https://example.test/internal/signup-welcome/record', recordPreview))).status, 503);
    const preview = await handler.fetch(request(path + 'record', recordPreview));
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), { status: 'preview', repeated: false });
    const grantPreview = await handler.fetch(request(path + 'grant', {
      schema_only: true, authenticated_user_id: sentinel, event_id: sentinel,
    }));
    assert.equal(grantPreview.status, 200);
    assert.deepEqual(await grantPreview.json(), {
      status: 'preview', repeated: false, credits: 0, balance_before: 0, balance_after: 0,
      operation_key: sentinel,
    });
    assert.equal((await handler.fetch(request(path + 'grant', { schema_only: true }))).status, 200);
    assert.equal((await handler.fetch(request(path + 'record', { ...record, schema_only: true }))).status, 400);
    assert.equal((await handler.fetch(request(path + 'grant', { ...recordPreview }))).status, 400);
    assert.equal((await handler.fetch(request(path + 'record', { ...record, credits: 400 }))).status, 400);
    assert.equal((await handler.fetch(request(path + 'record', { ...record, account_created_at: '2026-02-30T12:00:00Z' }))).status, 400);
    assert.equal((await handler.fetch(request(path + 'record', record))).status, 503);
    process.env.INTEGRITY_WRITES_ENABLED = 'false';
    assert.equal((await handler.fetch(request(path + 'record', recordPreview))).status, 200);
    assert.equal((await handler.fetch(request(path + 'record', record))).status, 503);
    process.env.INTEGRITY_WRITES_ENABLED = 'true';
    const entry = { user_id: realId, operation_key: 'signup:welcome:' + realId, delta: 40, kind: 'bonus' };
    assert.equal((await handler.fetch(request(dev + '/internal/wallets/entry', entry))).status, 400);
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
