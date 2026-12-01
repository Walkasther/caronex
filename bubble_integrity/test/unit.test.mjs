import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import app, { internals } from '../src/index.mjs';

test('assinatura preserva maiúsculas do ID e rejeita valores ausentes ou alterados', () => {
  process.env.MP_WEBHOOK_SECRET = 'test-secret-with-at-least-16-chars';
  const id = 'ORD123AbC';
  const hash = createHmac('sha256', process.env.MP_WEBHOOK_SECRET)
    .update(`id:${id};request-id:req-1;ts:1780000000;`).digest('hex');
  assert.equal(internals.verifySignature(`ts=1780000000,v1=${hash}`, 'req-1', id), true);
  assert.equal(internals.verifySignature(`ts=1780000000,v1=${hash}`, 'req-1', id.toLowerCase()), false);
  assert.equal(internals.verifySignature(`ts=1780000000,v1=${hash}`, 'req-2', id), false);
  assert.equal(internals.verifySignature(null, 'req-1', id), false);
  assert.equal(internals.verifySignature(`ts=1780000000,v1=${hash},v1=${hash}`, 'req-1', id), false);
});

test('somente order acreditada com valor e moeda corretos concede créditos', () => {
  const row = { mp_order_id: 'ORD1', external_reference: 'rec-1', amount_brl: '12.00' };
  const order = {
    id: 'ORD1', external_reference: 'rec-1', currency_id: 'BRL', total_amount: '12.00',
    total_paid_amount: '12.00', status: 'processed', status_detail: 'accredited',
    transactions: { payments: [{ status: 'processed', status_detail: 'accredited', paid_amount: '12.00' }] },
  };
  assert.equal(internals.orderMatches(order, row), true);
  assert.equal(internals.isAccredited(order, row.amount_brl), true);
  assert.equal(internals.orderMatches({ ...order, currency_id: 'USD' }, row), false);
  assert.equal(internals.orderMatches({ ...order, external_reference: 'outra-recarga' }, row), false);
  assert.equal(internals.isAccredited({ ...order, status: 'rejected' }, row.amount_brl), false);
  assert.equal(internals.isAccredited({ ...order, total_paid_amount: '0.00' }, row.amount_brl), false);
  assert.equal(internals.isAccredited({ ...order, status_detail: 'partially_refunded' }, row.amount_brl), false);
});

test('rotas financeiras falham fechadas sem configuração de migração', async () => {
  const old = process.env.INTEGRITY_WRITES_ENABLED;
  delete process.env.INTEGRITY_WRITES_ENABLED;
  try {
    const response = await app.fetch(new Request('https://example.test/internal/wallets/seed', {
      method: 'POST', body: JSON.stringify({ user_id: 'u1', balance: 100 }),
    }));
    assert.equal(response.status, 401);
    const webhook = await app.fetch(new Request('https://example.test/webhooks/mercadopago/orders?data.id=ORD1', {
      method: 'POST', body: '{}',
    }));
    assert.equal(webhook.status, 503);
  } finally {
    if (old === undefined) delete process.env.INTEGRITY_WRITES_ENABLED;
    else process.env.INTEGRITY_WRITES_ENABLED = old;
  }
});
