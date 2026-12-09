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

const dbUrl = process.env.DATABASE_URL;
let disposableDb = false;
try {
  const parsed = new URL(dbUrl ?? '');
  disposableDb = ['localhost','127.0.0.1'].includes(parsed.hostname) && parsed.pathname==='/caronex_test';
} catch { /* Never connect this fixed-ID fixture outside the disposable CI service. */ }

test('disposable Postgres integration restricts the first claim and ACK to one sandbox projection', {skip:!disposableDb}, async t => {
  const vars={ BUBBLE_INTEGRATION_KEY:integrationKey, INTEGRITY_WRITES_ENABLED:'true',
    MP_LIVE_MODE:'false', BUBBLE_PROJECTION_DELIVERY_ENABLED:'false' };
  const prior=Object.fromEntries(Object.keys(vars).map(k=>[k,process.env[k]]));
  Object.assign(process.env,vars);
  const db=new pg.Pool({connectionString:dbUrl,max:1});
  t.after(async()=>{for(const[k,v]of Object.entries(prior)) if(v===undefined)delete process.env[k];else process.env[k]=v;await db.end();});
  const fixed={order:'ORDTST01M9BN2YDRSD04XAAZ297VWWE2',recarga:'1796761286897x218816251849605120'};
  const other={order:'ORDTSTPRIVATECANARYCONTROL',recarga:'fixture-private-canary-control'};
  for(const [i,pair] of [fixed,other].entries()){
    const user='fixture-private-canary-'+i;
    await db.query('INSERT INTO bubble_integrity.wallets (bubble_user_id,balance) VALUES($1,10)',[user]);
    await db.query(`INSERT INTO bubble_integrity.orders
      (bubble_recarga_id,mp_order_id,external_reference,bubble_user_id,amount_brl,credits,state,checkout_channel)
      VALUES($1,$2,$3,$4,50.00,10,'credited','pix')`,[pair.recarga,pair.order,'fixture-private-canary-ref-'+i,user]);
    await db.query(`INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind)
      VALUES($1,$2,10,10,'mercado_pago')`,['mp:order:'+pair.order,user]);
  }
  const get=async()=> (await db.query(`SELECT p.status,p.attempts,w.balance,
    count(l.operation_key)::int AS grants FROM bubble_integrity.orders o
    JOIN bubble_integrity.wallets w USING(bubble_user_id)
    JOIN bubble_integrity.ledger l ON l.operation_key='mp:order:'||o.mp_order_id
    JOIN bubble_integrity.projection_outbox p ON p.source_id=l.operation_key
    WHERE o.mp_order_id=ANY($1) GROUP BY o.mp_order_id,p.status,p.attempts,w.balance
    ORDER BY o.mp_order_id`,[[fixed.order,other.order]])).rows;
  const baseline=await get();
  assert.deepEqual(baseline,[{status:'pending',attempts:0,balance:10,grants:1},{status:'pending',attempts:0,balance:10,grants:1}]);
  const claims=await Promise.all([tap(claimPath,{recarga_id:fixed.recarga}),tap(claimPath,{recarga_id:fixed.recarga})]);
  const items=await Promise.all(claims.map(r=>r.json()));
  assert.equal(items.filter(i=>i.valid).length,1);
  const item=items.find(i=>i.valid);
  const ack={projection_key:item.projection_key,claim_token:item.claim_token,bubble_thing_id:'1796200000000x123456789012345678'};
  assert.equal((await tap(ackPath,ack)).status,409);
  const proof=await (await tap(redeemPath,{ticket:item.ticket})).json();
  assert.equal(proof.payment_order_id,fixed.order);
  assert.equal(proof.recarga_id,fixed.recarga);
  assert.equal((await (await tap(ackPath,ack)).json()).status,'acked');
  assert.equal((await (await tap(ackPath,ack)).json()).repeated,true);
  const after=await get();
  assert.deepEqual(after,[{status:'acked',attempts:1,balance:10,grants:1},{status:'pending',attempts:0,balance:10,grants:1}]);
});
