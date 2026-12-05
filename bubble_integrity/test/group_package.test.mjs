import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import app from '../src/index.mjs';

const path = '/internal/group-packages/contract';
const key = 'local-group-test-integration-key';
const post = (data, auth = key) => app.fetch(new Request('https://test.local' + path, {
  method:'POST', headers: auth ? {'x-integration-key': auth} : {}, body:JSON.stringify(data),
}));
test('group package endpoint is private, sandbox-only and schema probe is nonmutating', async () => {
  process.env.BUBBLE_INTEGRATION_KEY = key;
  process.env.INTEGRITY_WRITES_ENABLED = 'true';
  process.env.MP_LIVE_MODE = 'false';
  assert.equal((await post({mode:'schema_probe'}, '')).status,401);
  const response=await post({mode:'schema_probe'});
  assert.equal(response.status,200);
  assert.equal((await response.json()).status,'schema_probe');
  assert.equal((await post({mode:'not_supported'})).status,400);
  process.env.MP_LIVE_MODE='true';
  assert.equal((await post({mode:'schema_probe'})).status,503);
  process.env.MP_LIVE_MODE='false';
});

test('group reservations, confirmed consent and charge stay atomic under concurrent calls', {
  skip: !process.env.DATABASE_URL,
}, async () => {
  process.env.BUBBLE_INTEGRATION_KEY=key;
  process.env.INTEGRITY_WRITES_ENABLED='true';
  process.env.MP_LIVE_MODE='false';
  const n=randomUUID().replaceAll('-','');
  const id=(x)=>x+'-'+n;
  const drivers=[id('driver-a'),id('driver-b')];
  const users=[id('pass-a'),id('pass-b')];
  const trips=[id('trip-a'),id('trip-b')];
  const groupData=[
    {group_id:id('group-a'),proposal_id:id('proposal-a'),price_cents:900,members:[{user_id:users[0],seats:4}]},
    {group_id:id('group-b'),proposal_id:id('proposal-b'),price_cents:900,members:[{user_id:users[1],seats:3}]}
  ];
  const base={mode:'reserve',vehicle_id:id('vehicle'),route_id:id('route'),departure_at:new Date(Date.now()+3600000).toISOString(),
    capacity:7,base:2,initial:4,interval:3,increment:2,price_cents:900,groups:groupData};
  const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
  try {
    for (const driver of drivers) await db.query('INSERT INTO bubble_integrity.wallets(bubble_user_id,balance) VALUES($1,20)',[driver]);
    const reserve=await Promise.all(trips.map(async (trip,i)=>(await post({...base,trip_id:trip,driver_id:drivers[i]})).json()));
    assert.equal(reserve.filter(x=>x.status==='reserved').length,1);
    assert.equal(reserve.filter(x=>x.status==='rejected').length,1);
    const i=reserve.findIndex(x=>x.status==='reserved');
    const trip=trips[i],driver=drivers[i];
    const balance=async()=>Number((await db.query('SELECT sum(balance) AS total FROM bubble_integrity.wallets WHERE bubble_user_id=ANY($1::text[])',[drivers])).rows[0].total);
    assert.equal(await balance(),40);
    assert.equal((await (await post({...base,trip_id:trip,driver_id:driver})).json()).repeated,true);
    const request={mode:'contract',trip_id:trip,driver_id:driver,confirmed_users:users};
    assert.equal((await (await post({...request,confirmed_users:[users[0]]})).json()).status,'rejected');
    assert.equal((await (await post({...request,driver_id:drivers[1-i]})).json()).status,'rejected');
    assert.equal(await balance(),40);
    const contracts=await Promise.all(Array.from({length:8},async ()=>(await post(request)).json()));
    assert.ok(contracts.every(x=>x.status==='contracted' && x.credits===4 && x.balance_after===16));
    assert.equal(contracts.filter(x=>!x.repeated).length,1);
    assert.equal(await balance(),36);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM bubble_integrity.ledger WHERE operation_key=$1',['pub:'+trip])).rows[0].n),1);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM bubble_integrity.projection_outbox WHERE projection_key=$1',['ledger:pub:'+trip])).rows[0].n),1);
    assert.equal((await (await post({mode:'release',trip_id:trip,driver_id:driver})).json()).status,'rejected');
  } finally { await db.end(); }
});
