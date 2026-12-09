import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import handler from '../src/index.mjs';

const base='https://br-floral-shadow-bd22pz8o-caronexintegrity.compute.c-8.us-east-2.aws.neon.tech';
const key='private-fixture-passenger-credit-key';
const simulated=process.env.DATABASE_URL;
let disposable=false;
try{const address=new URL(simulated??'');disposable=['localhost','127.0.0.1'].includes(address.hostname)&&address.pathname==='/caronex_passenger_test';}catch{}
const id=n=>`1796900000000x${String(n).padStart(18,'0')}`;
const post=(path,data,auth=key)=>handler.fetch(new Request(base+'/internal/'+path,{method:'POST',
  headers:{'x-integration-key':auth,'content-type':'application/json'},body:JSON.stringify(data)}));
const call=(action,data,auth)=>post('passenger-credit/'+action,data,auth);
function setup(t,enabled=true) {
  const fixture={BUBBLE_INTEGRATION_KEY:key,MP_LIVE_MODE:'false',
    INTEGRITY_WRITES_ENABLED:'true',PASSENGER_CREDIT_RESERVATION_ENABLED:String(enabled)};
  const prior=Object.fromEntries(Object.keys(fixture).map(k=>[k,process.env[k]]));
  Object.assign(process.env,fixture);
  t.after(()=>{for(const[k,v]of Object.entries(prior))if(v===undefined)delete process.env[k];else process.env[k]=v;});
  if (!disposable)return;
  const db=new pg.Pool({connectionString:simulated,max:3});
  t.after(()=>db.end());
  return db;
}
const future=()=>new Date(Date.now()+86400000).toISOString();
async function seed(db,passenger,balance) {
  await db.query('INSERT INTO bubble_integrity.wallets(bubble_user_id,balance) VALUES($1,$2)',[passenger,balance]);
  if (balance)await db.query(`INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind)
    VALUES($1,$2,$3,$3,'bonus')`,['passenger-test-fixture:'+passenger,passenger,balance]);
}
const res=async(r,status=200)=>{const b=await r.json();assert.equal(r.status,status,JSON.stringify(b));return b;};
const req=(p,event,rest)=>({actor_id:p,passenger_id:p,event_id:event,source:null,connection:null,origin:null,...rest});
const link=(d,t)=>({driver_id:d,trip_id:t});
const totals=async(db,p)=>(await db.query(`SELECT w.balance,w.reserved_credits,
  (SELECT count(*)::int FROM bubble_integrity.ledger l WHERE l.bubble_user_id=w.bubble_user_id AND l.kind='passenger_contact') charges
  FROM bubble_integrity.wallets w WHERE w.bubble_user_id=$1`,[p])).rows[0];

test('schema-only requires private auth, Dev, and no accompanying fields while flag is off',async t=>{
  setup(t,false);
  const answer=await res(await call('reserve',{schema_only:true}));
  assert.equal(answer.state,'preview');
  assert.equal(answer.reservation_id,'');
  await res(await call('reserve',{schema_only:true,actor_id:id(1)}),400);
  const connector={schema_only:true,actor_id:'schema-preview',passenger_id:'schema-preview',
    event_id:'schema-preview',expires_at:'schema-preview',source:null,connection:null,origin:null,reason:'schema-preview'};
  for(const endpoint of ['reserve','capture','release','wallet'])
    assert.equal((await res(await call(endpoint,connector))).state,'preview');
  await res(await call('reserve',{schema_only:true},''),401);
  await res(await call('reserve',{}),503);
});

test('one group hold survives one cancelled contact; same trip request/chat dedupe and first valid reply settles once',
 {skip:!disposable},async t=>{
  const db=setup(t),p=id(20), d1=id(21),d2=id(22),d3=id(23),trip=id(24);
  await seed(db,p,2);
  const source={kind:'group',id:id(25)},a=link(d1,trip),b=link(d2,trip),c=link(d3,id(26));
  const first=req(p,'group-draft-posting',{source,expires_at:future()});
  const held=await res(await call('reserve',first));
  assert.deepEqual([held.balance,held.reserved_credits,held.available_credits,held.state],[2,1,1,'held']);
  assert.equal((await res(await call('reserve',first))).repeated,true);
  const bound=await res(await call('reserve',req(p,'ask-seat-first',{connection:a,origin:source})));
  const chat=await res(await call('reserve',req(p,'chat-message-first',{connection:a,origin:source})));
  assert.equal(bound.reservation_id,held.reservation_id);
  assert.equal(chat.reservation_id,held.reservation_id);
  await res(await call('reserve',req(p,'ask-seat-first',{connection:b,origin:source})),409);
  for(const [i,x] of [b,c].entries())
    assert.equal((await res(await call('reserve',req(p,'link-other-driver-'+i,{connection:x,origin:source})))).reservation_id,held.reservation_id);
  const cancelled=await res(await call('release',req(p,'cancel-one-connection',{connection:a,reason:'cancelled'})));
  assert.deepEqual([cancelled.state,cancelled.connection_cancelled,cancelled.reserved_credits],['held',true,1]);
  await res(await call('capture',req(p,'reply-after-cancel',{actor_id:d1,connection:a})),409);
  await res(await call('capture',req(p,'wrong-actor-reply',{actor_id:d1,connection:b})),403);
  const x=req(p,'driver-one-persisted-effect',{actor_id:d2,connection:b});
  const y=req(p,'driver-two-persisted-effect',{actor_id:d3,connection:c});
  const replies=await Promise.all((await Promise.all([call('capture',x),call('capture',y)])).map(r=>res(r)));
  assert.equal(replies.filter(o=>o.settlement_created).length,1);
  assert(replies.every(o=>o.state==='captured'));
  assert.equal((await res(await call('capture',x))).repeated,true);
  assert.equal((await res(await call('release',req(p,'origin-closed-later',{source,reason:'cancelled'})))).state,'captured');
  assert.deepEqual(await totals(db,p),{balance:1,reserved_credits:0,charges:1});
});

