import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import handler from '../src/index.mjs';

const integrationKey = 'fixture-private-connector-key';
const tap = (path, payload, key = integrationKey) => handler.fetch(new Request('https://br-floral-shadow-bd22pz8o-caronexintegrity.compute.c-8.us-east-2.aws.neon.tech' + path, {
  method: 'POST', headers: {'x-integration-key': key}, body: JSON.stringify(payload),
}));
const claimPath = '/internal/projections/canary/claim';
const ackPath = '/internal/projections/canary/ack';
const redeemPath = '/internal/projections/redeem';

test('private canary leases and redeems exactly the fixed paid record, and only then ACKs', async t => {
  const patch = { BUBBLE_INTEGRATION_KEY: integrationKey, INTEGRITY_WRITES_ENABLED:'true',
    MP_LIVE_MODE:'false', BUBBLE_PROJECTION_DELIVERY_ENABLED:'false' };
  const restore = Object.fromEntries(Object.keys(patch).map(k => [k,process.env[k]]));
  Object.assign(process.env,patch);
  t.after(() => { for (const [k,v] of Object.entries(restore)) if (v===undefined) delete process.env[k]; else process.env[k]=v; });
  let stored, callCount=0;
  t.mock.method(pg.Pool.prototype,'query',async (sql,args) => {
    callCount++;
    if (sql.includes('WITH candidate AS')) {
      assert.match(sql,/FOR UPDATE OF p SKIP LOCKED/);
      const [order, key, recharge, token, hash] = args;
      assert.match(order,/^ORDTST[A-Z0-9]*297VWWE2$/);
      assert.equal(key,'ledger:mp:order:'+order);
      assert.equal(recharge,'1796761286897x218816251849605120');
      if (stored) return {rows:[]};
      stored={status:'leased',claim_token:token,lease_until:new Date(Date.now()+10000),
        projection_key:key,hash,delivery_redeemed_at:null};
      return {rows:[{projection_key:key,claim_token:token}]};
    }
    assert.match(sql,/delivery_redeemed_at IS NULL AND \(\$2::boolean OR projection_key=\$3\)/);
    assert.equal(args[1],false);
    assert.equal(args[2],stored.projection_key);
    if (args[0]!==stored.hash || stored.delivery_redeemed_at) return {rows:[]};
    stored.delivery_redeemed_at=new Date();
    const operation_key=stored.projection_key.slice('ledger:'.length);
    return {rows:[{projection_key:stored.projection_key,entity_kind:'ledger',
      payload:{operation_key,kind:'mercado_pago',delta:10,balance_after:100}}]};
  });
  t.mock.method(pg.Pool.prototype,'connect',async () => ({release(){},async query(sql,args) {
    if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)) return {rows:[]};
    if (sql.includes('FOR UPDATE')) return {rows:[stored]};
    assert.match(sql,/SET status='acked'/);
    stored.status='acked'; stored.bubble_thing_id=args[1];
    return {rows:[]};
  }}));
  assert.equal((await tap(claimPath,{},'')).status,401);
  const dry=await tap(claimPath,{schema_only:true});
  assert.deepEqual(await dry.json(),{valid:false,projection_key:'',claim_token:'',ticket:''});
  assert.equal((await tap(claimPath,{})).status,400);
  assert.equal(callCount,0);
  const intent={recarga_id:'1796761286897x218816251849605120'};
  const {valid,projection_key,claim_token,ticket}=await (await tap(claimPath,intent)).json();
  assert.equal(valid,true);
  assert.equal((await (await tap(claimPath,intent)).json()).valid,false);
  const ack={projection_key,claim_token,bubble_thing_id:'1796200000000x123456789012345678'};
  assert.equal((await tap(ackPath,ack)).status,409);
  const redeemed=await (await tap(redeemPath,{ticket})).json();
  assert.equal(redeemed.valid,true);
  assert.equal(redeemed.payment_order_id,projection_key.split(':').at(-1));
  assert.equal((await (await tap(redeemPath,{ticket})).json()).valid,false);
  assert.equal((await (await tap(ackPath,ack)).json()).status,'acked');
  assert.equal((await (await tap(ackPath,ack)).json()).repeated,true);
});
