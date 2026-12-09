import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../src/index.mjs';
import { checkoutQuoteResponse, parseCheckoutV2Request } from '../src/economy-v2-checkout.mjs';

const host = 'https://br-floral-shadow-bd22pz8o-caronexintegrity.compute.c-8.us-east-2.aws.neon.tech';
const quoteUrl = host + '/internal/orders/quote-v2';
const registerUrl = host + '/internal/orders/register-v2';
const quoteInput = { price_version: 2, pack_id: 'custom', custom_credits: 101 };
const order = {
  ...quoteInput, recarga_id: 'fixture-recarga', order_id: 'ORDTSTFIXTURE123456',
  reference: 'fixture-reference', user_id: 'fixture-user', credits: 101, amount_brl: '25.25',
};

test('v2 quote and order contract distinguishes fixed and custom input', () => {
  const cases = [
    ['brl-1', undefined, 4, 100, '1.00'], ['brl-5', undefined, 20, 500, '5.00'],
    ['brl-10', undefined, 40, 1000, '10.00'], ['brl-25', undefined, 100, 2500, '25.00'],
    ['custom', 101, 101, 2525, '25.25'], ['custom', 500, 500, 12500, '125.00'],
  ];
  for (const [pack_id, quantity, credits, amount_cents, amount_brl] of cases) {
    const input = { price_version: 2, pack_id, ...(quantity === undefined ? {} : { custom_credits: quantity }) };
    const result = parseCheckoutV2Request('quote', input);
    assert.deepEqual(checkoutQuoteResponse(result.quote),
      { price_version: 2, pack_id, credits, amount_cents, amount_brl });
  }
  for (const custom_credits of [0, 100, 501, 101.5, '101']) {
    assert.equal(parseCheckoutV2Request('quote', { ...quoteInput, custom_credits }).error, 'invalid');
  }
  assert.equal(parseCheckoutV2Request('quote', { ...quoteInput, pack_id: 'brl-1' }).error, 'invalid');
  assert.equal(parseCheckoutV2Request('quote', { ...quoteInput, amount_brl: '25.25' }).error, 'invalid');
  assert.equal(parseCheckoutV2Request('register', { ...order, amount_brl: '25.00' }).error, 'mismatch');
  assert.equal(parseCheckoutV2Request('register', { ...order, credits: 102 }).error, 'mismatch');
  assert.equal(parseCheckoutV2Request('register', { ...order, price_version: 1 }).error, 'invalid');
  assert.equal(parseCheckoutV2Request('register', { ...order, order_id: 'ORDFIXTURE123456' }).error, 'invalid');
  assert.equal(parseCheckoutV2Request('register', order).order.amount_brl, '25.25');
});

test('private v2 checkout previews do not call the provider and mismatched orders fail before its lookup', async t => {
  const env = { BUBBLE_INTEGRATION_KEY: 'qa-order-v2-integration-fixture',
    MP_ACCESS_TOKEN: 'qa-order-v2-provider-fixture', MP_LIVE_MODE: 'false',
    INTEGRITY_WRITES_ENABLED: 'false', ECONOMY_V2_ORDER_ENABLED: 'false' };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const provider = t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: order.order_id, external_reference: order.reference, country_code: 'BRA',
    total_amount: '25.00', processing_mode: 'automatic',
  }));
  const post = (url, body, auth = true) => handler.fetch(new Request(url, {
    method: 'POST', body: JSON.stringify(body),
    headers: auth ? { 'x-integration-key': env.BUBBLE_INTEGRATION_KEY } : {},
  }));
  const quotePreview = { schema_only: true, price_version: 0, pack_id: 'schema-preview', custom_credits: 0 };
  assert.equal((await post(quoteUrl, quotePreview, false)).status, 401);
  assert.equal((await post('https://example.test/internal/orders/quote-v2', quotePreview)).status, 503);
  const preview = await post(quoteUrl, quotePreview);
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).status, 'preview');
  const init = await post(registerUrl, {
    ...quotePreview, recarga_id: 'schema-preview', order_id: 'schema-preview', reference: 'schema-preview',
    user_id: 'schema-preview', credits: 0, amount_brl: 'schema-preview',
  });
  assert.equal(init.status, 200);
  assert.equal((await init.json()).state, 'preview');
  assert.equal((await post(quoteUrl, { ...quoteInput, schema_only: true })).status, 400);
  assert.equal((await post(registerUrl, { ...order, schema_only: true })).status, 400);
  assert.equal((await post(quoteUrl, quoteInput)).status, 503);
  process.env.INTEGRITY_WRITES_ENABLED = 'true';
  assert.equal((await post(quoteUrl, quoteInput)).status, 503);
  process.env.ECONOMY_V2_ORDER_ENABLED = 'true';
  const priced = await post(quoteUrl, quoteInput);
  assert.equal(priced.status, 200);
  assert.deepEqual(await priced.json(), { status: 'quoted', price_version: 2,
    pack_id: 'custom', credits: 101, amount_cents: 2525, amount_brl: '25.25' });
  assert.equal((await post(registerUrl, { ...order, amount_brl: '25.24' })).status, 409);
  assert.equal((await post(registerUrl, { ...order, credits: 500 })).status, 409);
  assert.equal(provider.mock.callCount(), 0);
  assert.equal((await post(registerUrl, order)).status, 409, 'provider total must match canonical snapshot');
  assert.equal(provider.mock.callCount(), 1);
});
