import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CREDIT_CENTS, LEGACY_CREDIT_CENTS, MAX_ORDER_CREDITS, quoteCreditPurchase,
  scaleLegacyDriverCost, signupBonusEntry,
} from '../src/economy-v2.mjs';

test('all four fixed packages retain their stated BRL prices', () => {
  for (const [id, credits, cents, brl] of [
    ['brl-1', 4, 100, '1.00'], ['brl-5', 20, 500, '5.00'],
    ['brl-10', 40, 1000, '10.00'], ['brl-25', 100, 2500, '25.00'],
  ]) assert.deepEqual(quoteCreditPurchase(id), {
    priceVersion: 2, packId: id, credits, amountCents: cents, amountBrl: brl,
  });
});

test('custom purchases cover 101 to the current order maximum using exact cents', () => {
  for (const [credits, amountBrl] of [[101, '25.25'], [102, '25.50'], [103, '25.75'], [500, '125.00']]) {
    const quote = quoteCreditPurchase('custom', credits);
    assert.equal(quote.amountCents, credits * 25);
    assert.equal(quote.amountBrl, amountBrl);
    assert.ok(Object.isFrozen(quote));
  }
  for (const bad of [undefined, null, -1, 100, 101.1, '101', NaN, Infinity, MAX_ORDER_CREDITS + 1]) {
    assert.throws(() => quoteCreditPurchase('custom', bad), RangeError);
  }
});

test('a fixed package does not accept a caller-provided quantity', () => {
  assert.throws(() => quoteCreditPurchase('brl-1', 101), RangeError);
  for (const id of ['unknown', 'constructor', undefined, {}]) {
    assert.throws(() => quoteCreditPurchase(id), RangeError);
  }
});

test('driver scaling preserves the BRL equivalence, even at the ledger bound', () => {
  for (const oldCredits of [0, 1, 2, 4, 6, 12, 24, 125]) {
    assert.equal(scaleLegacyDriverCost(oldCredits) * CREDIT_CENTS, oldCredits * LEGACY_CREDIT_CENTS);
  }
  for (const oldCredits of [-1, 1.5, '2', 126, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => scaleLegacyDriverCost(oldCredits), RangeError);
  }
});

test('welcome grant remains 40 with one canonical key per account', () => {
  const account = '1790000000000x111111111111111111';
  const entry = signupBonusEntry(account);
  assert.deepEqual(entry, {
    user_id: account, operation_key: `signup:welcome:${account}`, delta: 40, kind: 'bonus',
  });
  assert.deepEqual(signupBonusEntry(account), entry);
  assert.notEqual(signupBonusEntry('1790000000000x222222222222222222').operation_key, entry.operation_key);
  for (const id of [null, '', 'id:suffix', 'x'.repeat(121)]) assert.throws(() => signupBonusEntry(id), TypeError);
});