test('concurrent legacy debit and new holds cannot overspend a one-credit wallet', {skip:!disposable},async t=>{
  const db=setup(t),p=id(30),other=id(31);await seed(db,p,1);await seed(db,other,3);
  const claims=[link(id(32),id(33)),link(id(34),id(35))].map((connection,i)=>req(p,'independent-connection-'+i,{connection,expires_at:future()}));
  const replies=await Promise.all(claims.map(data=>call('reserve',data)));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,402]);
  const held=await replies.find(r=>r.ok).json();
  assert.equal(held.available_credits,0);
  await res(await post('wallets/entry',{user_id:p,operation_key:'fixture-legacy-pub:'+p,kind:'publication',delta:-1}),402);
  await res(await call('wallet',{actor_id:other,passenger_id:p}),403);
  const mine=await res(await call('wallet',{actor_id:p,passenger_id:p}));
  assert.deepEqual([mine.balance,mine.reserved_credits,mine.available_credits],[1,1,0]);
  assert.deepEqual(await totals(db,other),{balance:3,reserved_credits:0,charges:0});
});

test('race between reply and cancellation has one outcome; expired unpublished holds restore availability',
 {skip:!disposable},async t=>{
  const db=setup(t),p=id(40),driver=id(41),connection=link(driver,id(42));await seed(db,p,2);
  const created=await res(await call('reserve',req(p,'race-hold',{connection,expires_at:future()})));
  assert.equal(created.reserved_credits,1);
  const settle=req(p,'race-reply',{connection,actor_id:driver});
  const cancel=req(p,'race-cancel',{connection,reason:'cancelled'});
  const [accept,cancelled]=await Promise.all([call('capture',settle),call('release',cancel)]);
  assert([200,409].includes(accept.status));
  await res(cancelled);
  const after=await totals(db,p);
  assert.deepEqual(after,accept.ok?{balance:1,reserved_credits:0,charges:1}:{balance:2,reserved_credits:0,charges:0});
  const source={kind:'alert',id:id(43)};
  const due=await res(await call('reserve',req(p,'expire-source',{source,expires_at:future()})));
  await res(await call('release',req(p,'actor-no-expiry',{source,reason:'expired'})),403);
  await res(await call('release',req(p,'expiry-too-early',{source,actor_id:'system:expiry',reason:'expired'})),409);
  // Only the local fixture clock is moved. No opening balances are rewritten.
  await db.query("UPDATE bubble_integrity.passenger_credit_reservations SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[due.reservation_id]);
  const expireReq=req(p,'expiry-due',{source,actor_id:'system:expiry',reason:'expired'});
  const expire=await res(await call('release',expireReq));
  assert.equal(expire.state,'released');
  assert.equal(expire.reserved_credits,0);
  assert.equal((await res(await call('release',expireReq))).repeated,true);
  const audit=await db.query(`SELECT actor_id,action,context,result_state FROM bubble_integrity.passenger_credit_events
    WHERE passenger_id=$1 AND event_id='expiry-due'`,[p]);
  assert.deepEqual(audit.rows,[{actor_id:'system:expiry',action:'release',context:{source,
    connection:null,origin:null,reason:'expired'},result_state:'released'}]);
  assert.deepEqual(await totals(db,p),after);
});

test('late origin binding merges duplicate provisional holds without a second settlement',
 {skip:!disposable},async t=>{
  const db=setup(t),p=id(50),driver=id(51),connection=link(driver,id(52));await seed(db,p,3);
  const source={kind:'alert',id:id(53)};
  const h=await res(await call('reserve',req(p,'origin-prepared',{source,expires_at:future()})));
  const direct=await res(await call('reserve',req(p,'direct-message-draft',{connection,expires_at:future()})));
  assert.notEqual(h.reservation_id,direct.reservation_id);
  const bound=await res(await call('reserve',req(p,'link-confirmed-origin',{connection,origin:source})));
  assert.deepEqual([bound.reservation_id,bound.reserved_credits],[h.reservation_id,1]);
  const first=await res(await call('capture',req(p,'merged-first-acceptance',{connection,actor_id:driver})));
  assert.equal(first.settlement_created,true);
  const repeated=await res(await call('capture',req(p,'merged-next-reply',{connection,actor_id:driver})));
  assert.equal(repeated.settlement_created,false);
  assert.deepEqual(await totals(db,p),{balance:2,reserved_credits:0,charges:1});
});

test('new versioned request after cancel rejects stale events and cannot reopen after capture',
 {skip:!disposable},async t=>{
  const db=setup(t),p=id(60),driver=id(61),trip=id(62);await seed(db,p,3);
  const a=id(63),b=id(64), c=id(65),differentDriver=id(66);
  const initial={...link(driver,trip),generation_id:a};
  const first=req(p,'versioned-initial-reserve',{connection:initial,expires_at:future()});
  const holdA=await res(await call('reserve',first));
  assert.deepEqual([holdA.balance,holdA.reserved_credits],[3,1]);
  const badReuse={...link(differentDriver,trip),generation_id:a};
  await res(await call('reserve',req(p,'same-id-different-connection',{connection:badReuse,expires_at:future()})),409);
  assert.deepEqual(await totals(db,p),{balance:3,reserved_credits:1,charges:0});
  const cancelled=req(p,'versioned-cancel-a',{connection:initial,reason:'cancelled'});
  assert.equal((await res(await call('release',cancelled))).state,'released');
  const wrong={...link(driver,trip),generation_id:b,previous_generation_id:c};
  await res(await call('reserve',req(p,'wrong-predecessor',{connection:wrong,expires_at:future()})),409);
  const connection={...link(driver,trip),generation_id:b};
  const startB=req(p,'reapply-valid-b',{connection:{...connection,previous_generation_id:a},expires_at:future()});
  const replies=await Promise.all((await Promise.all([call('reserve',startB),call('reserve',startB)])).map(r=>res(r)));
  assert.equal(replies.filter(j=>j.repeated).length,1);
  assert.equal(replies[0].reservation_id,replies[1].reservation_id);
  assert.notEqual(replies[0].reservation_id,holdA.reservation_id);
  await res(await call('release',cancelled),409);
  await res(await call('reserve',first),409);
  await res(await call('capture',req(p,'stale-response-a',{actor_id:driver,connection:initial})),409);
  await res(await call('release',req(p,'legacy-without-generation',{connection:link(driver,trip),reason:'cancelled'})),409);
  assert.deepEqual(await totals(db,p),{balance:3,reserved_credits:1,charges:0});
  const paid=req(p,'capture-generation-b',{actor_id:driver,connection});
  const settlement=await res(await call('capture',paid));
  assert.equal(settlement.settlement_created,true);
  assert.equal((await res(await call('capture',paid))).repeated,true);
  await res(await call('reserve',req(p,'captured-cannot-reopen',
    {connection:{...link(driver,trip),generation_id:c,previous_generation_id:b},expires_at:future()})),409);
  assert.deepEqual(await totals(db,p),{balance:2,reserved_credits:0,charges:1});
});

test('legacy linked alert reapply uses explicit null predecessor, preserving the original one-credit hold',
 {skip:!disposable},async t=>{
  const db=setup(t),p=id(70),driver=id(71),trip=id(72);await seed(db,p,2);
  const source={kind:'alert',id:id(73)};
  const hold=await res(await call('reserve',req(p,'legacy-alert-open',{source,expires_at:future()})));
  const old=link(driver,trip);
  await res(await call('reserve',req(p,'legacy-alert-link',{connection:old,origin:source})));
  await res(await call('release',req(p,'legacy-alert-cancel',{connection:old,reason:'cancelled'})));
  const versioned={...old,generation_id:id(74)};
  await res(await call('reserve',req(p,'missing-null-predecessor',{connection:versioned,origin:source})),409);
  const newRequest=req(p,'alert-reapply',
    {connection:{...versioned,previous_generation_id:null},origin:source});
  const reopened=await res(await call('reserve',newRequest));
  assert.equal(reopened.reservation_id,hold.reservation_id);
  assert.deepEqual(await totals(db,p),{balance:2,reserved_credits:1,charges:0});
  await res(await call('capture',req(p,'legacy-direct-stale-effect',{actor_id:driver,connection:old})),409);
  assert.equal((await res(await call('capture',req(p,'new-alert-reply',{actor_id:driver,connection:versioned})))).state,'captured');
  assert.deepEqual(await totals(db,p),{balance:1,reserved_credits:0,charges:1});
});
