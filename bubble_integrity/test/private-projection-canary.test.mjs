import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import handler from '../src/index.mjs';
import {canaryTargets} from '../src/projection-canary-targets.mjs';

const key='fixture-two-recharge-private-key';
const origin='https://br-floral-shadow-bd22pz8o-caronexintegrity.compute.c-8.us-east-2.aws.neon.tech';
const tap=(route,data)=>handler.fetch(new Request(origin+'/internal/projections/'+route,{
  method:'POST',headers:{'x-integration-key':key},body:JSON.stringify(data),
}));
function sandbox(t){
  const vars={BUBBLE_INTEGRATION_KEY:key,INTEGRITY_WRITES_ENABLED:'true',
    MP_LIVE_MODE:'false',BUBBLE_PROJECTION_DELIVERY_ENABLED:'false'};
  const prior=Object.fromEntries(Object.keys(vars).map(k=>[k,process.env[k]]));
  Object.assign(process.env,vars);
  t.after(()=>{for(const[k,v]of Object.entries(prior))if(v===undefined)delete process.env[k];else process.env[k]=v;});
}

test('canary contract has precisely one Pix and one card and request initialization is inert',async t=>{
  sandbox(t);
  assert.deepEqual(canaryTargets.map(x=>x.channel).sort(),['card','pix']);
  assert.equal(new Set(canaryTargets.map(x=>x.userId)).size,1);
  assert.equal(new Set(canaryTargets.map(x=>x.recargaId)).size,2);
  assert.equal(new Set(canaryTargets.map(x=>x.orderId)).size,2);
  assert(canaryTargets.every(x=>/^ORDTST[A-Z0-9]+$/.test(x.orderId)));
  t.mock.method(pg.Pool.prototype,'query',async()=>assert.fail('schema and unrelated requests must not reach SQL'));
  assert.deepEqual(await(await tap('canary/claim',{schema_only:true})).json(),
    {valid:false,projection_key:'',claim_token:'',ticket:''});
  assert.deepEqual(await(await tap('canary/ack',{schema_only:true})).json(),
    {status:'preview',repeated:false});
  assert.equal((await tap('canary/claim',{recarga_id:'fixture-outside-allowlist'})).status,400);
});

let dbUrl=process.env.DATABASE_URL;
let disposable=false;
try{const u=new URL(dbUrl??'');disposable=['localhost','127.0.0.1'].includes(u.hostname)&&u.pathname==='/caronex_test';}catch{}
test('Postgres pair: parallel claims/replay ACK each paid target once and leave controls and all balances unchanged',
 {skip:!disposable},async t=>{
  sandbox(t);
  const db=new pg.Pool({connectionString:dbUrl,max:2});
  t.after(()=>db.end());
  const control={orderId:'ORDTSTTWOORDERCONTROL',recargaId:'fixture-pair-control',channel:'pix',
    userId:'fixture-pair-control-owner',credits:10,amountBrl:'50.00'};
  const items=[...canaryTargets,control];
  const owners=[...new Set(items.map(i=>i.userId))];
  for(const id of owners) await db.query('INSERT INTO bubble_integrity.wallets(bubble_user_id,balance) VALUES($1,100)',[id]);
  for(const [i,x] of items.entries()){
    await db.query(`INSERT INTO bubble_integrity.orders
      (bubble_recarga_id,mp_order_id,external_reference,bubble_user_id,amount_brl,credits,state,checkout_channel)
      VALUES($1,$2,$3,$4,$5,$6,'credited',$7)`,[x.recargaId,x.orderId,'fixture-pair-external-'+i,x.userId,x.amountBrl,x.credits,x.channel]);
    await db.query(`INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind)
      VALUES($1,$2,$3,100,'mercado_pago')`,['mp:order:'+x.orderId,x.userId,x.credits]);
  }
  const state=async()=>Object.fromEntries((await db.query(`SELECT o.mp_order_id,p.status,p.attempts,w.balance,l.delta
    FROM bubble_integrity.orders o JOIN bubble_integrity.wallets w USING(bubble_user_id)
    JOIN bubble_integrity.ledger l ON l.operation_key='mp:order:'||o.mp_order_id
    JOIN bubble_integrity.projection_outbox p ON p.source_id=l.operation_key
    WHERE o.mp_order_id=ANY($1::text[])`,[items.map(i=>i.orderId)])).rows.map(r=>[r.mp_order_id,r]));
  const before=await state();
  assert(items.every(i=>before[i.orderId].status==='pending'));
  async function finish(item,i){
    const req={recarga_id:item.recargaId};
    const rr=await Promise.all([tap('canary/claim',req),tap('canary/claim',req)]);
    const results=await Promise.all(rr.map(x=>x.json()));
    const valid=results.filter(x=>x.valid);
    assert.equal(valid.length,1);
    const c=valid[0];
    const ack={projection_key:c.projection_key,claim_token:c.claim_token,bubble_thing_id:`179620000000${i}x123456789012345678`};
    assert.equal((await tap('canary/ack',ack)).status,409);
    const payload=await(await tap('redeem',{ticket:c.ticket})).json();
    assert.equal(payload.payment_order_id,item.orderId);
    assert.equal(payload.recarga_id,item.recargaId);
    assert.equal(payload.user_id,item.userId);
    assert.equal(payload.delta,item.credits);
    assert.equal((await(await tap('redeem',{ticket:c.ticket})).json()).valid,false);
    assert.equal((await(await tap('canary/ack',ack)).json()).status,'acked');
    assert.equal((await(await tap('canary/ack',ack)).json()).repeated,true);
    assert.equal((await(await tap('canary/claim',req)).json()).valid,false);
  }
  await Promise.all(canaryTargets.map(finish));
  const after=await state();
  for(const t of canaryTargets){
    assert.equal(after[t.orderId].status,'acked');
    assert.equal(after[t.orderId].attempts,1);
    assert.equal(after[t.orderId].balance,before[t.orderId].balance);
    assert.equal(after[t.orderId].delta,before[t.orderId].delta);
  }
  assert.deepEqual(after[control.orderId],before[control.orderId]);
});
