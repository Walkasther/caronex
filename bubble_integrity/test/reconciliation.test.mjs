import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import app from '../src/index.mjs';

const key = 'local-test-integration-key-only';
const originalFetch = globalThis.fetch;
const headers = {'x-integration-key':key};
const post = (path,data) => app.fetch(new Request('https://test.local'+path,{method:'POST',headers,body:JSON.stringify(data)}));

test('outbox transacional: lançamento é enfileirado uma vez, leasing, confirmação e retry', {skip:!process.env.DATABASE_URL},async()=>{
  process.env.BUBBLE_INTEGRATION_KEY=key;
  process.env.INTEGRITY_WRITES_ENABLED='true';
  const nonce=randomUUID().replaceAll('-','');
  const user='qawallet-'+nonce;
  const operation='admin:'+nonce;
  const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
  try {
    assert.equal((await post('/internal/wallets/seed',{user_id:user,balance:2})).status,200);
    const first=await (await post('/internal/wallets/entry',{user_id:user,operation_key:operation,delta:1,kind:'admin'})).json();
    assert.deepEqual(first,{balance:3,repeated:false});
    const repeat=await (await post('/internal/wallets/entry',{user_id:user,operation_key:operation,delta:1,kind:'admin'})).json();
    assert.deepEqual(repeat,{balance:3,repeated:true});
    const {rows}=await db.query('SELECT projection_key,status FROM bubble_integrity.projection_outbox WHERE source_id=$1',[operation]);
    assert.equal(rows.length,1);
    assert.equal(rows[0].status,'pending');
    const claimed=(await (await post('/internal/projections/claim',{limit:20})).json()).items;
    const task=claimed.find(x=>x.source_id===operation);
    assert.ok(task);
    assert.equal(task.payload.delta,1);
    const ack=await (await post('/internal/projections/ack',{projection_key:task.projection_key,claim_token:task.claim_token,bubble_thing_id:'bubble-test-projection-'+nonce})).json();
    assert.deepEqual(ack,{status:'acked'});
    const repeatedAck=await (await post('/internal/projections/ack',{projection_key:task.projection_key,claim_token:task.claim_token,bubble_thing_id:'bubble-test-projection-'+nonce})).json();
    assert.deepEqual(repeatedAck,{status:'acked',repeated:true});
    const {rows:final}=await db.query('SELECT status,bubble_thing_id FROM bubble_integrity.projection_outbox WHERE source_id=$1',[operation]);
    assert.equal(final[0].status,'acked');
    assert.equal(final[0].bubble_thing_id,'bubble-test-projection-'+nonce);
    const next='admin:retry:'+nonce;
    assert.equal((await post('/internal/wallets/entry',{user_id:user,operation_key:next,delta:-1,kind:'admin'})).status,200);
    const res=(await (await post('/internal/projections/claim',{limit:20})).json()).items;
    const item=res.find(x=>x.source_id===next);assert.ok(item);
    const nack=await (await post('/internal/projections/nack',{projection_key:item.projection_key,claim_token:item.claim_token,error:'Falha simulada Bubble'})).json();
    assert.equal(nack.status,'pending');
    const {rows:pending}=await db.query('SELECT attempts,status,last_error,next_attempt_at>now() AS future FROM bubble_integrity.projection_outbox WHERE source_id=$1',[next]);
    assert.equal(pending[0].attempts,1);
    assert.equal(pending[0].status,'pending');
    assert.equal(pending[0].future,true);
  }finally{await db.end()}
});

test('refund, contestação, reembolso parcial e duplicidade: preservam saldo', {skip:!process.env.DATABASE_URL},async()=>{
  process.env.BUBBLE_INTEGRATION_KEY=key;
  process.env.INTEGRITY_WRITES_ENABLED='true';
  process.env.MP_ACCESS_TOKEN='local-test-mercado-pago-secret-token';
  process.env.MP_LIVE_MODE='false';
  const nonce=randomUUID().replaceAll('-','');
  const orderId='ORD'+nonce.toUpperCase();
  const user='qauser-'+nonce;
  const recarga='qarec-'+nonce;
  let state='approved';
  globalThis.fetch=async url=>{
    assert.equal(url,'https://api.mercadopago.com/v1/orders/'+orderId);
    const statuses={approved:['processed','accredited'],dispute:['charged_back','in_process'],refunded:['refunded','refunded'],partial:['processed','partially_refunded']};
    const [status,detail]=statuses[state];
    return new Response(JSON.stringify({
      id:orderId,external_reference:recarga,country_code:'BRA',currency_id:'BRL',
      total_amount:'10.00',total_paid_amount:'10.00',status,status_detail:detail,
      transactions:{payments:[{status:'processed',status_detail:'accredited',paid_amount:'10.00'}]}
    }),{status:200});
  };
  const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
  try {
    assert.equal((await post('/internal/wallets/seed',{user_id:user,balance:0})).status,200);
    assert.equal((await post('/internal/orders',{recarga_id:recarga,order_id:orderId,reference:recarga,user_id:user,amount_brl:'10.00',credits:10})).status,200);
    const {rows:monitor}=await db.query('SELECT count(*)::int AS count FROM bubble_integrity.payment_checks WHERE mp_order_id=$1',[orderId]);
    assert.equal(monitor[0].count,1,'every new Order must be included in periodic checks');
    assert.equal((await (await post('/internal/orders/'+orderId+'/reconcile',{})).json()).status,'credited');
    state='partial';
    assert.equal((await (await post('/internal/orders/'+orderId+'/reconcile',{})).json()).status,'review_required');
    const {rows:partial}=await db.query('SELECT incident_kind FROM bubble_integrity.payment_incidents WHERE mp_order_id=$1',[orderId]);
    assert.equal(partial[0].incident_kind,'partial_refund');
    state='dispute';
    assert.equal((await (await post('/internal/orders/'+orderId+'/reconcile',{})).json()).status,'review_required');
    assert.equal((await post('/internal/wallets/entry',{user_id:user,operation_key:'pub:'+nonce,delta:-1,kind:'publication'})).status,423);
    let {rows}=await db.query('SELECT balance,restricted FROM bubble_integrity.wallets WHERE bubble_user_id=$1',[user]);
    assert.equal(rows[0].balance,10);assert.equal(rows[0].restricted,true);
    state='refunded';
    assert.equal((await (await post('/internal/orders/'+orderId+'/reconcile',{})).json()).status,'reversed');
    assert.equal((await (await post('/internal/orders/'+orderId+'/reconcile',{})).json()).repeated,true);
    ({rows}=await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1',[user]));
    assert.equal(rows[0].balance,0);
    const {rows:reversals}=await db.query("SELECT COUNT(*)::integer AS n FROM bubble_integrity.ledger WHERE operation_key=$1",['mp:reversal:'+orderId]);
    assert.equal(reversals[0].n,1);
    const {rows:incident}=await db.query('SELECT status,reversed_credits FROM bubble_integrity.payment_incidents WHERE mp_order_id=$1',[orderId]);
    assert.equal(incident[0].status,'reversed');assert.equal(incident[0].reversed_credits,10);
  }finally{globalThis.fetch=originalFetch;await db.end()}
});
