import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import service from '../src/index.mjs';

test('Checkout Pro card: nenhuma concessão por Pix, somente cartão acreditado e sem duplicidade', {skip:!process.env.DATABASE_URL}, async()=>{
  const id=randomUUID().replaceAll('-','');
  const orderId='ORDCARD'+id.toUpperCase();
  const user='qa-card-'+id;
  const reference='crx-card-'+id;
  const recarga='recarga-'+id;
  process.env.BUBBLE_INTEGRATION_KEY='local-test-integration-card-key';
  process.env.INTEGRITY_WRITES_ENABLED='true';
  process.env.MP_ACCESS_TOKEN='local-test-mercado-pago-key';
  let methodType='bank_transfer';
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    assert.equal(url,'https://api.mercadopago.com/v1/orders/'+orderId);
    return new Response(JSON.stringify({
      id:orderId,type:'online',processing_mode:'manual',country_code:'BRA',currency:'BRL',
      external_reference:reference,total_amount:'50.00',total_paid_amount:'50.00',
      status:'processed',status_detail:'accredited',
      transactions:{payments:[{id:'pay-'+id,status:'processed',status_detail:'accredited',paid_amount:'50.00',payment_method:{id:methodType==='credit_card'?'visa':'pix',type:methodType}}]}
    }),{status:200});
  };
  const post=(path,value)=>service.fetch(new Request('https://local.test'+path,{method:'POST',headers:{'x-integration-key':process.env.BUBBLE_INTEGRATION_KEY},body:JSON.stringify(value)}));
  const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
  try{
    assert.equal((await post('/internal/wallets/seed',{user_id:user,balance:0})).status,200);
    const created=await post('/internal/orders',{recarga_id:recarga,order_id:orderId,reference,user_id:user,amount_brl:'50.00',credits:10});
    assert.equal(created.status,200);
    const {rows:order}=await db.query('SELECT checkout_channel,state FROM bubble_integrity.orders WHERE mp_order_id=$1',[orderId]);
    assert.equal(order[0].checkout_channel,'card');
    let result=await (await post('/internal/orders/'+orderId+'/reconcile',{})).json();
    assert.equal(result.status,'payment_method_mismatch');
    let {rows:ledger}=await db.query('SELECT COUNT(*)::integer AS n FROM bubble_integrity.ledger WHERE operation_key=$1',['mp:order:'+orderId]);
    assert.equal(ledger[0].n,0);
    methodType='credit_card';
    result=await (await post('/internal/orders/'+orderId+'/reconcile',{})).json();
    assert.equal(result.status,'credited');assert.equal(result.balance,10);assert.equal(result.balance_before,0);
    result=await (await post('/internal/orders/'+orderId+'/reconcile',{})).json();
    assert.deepEqual(result,{status:'already_credited',balance:10,balance_before:0});
    ({rows:ledger}=await db.query('SELECT COUNT(*)::integer AS n FROM bubble_integrity.ledger WHERE operation_key=$1',['mp:order:'+orderId]));
    assert.equal(ledger[0].n,1);
    const {rows:wallet}=await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1',[user]);
    assert.equal(wallet[0].balance,10);
  }finally{globalThis.fetch=oldFetch;await db.end();}
});

test('Checkout Pro débito: só concede após debit_card acreditado e sem duplicidade', {skip:!process.env.DATABASE_URL}, async()=>{
  const id=randomUUID().replaceAll('-','');
  const orderId='ORDDEBIT'+id.toUpperCase();
  const user='qa-debit-'+id;
  const reference='crx-debit-'+id;
  const recarga='recargadebit-'+id;
  process.env.BUBBLE_INTEGRATION_KEY='local-test-integration-card-key';
  process.env.INTEGRITY_WRITES_ENABLED='true';
  process.env.MP_ACCESS_TOKEN='local-test-mercado-pago-key';
  let methodType='bank_transfer';
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async url=>{
    assert.equal(url,'https://api.mercadopago.com/v1/orders/'+orderId);
    return new Response(JSON.stringify({
      id:orderId,type:'online',processing_mode:'manual',country_code:'BRA',currency:'BRL',
      external_reference:reference,total_amount:'50.00',total_paid_amount:'50.00',
      status:'processed',status_detail:'accredited',
      transactions:{payments:[{id:'pay-'+id,status:'processed',status_detail:'accredited',paid_amount:'50.00',payment_method:{id:methodType==='debit_card'?'debvisa':'pix',type:methodType}}]}
    }),{status:200});
  };
  const post=(path,value)=>service.fetch(new Request('https://local.test'+path,{method:'POST',headers:{'x-integration-key':process.env.BUBBLE_INTEGRATION_KEY},body:JSON.stringify(value)}));
  const db=new pg.Pool({connectionString:process.env.DATABASE_URL,max:2});
  try{
    assert.equal((await post('/internal/wallets/seed',{user_id:user,balance:0})).status,200);
    const created=await post('/internal/orders',{recarga_id:recarga,order_id:orderId,reference,user_id:user,amount_brl:'50.00',credits:10});
    assert.equal(created.status,200);
    const {rows:order}=await db.query('SELECT checkout_channel,state FROM bubble_integrity.orders WHERE mp_order_id=$1',[orderId]);
    assert.equal(order[0].checkout_channel,'card');
    let result=await (await post('/internal/orders/'+orderId+'/reconcile',{})).json();
    assert.equal(result.status,'payment_method_mismatch');
    let {rows:ledger}=await db.query('SELECT COUNT(*)::integer AS n FROM bubble_integrity.ledger WHERE operation_key=$1',['mp:order:'+orderId]);
    assert.equal(ledger[0].n,0);
    methodType='debit_card';
    result=await (await post('/internal/orders/'+orderId+'/reconcile',{})).json();
    assert.equal(result.status,'credited');assert.equal(result.balance,10);assert.equal(result.balance_before,0);
    result=await (await post('/internal/orders/'+orderId+'/reconcile',{})).json();
    assert.deepEqual(result,{status:'already_credited',balance:10,balance_before:0});
    ({rows:ledger}=await db.query('SELECT COUNT(*)::integer AS n FROM bubble_integrity.ledger WHERE operation_key=$1',['mp:order:'+orderId]));
    assert.equal(ledger[0].n,1);
    const {rows:wallet}=await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1',[user]);
    assert.equal(wallet[0].balance,10);
  }finally{globalThis.fetch=oldFetch;await db.end();}
});
