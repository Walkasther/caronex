import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverProjection, developmentProjectionUrl } from '../src/projection-delivery.mjs';

const item = {
  projection_key: 'ledger:mp:order:fixture',
  delivery_ticket: 'fixture-ticket',
};
const id = '1796300388013x229073908213219330';
const result = (projection_key = item.projection_key) =>
  Response.json({ response: { projection_key, bubble_thing_id: id } });

test('sends only a ticket and confirms the matching persisted projection', async () => {
  let proofChecked = false;
  const outcome = await deliverProjection(item, {
    fetcher: async (url, options) => {
      assert.equal(url, developmentProjectionUrl);
      assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), { ticket: item.delivery_ticket });
      return result();
    },
    redeemProof: async () => { proofChecked = true; return true; },
    finish: (ok, value) => {
      assert.equal(proofChecked, true);
      assert.equal(ok, true);
      assert.equal(value, id);
      return { status: 'acked' };
    },
  });
  assert.deepEqual(outcome, { status: 'acked' });
});

test('never acknowledges an unmatched response or an unredeemed ticket', async () => {
  for (const [response, proof] of [[result('another-key'), true], [result(), false]]) {
    const outcome = await deliverProjection(item, {
      fetcher: async () => response,
      redeemProof: async () => proof,
      finish: (ok, message) => {
        assert.equal(ok, false);
        assert.equal(message, 'Bubble não confirmou a projeção');
        return { status: 'pending' };
      },
    });
    assert.equal(outcome.status, 'pending');
  }
});

test('a lost response leaves the lease in place for a later lookup', async () => {
  const outcome = await deliverProjection(item, {
    fetcher: async () => { throw Error('simulated timeout after write'); },
    redeemProof: async () => assert.fail('no response to verify'),
    finish: () => assert.fail('lease must be preserved'),
  });
  assert.equal(outcome.status, 'await_lease');
});
