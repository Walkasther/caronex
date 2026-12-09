import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import pg from 'pg';
import { attachDatabasePool } from '@neon/functions';
import { parseTriggerDelivery } from '@neon/functions/triggers';
import { deliverProjection } from './projection-delivery.mjs';
import { makePassengerCreditService } from './passenger-credit.mjs';
import { grantWelcomeCredits, parseSignupWelcomeRequest, recordTrustedSignup } from './signup-welcome-bonus.mjs';
import { checkoutPreviewResponse, checkoutQuoteResponse, insertV2Order, parseCheckoutV2Request } from './economy-v2-checkout.mjs';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
if (process.env.DATABASE_URL) attachDatabasePool(pool);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => { throw new HttpError(status, message); };
const validId = (x, max = 120) => typeof x === 'string' && x.length > 0 && x.length <= max && !/[\r\n]/.test(x);
const compare = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

function secret(name) {
  const value = process.env[name];
  if (!value || value.length < 16 || /^(SEU_|APP_USR-SEU|test-placeholder)/.test(value)) fail(503, `Configuração ${name} ausente`);
  return value;
}

function authenticate(request) {
  const provided = request.headers.get('x-integration-key') || '';
  if (!provided || !compare(provided, secret('BUBBLE_INTEGRATION_KEY'))) fail(401, 'Não autorizado');
}

function enabled() {
  if (process.env.INTEGRITY_WRITES_ENABLED !== 'true') fail(503, 'Migração ainda não habilitada');
}

async function body(request) {
  const raw = await request.text();
  if (raw.length > 8192) fail(413, 'Requisição muito grande');
  try { return JSON.parse(raw); } catch { fail(400, 'JSON inválido'); }
}

function cents(value) {
  const str = String(value);
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(str)) fail(409, 'Valor monetário inválido');
  const [whole, fractional = ''] = str.split('.');
  const n = BigInt(whole) * 100n + BigInt((fractional + '00').slice(0, 2));
  return n;
}

function orderMatches(order, row) {
  return order?.id === row.mp_order_id
    && order.external_reference === row.external_reference
    && order.country_code === 'BRA'
    && (order.currency_id == null || order.currency_id === 'BRL')
    && (order.currency == null || order.currency === 'BRL')
    && cents(order.total_amount) === cents(row.amount_brl);
}

function isAccredited(order, expectedAmount) {
  if (order?.status !== 'processed' || order.status_detail !== 'accredited') return false;
  const payments = order.transactions?.payments;
  return cents(order.total_paid_amount) === cents(expectedAmount)
    && Array.isArray(payments) && payments.length === 1
    && payments[0]?.status === 'processed' && payments[0].status_detail === 'accredited'
    && cents(payments[0].paid_amount) === cents(expectedAmount);
}

async function getOrder(id) {
  if (!/^[-_A-Za-z0-9]{1,80}$/.test(id)) fail(400, 'Order ID inválido');
  let response;
  try {
    response = await fetch(`https://api.mercadopago.com/v1/orders/${id}`, {
      headers: { Authorization: `Bearer ${secret('MP_ACCESS_TOKEN')}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch { fail(502, 'Falha ao consultar o Mercado Pago'); }
  if (!response.ok) fail(502, 'Order indisponível no Mercado Pago');
  try { return await response.json(); } catch { fail(502, 'Resposta inválida do Mercado Pago'); }
}

async function findOrderByReference(reference) {
  if (!/^[-_A-Za-z0-9]{1,64}$/.test(reference)) fail(400, 'Referência inválida');
  const end = new Date();
  const begin = new Date(end.getTime() - 24 * 60 * 60 * 1000);
  const query = new URLSearchParams({ begin_date: begin.toISOString(), end_date: end.toISOString(), external_reference: reference });
  let result;
  try {
    result = await fetch(`https://api.mercadopago.com/v1/orders?${query}`, {
      headers: { Authorization: `Bearer ${secret('MP_ACCESS_TOKEN')}` }, signal: AbortSignal.timeout(8000),
    });
  } catch { fail(502, 'Falha ao buscar Order no Mercado Pago'); }
  if (!result.ok) fail(502, 'Busca de Order indisponível');
  const payload = await result.json();
  const candidates = Array.isArray(payload?.results) ? payload.results :
    Array.isArray(payload?.elements) ? payload.elements : Array.isArray(payload?.data) ? payload.data : [];
  const matches = candidates.filter(order => order.external_reference === reference && /^[-_A-Za-z0-9]{1,80}$/.test(order.id));
  if (matches.length !== 1) fail(409, 'Order não localizada de modo inequívoco');
  const order = await getOrder(matches[0].id);
  return { order_id: order.id, reference: order.external_reference, country_code: order.country_code ?? null,
    currency: order.currency ?? null, currency_id: order.currency_id ?? null, total_amount: order.total_amount,
    status: order.status, status_detail: order.status_detail };
}

async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

const passengerCredit = makePassengerCreditService({ transaction, fail });

async function seed(data) {
  if (!validId(data?.user_id) || !Number.isSafeInteger(data.balance) || data.balance < 0) fail(400, 'Carteira inválida');
  return transaction(async (db) => {
    await db.query('INSERT INTO bubble_integrity.wallets(bubble_user_id,balance) VALUES ($1,$2) ON CONFLICT DO NOTHING', [data.user_id, data.balance]);
    const { rows } = await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1 FOR UPDATE', [data.user_id]);
    if (rows[0].balance !== data.balance) fail(409, 'Carteira existente com outro saldo');
    return { balance: rows[0].balance };
  });
}

async function wallet(userId) {
  if (!validId(userId)) fail(400, 'Usuário inválido');
  const { rows } = await pool.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1', [userId]);
  // New Bubble accounts have no entries yet. Reading zero does not create a
  // record; the first authenticated ledger entry creates the wallet.
  return { balance: rows[0]?.balance ?? 0 };
}

async function entry(data) {
  if (!validId(data?.user_id) || !/^[-_A-Za-z0-9:]{4,180}$/.test(data.operation_key || '')
      || data.operation_key.startsWith('mp:') || data.operation_key.startsWith('signup:welcome:')
      || !Number.isSafeInteger(data.delta)
      || data.delta === 0 || Math.abs(data.delta) > 500
      || !['publication', 'trip_refund', 'admin', 'bonus'].includes(data.kind)
      || (data.kind === 'publication' && data.delta >= 0)
      || (data.kind === 'trip_refund' && data.delta <= 0)
      || (data.kind === 'bonus' && data.delta <= 0)) fail(400, 'Lançamento inválido');
  return transaction(async (db) => {
    await db.query('INSERT INTO bubble_integrity.wallets(bubble_user_id,balance) VALUES($1,0) ON CONFLICT DO NOTHING', [data.user_id]);
    const locked = await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1 FOR UPDATE', [data.user_id]);
    const previous = await db.query('SELECT * FROM bubble_integrity.ledger WHERE operation_key=$1', [data.operation_key]);
    if (previous.rows.length) {
      const old = previous.rows[0];
      if (old.bubble_user_id !== data.user_id || old.delta !== data.delta || old.kind !== data.kind) fail(409, 'Chave usada por outra operação');
      // A retry may arrive after other entries. Return the current wallet
      // balance so a client never renders the historical balance_after.
      return { balance: locked.rows[0].balance, repeated: true };
    }
    const check = await db.query('SELECT restricted FROM bubble_integrity.wallets WHERE bubble_user_id=$1',[data.user_id]);
    if(check.rows[0].restricted && data.delta<0 && data.kind==='publication') fail(423,'Carteira restrita para revisão de pagamento');
    const balance = locked.rows[0].balance + data.delta;
    if (balance < 0) fail(402, 'Saldo insuficiente');
    await db.query('UPDATE bubble_integrity.wallets SET balance=$1 WHERE bubble_user_id=$2', [balance, data.user_id]);
    await db.query('INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind) VALUES($1,$2,$3,$4,$5)',
      [data.operation_key, data.user_id, data.delta, balance, data.kind]);
    return { balance, repeated: false };
  });
}

async function review(data) {
  if (!validId(data?.trip_id) || !validId(data.author_id) || !validId(data.subject_id)
      || data.author_id === data.subject_id || !Number.isInteger(data.stars) || data.stars < 1 || data.stars > 5
      || typeof data.comment !== 'string' || data.comment.length > 3000) fail(400, 'Avaliação inválida');
  return transaction(async (db) => {
    const inserted = await db.query(`INSERT INTO bubble_integrity.reviews
      (bubble_trip_id,bubble_author_id,bubble_subject_id,stars,comment)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(bubble_trip_id,bubble_author_id,bubble_subject_id) DO NOTHING RETURNING id`,
      [data.trip_id, data.author_id, data.subject_id, data.stars, data.comment]);
    if (inserted.rows.length) return { id: String(inserted.rows[0].id), created: true };
    const old = await db.query(`SELECT id,stars,comment FROM bubble_integrity.reviews
      WHERE bubble_trip_id=$1 AND bubble_author_id=$2 AND bubble_subject_id=$3`,
      [data.trip_id, data.author_id, data.subject_id]);
    if (old.rows[0].stars !== data.stars || old.rows[0].comment !== data.comment) fail(409, 'Avaliação já existe com outros dados');
    return { id: String(old.rows[0].id), created: false };
  });
}

async function summary(subjectId) {
  const { rows } = await pool.query('SELECT count(*)::integer AS count, round(avg(stars),2)::text AS average FROM bubble_integrity.reviews WHERE bubble_subject_id=$1', [subjectId]);
  return rows[0];
}

async function register(data, v2Quote) {
  if (!validId(data?.recarga_id) || !validId(data.order_id, 80) || !validId(data.reference, 64)
      || !validId(data.user_id) || !Number.isInteger(data.credits) || data.credits < 1 || data.credits > 500) fail(400, 'Recarga inválida');
  const expected = cents(data.amount_brl);
  if (expected <= 0n) fail(400, 'Valor da recarga inválido');
  const providerOrder = await getOrder(data.order_id);
  // Checkout Pro uses processing_mode=manual; direct Pix Orders use automatic.
  // Persist channel server-side, never trust a client-provided credit-card label.
  const checkoutChannel = providerOrder.processing_mode === 'manual' ? 'card' : 'pix';
  const expectedRow = { mp_order_id: data.order_id, external_reference: data.reference, amount_brl: data.amount_brl };
  if (!orderMatches(providerOrder, expectedRow)) fail(409, 'Order não corresponde à recarga');
  return transaction(async (db) => {
    // The Order references a wallet even while pending. Only Development
    // sandbox registrations may initialize a wallet without live migration.
    if (process.env.MP_LIVE_MODE === 'false' && data.order_id.startsWith('ORDTST')) {
      await db.query(`INSERT INTO bubble_integrity.wallets(bubble_user_id,balance)
        VALUES($1,0) ON CONFLICT(bubble_user_id) DO NOTHING`, [data.user_id]);
    } else {
      const wallet = await db.query('SELECT 1 FROM bubble_integrity.wallets WHERE bubble_user_id=$1', [data.user_id]);
      if (!wallet.rows.length) fail(409, 'Carteira ainda não migrada');
    }
    if (v2Quote) await insertV2Order(db, data, checkoutChannel, v2Quote);
    else await db.query(`INSERT INTO bubble_integrity.orders
      (bubble_recarga_id,mp_order_id,external_reference,bubble_user_id,amount_brl,credits,checkout_channel)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(bubble_recarga_id) DO NOTHING`,
      [data.recarga_id, data.order_id, data.reference, data.user_id,
        `${expected / 100n}.${String(expected % 100n).padStart(2, '0')}`, data.credits, checkoutChannel]);
    const { rows } = await db.query('SELECT * FROM bubble_integrity.orders WHERE bubble_recarga_id=$1', [data.recarga_id]);
    const old = rows[0];
    if (old.mp_order_id !== data.order_id || old.external_reference !== data.reference
        || old.bubble_user_id !== data.user_id || old.credits !== data.credits || cents(old.amount_brl) !== expected || old.checkout_channel !== checkoutChannel)
      fail(409, 'Recarga já vinculada a outros dados');
    if (v2Quote) {
      if (old.price_version !== v2Quote.priceVersion || old.price_pack_id !== v2Quote.packId)
        fail(409, 'Recarga já vinculada a outra política de preço');
      return { status: 'registered', state: old.state, recarga_id: data.recarga_id, ...checkoutQuoteResponse(v2Quote) };
    }
    return { state: old.state, recarga_id: data.recarga_id };
  });
}

const isExpiredOrder = order => (order?.status === 'canceled' || order?.status === 'failed')
  && order.status_detail === 'expired';

async function reconcile(id, previouslyFetchedOrder) {
  if (!/^[-_A-Za-z0-9]{1,80}$/.test(id)) fail(400, 'Order ID inválido');
  const found = await pool.query('SELECT 1 FROM bubble_integrity.orders WHERE mp_order_id=$1', [id]);
  if (!found.rows.length) fail(404, 'Order ainda não registrada');
  const providerOrder = previouslyFetchedOrder ?? await getOrder(id);
  if(isIncident(providerOrder)) return reconcileIncident(id,providerOrder);
  return transaction(async (db) => {
    const { rows } = await db.query('SELECT * FROM bubble_integrity.orders WHERE mp_order_id=$1 FOR UPDATE', [id]);
    const order = rows[0];
    if (!orderMatches(providerOrder, order)) fail(409, 'Divergência na Order; revisão necessária');
    if (order.state === 'reversed') return {status:'reversed'};
    if (order.state === 'credited') {
      // A later payment may already have moved the wallet. Return this order's
      // immutable ledger balance so Bubble can project its historical row.
      const entry = await db.query(
        'SELECT delta,balance_after FROM bubble_integrity.ledger WHERE operation_key=$1 AND bubble_user_id=$2',
        [`mp:order:${id}`, order.bubble_user_id]);
      if (entry.rows.length !== 1 || entry.rows[0].delta !== order.credits)
        fail(409, 'Lançamento da Order inconsistente');
      return { status: 'already_credited', balance: entry.rows[0].balance_after,
        balance_before: entry.rows[0].balance_after - entry.rows[0].delta };
    }
    if (isExpiredOrder(providerOrder)) {
      if (order.state === 'pending') {
        await db.query("UPDATE bubble_integrity.orders SET state='expired' WHERE mp_order_id=$1 AND state='pending'", [id]);
      }
      // Preserve Bubble's existing result contract. Expiry has no ledger,
      // credit, wallet, or projection side effects.
      return { status: 'not_accredited', order_state: 'expired',
        provider_status: providerOrder.status, provider_detail: providerOrder.status_detail };
    }
    if (!isAccredited(providerOrder, order.amount_brl)) return { status: 'not_accredited' };
    if (order.checkout_channel === 'card' && !['credit_card', 'debit_card'].includes(providerOrder.transactions?.payments?.[0]?.payment_method?.type))
      return { status: 'payment_method_mismatch' };
    const owner = await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1 FOR UPDATE', [order.bubble_user_id]);
    if (!owner.rows.length) fail(409, 'Carteira ainda não migrada');
    const newBalance = owner.rows[0].balance + order.credits;
    await db.query('UPDATE bubble_integrity.wallets SET balance=$1 WHERE bubble_user_id=$2', [newBalance, order.bubble_user_id]);
    await db.query(`INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind)
      VALUES($1,$2,$3,$4,'mercado_pago')`, [`mp:order:${id}`, order.bubble_user_id, order.credits, newBalance]);
    await db.query("UPDATE bubble_integrity.orders SET state='credited',credited_at=now() WHERE bubble_recarga_id=$1", [order.bubble_recarga_id]);
    return { status: 'credited', balance: newBalance, balance_before: owner.rows[0].balance };
  });
}


const isFinalReversal = order => order?.status === 'refunded' && order.status_detail === 'refunded'
  || order?.status === 'charged_back' && order.status_detail === 'reimbursed';
const isIncident = order => isFinalReversal(order)
  || order?.status === 'charged_back'
  || order?.status_detail === 'partially_refunded'
  || order?.status === 'refunded';

async function reconcileIncident(orderId, providerOrder) {
  return transaction(async db => {
    const result = await db.query('SELECT * FROM bubble_integrity.orders WHERE mp_order_id=$1 FOR UPDATE', [orderId]);
    if (!result.rows.length) fail(404, 'Order não registrada');
    const order = result.rows[0];
    if (!orderMatches(providerOrder, order)) fail(409, 'Divergência de Order; revisão necessária');
    if (order.state === 'reversed') return {status:'reversed',repeated:true};
    const final = isFinalReversal(providerOrder);
    const kind = providerOrder.status === 'charged_back' ? (final ? 'chargeback' : 'dispute')
      : providerOrder.status_detail === 'partially_refunded' ? 'partial_refund' : 'refund';
    await db.query("INSERT INTO bubble_integrity.payment_incidents(mp_order_id,incident_kind,provider_status,required_credits,description) VALUES($1,$2,$3,$4,$5) ON CONFLICT(mp_order_id) DO UPDATE SET incident_kind=EXCLUDED.incident_kind,provider_status=EXCLUDED.provider_status,updated_at=now()",
      [orderId,kind,providerOrder.status + ':' + providerOrder.status_detail,order.state === 'credited' ? order.credits : 0,'Incidente de pagamento validado com Mercado Pago; validar contestação e saldo.']);
    if(order.state !== 'credited') return {status:'no_credit_to_reverse',incident:kind};
    if(!final) {
      await db.query('UPDATE bubble_integrity.wallets SET restricted=true,restriction_reason=$2 WHERE bubble_user_id=$1',
        [order.bubble_user_id,'Incidente de pagamento: '+orderId]);
      return { status:'review_required', incident:kind, reversed_credits:0 };
    }
    const wallet = await db.query('SELECT balance,reserved_credits FROM bubble_integrity.wallets WHERE bubble_user_id=$1 FOR UPDATE', [order.bubble_user_id]);
    const debit = Math.min(Number(wallet.rows[0].balance)-Number(wallet.rows[0].reserved_credits),Number(order.credits));
    // Debit atomically only if the full original credit is still available.
    if (debit !== Number(order.credits)) {
      await db.query('UPDATE bubble_integrity.wallets SET restricted=true,restriction_reason=$2 WHERE bubble_user_id=$1',
        [order.bubble_user_id,'Reembolso confirmado sem saldo suficiente para reversão: '+orderId]);
      return { status:'review_required', incident:kind, required_credits:order.credits, available_credits:debit };
    }
    const newBalance = Number(wallet.rows[0].balance) - debit;
    await db.query('UPDATE bubble_integrity.wallets SET balance=$1,restricted=true,restriction_reason=$3 WHERE bubble_user_id=$2',
      [newBalance,order.bubble_user_id,'Reembolso ou chargeback: '+orderId]);
    await db.query("INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind) VALUES($1,$2,$3,$4,'payment_reversal') ON CONFLICT DO NOTHING",
      ['mp:reversal:'+orderId,order.bubble_user_id,-debit,newBalance]);
    await db.query("UPDATE bubble_integrity.orders SET state='reversed' WHERE mp_order_id=$1", [orderId]);
    await db.query("UPDATE bubble_integrity.payment_incidents SET status='reversed',reversed_credits=$2,updated_at=now() WHERE mp_order_id=$1",
      [orderId,debit]);
    return {status:'reversed', incident:kind, reversed_credits:debit, balance:newBalance};
  });
}

async function claimProjections(data) {
  if (process.env.BUBBLE_PROJECTION_DELIVERY_ENABLED === 'true') {
    fail(409, 'Fila gerenciada pelo consumidor agendado');
  }
  const limit = Number.isInteger(data?.limit) ? data.limit : 20;
  if(limit < 1 || limit > 50) fail(400,'Limite inválido');
  const token = randomUUID();
  return transaction(async db => {
    const {rows} = await db.query(`
      WITH due AS (
        SELECT projection_key FROM bubble_integrity.projection_outbox
        WHERE ((status='pending' AND next_attempt_at<=now())
          OR (status='leased' AND lease_until<now()))
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT $1
      )
      UPDATE bubble_integrity.projection_outbox p SET
        status='leased',claim_token=$2,lease_until=now()+interval '3 minutes',
        attempts=attempts+1,updated_at=now()
      FROM due WHERE p.projection_key=due.projection_key
      RETURNING p.projection_key,p.entity_kind,p.source_id,p.payload,p.claim_token,p.attempts`,
      [limit,token]);
    return {items:rows};
  });
}

function deliveryEnabled() {
  if (process.env.MP_LIVE_MODE !== 'false' ||
      process.env.BUBBLE_PROJECTION_DELIVERY_ENABLED !== 'true') {
    fail(503, 'Projeção automática Development desativada');
  }
  enabled();
}

const hashTicket = ticket => createHash('sha256').update(ticket).digest('hex');
const canaryOrderId = 'ORDTST01M9CCTKKV93ZXW3A4S1K7ZKVR';
const canaryRecargaId = '1796786177997x359680249670926340';
const canaryKey = `ledger:mp:order:${canaryOrderId}`;
const canaryClaimEmpty = { valid: false, projection_key: '', claim_token: '', ticket: '' };
const canaryEnabled = url => process.env.MP_LIVE_MODE === 'false'
  && url.origin === 'https://br-floral-shadow-bd22pz8o-caronexintegrity.compute.c-8.us-east-2.aws.neon.tech';

// Single deterministic slot for one Development Pix; an ACKed first order
// remains selected, so subsequent or neighboring orders cannot fall through.
const automaticPixSlot = `
  SELECT o.mp_order_id AS order_id, o.bubble_recarga_id AS recarga_id,
         'ledger:mp:order:'||o.mp_order_id AS projection_key
  FROM bubble_integrity.orders o
  WHERE o.bubble_user_id='1795757918207x400880083793573570'
    AND o.checkout_channel='pix' AND o.credits=10 AND o.amount_brl=50.00
    AND o.mp_order_id ~ '^ORDTST[A-Z0-9]{20,32}$'
    AND o.bubble_recarga_id ~ '^[0-9]{13}x[0-9]{10,24}$'
    AND split_part(o.bubble_recarga_id,'x',1) >= '1796788379649'
    AND split_part(o.bubble_recarga_id,'x',1) < '1796791979649'
  ORDER BY o.bubble_recarga_id
  LIMIT 1
`;
async function readAutomaticPixSlot() {
  return (await pool.query(automaticPixSlot)).rows[0];
}

async function claimCanary(data, url) {
  if (!canaryEnabled(url)) fail(503, 'Canário exclusivo do Development');
  if (data?.schema_only === true) return canaryClaimEmpty;
  if (![canaryRecargaId,'qa-next-pix'].includes(data?.recarga_id)) fail(400, 'Recarga não autorizada para o canário');
  const selected = data.recarga_id === 'qa-next-pix' ? await readAutomaticPixSlot()
    : { order_id:canaryOrderId, recarga_id:canaryRecargaId, projection_key:canaryKey };
  if (!selected) return canaryClaimEmpty;
  const ticket = randomUUID();
  const token = randomUUID();
  const { rows } = await pool.query(`
    WITH candidate AS (
      SELECT p.projection_key
      FROM bubble_integrity.projection_outbox p
      JOIN bubble_integrity.orders o ON o.mp_order_id=$1
      JOIN bubble_integrity.ledger l ON l.operation_key=p.source_id
      WHERE p.projection_key=$2 AND o.bubble_recarga_id=$3 AND o.state='credited'
        AND p.source_id='mp:order:'||o.mp_order_id AND p.entity_kind='ledger'
        AND l.kind='mercado_pago' AND l.bubble_user_id=o.bubble_user_id AND l.delta=o.credits
        AND p.payload->>'operation_key'=l.operation_key
        AND p.payload->>'recarga_id'=o.bubble_recarga_id
        AND p.payload->>'user_id'=o.bubble_user_id
        AND p.payload->>'kind'=l.kind
        AND p.payload->>'delta'=l.delta::text
        AND p.payload->>'balance_after'=l.balance_after::text
        AND p.attempts<15 AND (
          (p.status='pending' AND p.next_attempt_at<=now()) OR
          (p.status='leased' AND p.lease_until<now())
        )
      FOR UPDATE OF p SKIP LOCKED
    )
    UPDATE bubble_integrity.projection_outbox p
    SET status='leased',claim_token=$4,lease_until=now()+interval '3 minutes',
        delivery_ticket_hash=$5,delivery_redeemed_at=NULL,attempts=attempts+1,updated_at=now()
    FROM candidate c WHERE p.projection_key=c.projection_key
    RETURNING p.projection_key,p.claim_token
  `, [selected.order_id,selected.projection_key,selected.recarga_id,token,hashTicket(ticket)]);
  return rows.length ? { valid: true, projection_key: rows[0].projection_key, claim_token: rows[0].claim_token, ticket }
    : canaryClaimEmpty;
}

async function ackCanary(data, url) {
  if (!canaryEnabled(url)) fail(503, 'Canário exclusivo do Development');
  if (data?.schema_only === true) return { status: 'preview', repeated: false };
  if (!/^\d{10,20}x\d{10,24}$/.test(data?.bubble_thing_id ?? '') ||
      !/^ledger:mp:order:ORDTST[A-Z0-9]{20,32}$/.test(data?.projection_key ?? ''))
    fail(400, 'Confirmação inválida para o canário');
  if (data.projection_key !== canaryKey && data.projection_key !== (await readAutomaticPixSlot())?.projection_key)
    fail(400, 'Confirmação fora do canário');
  return finishProjection(data, true, { requireRedeemed: true });
}


const emptyDelivery = {
  valid: false, projection_key: '', entity_kind: '', kind: '', operation_key: '', payment_order_id: '',
  user_id: '', recarga_id: '', delta: 0, balance_after: 0, balance_before: 0,
  trip_id: '', author_id: '', subject_id: '', stars: 0, comment: '', bubble_key: '',
};

async function claimDelivery() {
  const deliveryTicket = randomUUID();
  const token = randomUUID();
  return transaction(async db => {
    await db.query(`
      UPDATE bubble_integrity.projection_outbox
      SET status='dead', claim_token=NULL, lease_until=NULL,
          delivery_ticket_hash=NULL, last_error='Limite de tentativas após expiração do lease',
          updated_at=now()
      WHERE status='leased' AND lease_until<now() AND attempts>=15
    `);
    const { rows } = await db.query(`
      WITH due AS (
        SELECT projection_key FROM bubble_integrity.projection_outbox
        WHERE attempts<15 AND (
          (status='pending' AND next_attempt_at<=now()) OR
          (status='leased' AND lease_until<now())
        )
        ORDER BY next_attempt_at, created_at, projection_key
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE bubble_integrity.projection_outbox p SET
        status='leased', claim_token=$1, lease_until=now()+interval '3 minutes',
        delivery_ticket_hash=$2, delivery_redeemed_at=NULL,
        attempts=attempts+1, updated_at=now()
      FROM due WHERE p.projection_key=due.projection_key
      RETURNING p.projection_key, p.claim_token
    `, [token, hashTicket(deliveryTicket)]);
    return rows[0] && { ...rows[0], delivery_ticket: deliveryTicket };
  });
}

async function redeemDelivery(data, url) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(data?.ticket ?? '')) {
    return emptyDelivery;
  }
  const general = process.env.MP_LIVE_MODE === 'false' &&
    process.env.BUBBLE_PROJECTION_DELIVERY_ENABLED === 'true';
  if (!general && !canaryEnabled(url)) fail(503, 'Projeção automática Development desativada');
  const { rows } = await pool.query(`
    UPDATE bubble_integrity.projection_outbox p
    SET delivery_redeemed_at=now(), updated_at=now()
    WHERE delivery_ticket_hash=$1 AND status='leased' AND lease_until>now()
      AND delivery_redeemed_at IS NULL AND ($2::boolean OR projection_key=$3
        OR projection_key=(SELECT s.projection_key FROM (${automaticPixSlot}) s))
    RETURNING projection_key, entity_kind, payload
  `, [hashTicket(data.ticket),general,canaryKey]);
  if (!rows.length) return emptyDelivery;
  const item = rows[0];
  const p = item.payload;
  const paymentOrderId = p.kind === 'mercado_pago' && typeof p.operation_key === 'string'
    ? /^mp:order:([-_A-Za-z0-9]{1,80})$/.exec(p.operation_key)?.[1] ?? ''
    : '';
  return {
    valid: true,
    projection_key: item.projection_key,
    entity_kind: item.entity_kind,
    kind: p.kind ?? '',
    operation_key: p.operation_key ?? '',
    payment_order_id: paymentOrderId,
    user_id: p.user_id ?? '',
    recarga_id: p.recarga_id ?? '',
    delta: p.delta ?? 0,
    balance_after: p.balance_after ?? 0,
    balance_before: (p.balance_after ?? 0) - (p.delta ?? 0),
    trip_id: p.trip_id ?? '',
    author_id: p.author_id ?? '',
    subject_id: p.subject_id ?? '',
    stars: p.stars ?? 0,
    comment: p.comment ?? '',
    bubble_key: p.bubble_key ?? '',
  };
}

async function projectionSweep() {
  deliveryEnabled();
  const counts = {};
  for (let i = 0; i < 8; i++) {
    const item = await claimDelivery();
    if (!item) break;
    const result = await deliverProjection(item, {
      redeemProof: async () => {
        const { rows } = await pool.query(`
          SELECT 1 FROM bubble_integrity.projection_outbox
          WHERE projection_key=$1 AND claim_token=$2 AND delivery_redeemed_at IS NOT NULL
        `, [item.projection_key, item.claim_token]);
        return rows.length === 1;
      },
      finish: (ok, value) => finishProjection({
        projection_key: item.projection_key,
        claim_token: item.claim_token,
        ...(ok ? { bubble_thing_id: value } : { error: value }),
      }, ok),
    });
    counts[result.status] = (counts[result.status] ?? 0) + 1;
  }
  console.info('caronex scheduled projection sweep', { counts });
  return { counts };
}

async function finishProjection(data, ok, { requireRedeemed = false } = {}) {
  if (!validId(data?.projection_key,240) || !validId(data?.claim_token,120)) fail(400,'Confirmação inválida');
  return transaction(async db => {
    const {rows}=await db.query('SELECT * FROM bubble_integrity.projection_outbox WHERE projection_key=$1 FOR UPDATE',[data.projection_key]);
    if(!rows.length) fail(404,'Projeção inexistente');
    const item=rows[0];
    if (item.status === 'acked') {
      if (ok && data.bubble_thing_id !== item.bubble_thing_id)
        fail(409, 'Projeção já confirmada para outro registro do Bubble');
      return { status: 'acked', repeated: true };
    }
    if(item.status!=='leased' || item.claim_token!==data.claim_token || item.lease_until<new Date())
      fail(409,'Lease expirado ou pertencente a outra tentativa');
    if(ok) {
      if (requireRedeemed && !item.delivery_redeemed_at)
        fail(409, 'Ticket do canário ainda não resgatado');
      if(!validId(data.bubble_thing_id,120)) fail(400,'Registro do Bubble obrigatório');
      await db.query("UPDATE bubble_integrity.projection_outbox SET status='acked', bubble_thing_id=$2,acked_at=now(),claim_token=NULL,lease_until=NULL,delivery_ticket_hash=NULL,last_error=NULL,updated_at=now() WHERE projection_key=$1",
        [data.projection_key,data.bubble_thing_id]);
      return {status:'acked'};
    }
    const reason=String(data.error||'Falha de projeção').slice(0,500);
    const delay=Math.min(3600,Math.pow(2,Math.min(10,item.attempts))*15);
    await db.query("UPDATE bubble_integrity.projection_outbox SET status=CASE WHEN attempts>=15 THEN 'dead' ELSE 'pending' END,next_attempt_at=now()+($2::int*interval '1 second'),claim_token=NULL,lease_until=NULL,delivery_ticket_hash=NULL,last_error=$3,updated_at=now() WHERE projection_key=$1",
      [data.projection_key,delay,reason]);
    return {status:item.attempts>=15?'dead':'pending',retry_after_seconds:delay};
  });
}
async function projectionStatus(key){
  if (!validId(key,240)) fail(400,'Chave inválida');
  const {rows}=await pool.query('SELECT projection_key,status,attempts,bubble_thing_id,last_error,next_attempt_at FROM bubble_integrity.projection_outbox WHERE projection_key=$1',[key]);
  return rows[0]??{status:'not_found'};
}
const providerLabel = value => typeof value === 'string' && /^[a-z0-9_]{1,80}$/.test(value) ? value : null;

async function paymentReview(id, { withProviderState = false } = {}) {
  const order = await getOrder(id);
  const outcome = isIncident(order) ? await reconcileIncident(id,order) : await reconcile(id,order);
  if (!withProviderState || outcome.status !== 'not_accredited') return outcome;
  return {
    ...outcome,
    provider_status: providerLabel(order.status),
    provider_detail: providerLabel(order.status_detail),
  };
}
async function paymentSweep(data, { sandboxOnly = false } = {}) {
  const limit=Number.isInteger(data?.limit)?data.limit:10;
  if(limit<1||limit>30)fail(400,'Limite inválido');
  const {rows}=await pool.query(`
    WITH due AS (SELECT mp_order_id FROM bubble_integrity.payment_checks
      WHERE next_attempt_at<=now() AND (NOT $2::boolean OR left(mp_order_id, 6) = 'ORDTST')
      ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT $1)
    UPDATE bubble_integrity.payment_checks p SET attempts=attempts+1,
      next_attempt_at=now()+interval '10 minutes'
    FROM due WHERE p.mp_order_id=due.mp_order_id RETURNING p.mp_order_id`,[limit,sandboxOnly]);
  const result=[];
  for(const row of rows){
    try{
      const outcome=await paymentReview(row.mp_order_id, { withProviderState: true });
      const providerState = outcome.provider_status && outcome.provider_detail
        ? `${outcome.provider_status}:${outcome.provider_detail}` : outcome.status;
      await pool.query("UPDATE bubble_integrity.payment_checks SET attempts=0,last_checked_at=now(),last_error=NULL,last_provider_status=$2,next_attempt_at=now()+interval '4 hours' WHERE mp_order_id=$1",
        [row.mp_order_id,providerState]);
      result.push({order_id:row.mp_order_id,status:outcome.status});
    }catch(error){
      await pool.query("UPDATE bubble_integrity.payment_checks SET last_error=$2,next_attempt_at=now()+(LEAST(1440,POWER(2,LEAST(attempts,10))::int*5)*interval '1 minute') WHERE mp_order_id=$1",
        [row.mp_order_id,String(error.message||error).slice(0,250)]);
      result.push({order_id:row.mp_order_id,status:'retry_scheduled'});
    }
  }
  return {processed:result.length,results:result};
}

async function auditPendingSandbox() {
  if (process.env.MP_LIVE_MODE !== 'false') fail(503, 'Consulta exclusiva do sandbox');
  const { rows } = await pool.query(`
    SELECT mp_order_id, external_reference, amount_brl, checkout_channel
    FROM bubble_integrity.orders
    WHERE state='pending' AND left(mp_order_id, 6)='ORDTST'
    ORDER BY mp_order_id LIMIT 25
  `);
  const results = await Promise.all(rows.map(async row => {
    const key = { order_id: row.mp_order_id, channel: row.checkout_channel };
    try {
      const order = await getOrder(row.mp_order_id);
      if (!orderMatches(order, row)) return { ...key, result: 'provider_mismatch' };
      return {
        ...key,
        result: 'verified',
        provider_status: providerLabel(order.status),
        provider_detail: providerLabel(order.status_detail),
        payments: Array.isArray(order.transactions?.payments)
          ? order.transactions.payments.slice(0, 8).map(p => ({
              status: providerLabel(p.status), detail: providerLabel(p.status_detail),
            }))
          : [],
      };
    } catch (error) {
      return { ...key, result: error?.status === 409 ? 'provider_mismatch' : 'provider_unavailable' };
    }
  }));
  return { results };
}

function verifySignature(signature, requestId, dataId) {
  if (!signature || !requestId || !dataId) return false;
  const values = {};
  for (const pair of signature.split(',')) {
    const match = /^\s*(ts|v1)=([^=,\s]+)\s*$/.exec(pair);
    if (!match || Object.hasOwn(values, match[1])) return false;
    values[match[1]] = match[2];
  }
  if (!/^\d{1,16}$/.test(values.ts || '') || !/^[0-9a-fA-F]{64}$/.test(values.v1 || '')) return false;
  const manifest = `id:${dataId};request-id:${requestId};ts:${values.ts};`;
  const expected = createHmac('sha256', secret('MP_WEBHOOK_SECRET')).update(manifest).digest('hex');
  return compare(values.v1.toLowerCase(), expected);
}

async function webhook(request, url) {
  const ids = url.searchParams.getAll('data.id');
  if (ids.length !== 1 || !/^[-_A-Za-z0-9]{1,80}$/.test(ids[0])
      || !verifySignature(request.headers.get('x-signature'), request.headers.get('x-request-id'), ids[0]))
    fail(401, 'Assinatura inválida');
  const event = await body(request);
  const configuredMode = process.env.MP_LIVE_MODE;
  if (!['true', 'false'].includes(configuredMode)) fail(503, 'Modo do Mercado Pago não configurado');
  if (event?.type !== 'order' || event.data?.id !== ids[0]
      || event.live_mode !== (configuredMode === 'true')) fail(400, 'Notificação inconsistente');
  return paymentReview(ids[0]);
}

const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export const internals = { cents, orderMatches, isAccredited, verifySignature };

export default {
  async fetch(request) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === '/health' && request.method === 'GET') {
        const walletReady = Boolean(process.env.DATABASE_URL && process.env.BUBBLE_INTEGRATION_KEY && process.env.INTEGRITY_WRITES_ENABLED === 'true');
        const paymentsReady = walletReady && Boolean(process.env.MP_ACCESS_TOKEN && process.env.MP_WEBHOOK_SECRET
          && ['true', 'false'].includes(process.env.MP_LIVE_MODE));
        return response({ wallet_ready: walletReady, payments_ready: paymentsReady });
      }
      if (path === '/webhooks/mercadopago/orders' && request.method === 'POST') {
        enabled();
        return response(await webhook(request, url));
      }
      if (path === '/triggers/development/payment-sweep' && request.method === 'POST') {
        if (!request.headers.has('x-neon-trigger-invocation-id')) fail(401, 'Agendamento não autorizado');
        const delivery = parseTriggerDelivery({ headers: request.headers, body: await body(request) });
        if (!delivery.ok || delivery.invocation.type !== 'schedule' ||
            delivery.invocation.trigger.name !== 'caronex-dev-payment-sweep')
          fail(401, 'Agendamento não autorizado');
        if (process.env.MP_LIVE_MODE !== 'false') fail(503, 'Agendamento exclusivo do sandbox');
        enabled();
        const sweep = await paymentSweep({ limit: 10 }, { sandboxOnly: true });
        const counts = {};
        for (const item of sweep.results) counts[item.status] = (counts[item.status] ?? 0) + 1;
        console.info('caronex scheduled payment sweep', {
          invocation_id: delivery.invocation.invocationId, processed: sweep.processed, counts,
        });
        return response({ processed: sweep.processed, counts });
      }
      if (path === '/triggers/development/projection-sweep' && request.method === 'POST') {
        if (!request.headers.has('x-neon-trigger-invocation-id')) fail(401, 'Agendamento não autorizado');
        const delivery = parseTriggerDelivery({ headers: request.headers, body: await body(request) });
        if (!delivery.ok || delivery.invocation.type !== 'schedule' ||
            delivery.invocation.trigger.name !== 'caronex-dev-projection-sweep') {
          fail(401, 'Agendamento não autorizado');
        }
        return response(await projectionSweep());
      }
      if (!path.startsWith('/internal/')) fail(404, 'Não encontrado');
      authenticate(request);
      if (request.method === 'POST' && /^\/internal\/signup-welcome\/(?:record|grant)$/.test(path)) {
        if (!canaryEnabled(url)) fail(503, 'Bônus em homologação exclusiva do Development');
        const operation = path.split('/').at(-1);
        const input = parseSignupWelcomeRequest(operation, await body(request));
        if (!input) fail(400, 'Prova de cadastro ou prévia inválida');
        if (input.preview) {
          const shape = { status: 'preview', repeated: false };
          return response(operation === 'record' ? shape : {
            ...shape, credits: 0, balance_before: 0, balance_after: 0, operation_key: 'schema-preview',
          });
        }
        enabled();
        if (process.env.SIGNUP_WELCOME_BONUS_ENABLED !== 'true') fail(503, 'Bônus de cadastro desativado neste ambiente');
        return response(await (operation === 'record' ? recordTrustedSignup : grantWelcomeCredits)(pool, input.args));
      }
      if (request.method === 'POST' && /^\/internal\/orders\/(?:quote-v2|register-v2)$/.test(path)) {
        if (!canaryEnabled(url)) fail(503, 'Recarga v2 em homologação exclusiva do Development');
        const operation = path.endsWith('/quote-v2') ? 'quote' : 'register';
        const input = parseCheckoutV2Request(operation, await body(request));
        if (input.error === 'mismatch') fail(409, 'Valor ou créditos divergem da cotação v2');
        if (input.error) fail(400, 'Seleção ou registro v2 inválido');
        if (input.preview) return response(checkoutPreviewResponse(operation));
        enabled();
        if (process.env.ECONOMY_V2_ORDER_ENABLED !== 'true') fail(503, 'Recarga v2 desativada neste ambiente');
        if (operation === 'quote') return response({ status: 'quoted', ...checkoutQuoteResponse(input.quote) });
        return response(await register(input.order, input.quote));
      }
      // Authenticated reads remain available during a paused cutover; only
      // mutations depend on the write-enable switch.
      if (request.method !== 'GET') enabled();
      if (request.method === 'POST' && /^\/internal\/passenger-credit\/(?:reserve|capture|release|wallet)$/.test(path)) {
        if (!canaryEnabled(url)) fail(503, 'Reserva exclusiva do Development');
        const data = await body(request);
        if (data?.schema_only === true) {
          const previewText = new Set(['actor_id','passenger_id','event_id','expires_at','reason']);
          const previewNull = new Set(['source','connection','origin']);
          if (Object.entries(data).some(([field,value]) => field !== 'schema_only'
              && !(previewText.has(field) && value === 'schema-preview')
              && !(previewNull.has(field) && value === null)))
            fail(400, 'Prévia deve conter somente parâmetros sentinela');
          return response({reservation_id:'',state:'preview',event_state:'preview',
            balance:0,reserved_credits:0,available_credits:0,repeated:false,
            settlement_created:false,released:false,connection_cancelled:false});
        }
        if (process.env.PASSENGER_CREDIT_RESERVATION_ENABLED !== 'true')
          fail(503, 'Reserva de créditos desativada neste ambiente');
        return response(await passengerCredit(path.split('/').at(-1),data));
      }
      if (path === '/internal/projections/claim' && request.method === 'POST') return response(await claimProjections(await body(request)));
      if (path === '/internal/projections/ack' && request.method === 'POST') return response(await finishProjection(await body(request),true));
      if (path === '/internal/projections/nack' && request.method === 'POST') return response(await finishProjection(await body(request),false));
      if (path === '/internal/projections/canary/claim' && request.method === 'POST') return response(await claimCanary(await body(request), url));
      if (path === '/internal/projections/canary/ack' && request.method === 'POST') return response(await ackCanary(await body(request), url));
      if (path === '/internal/projections/redeem' && request.method === 'POST') return response(await redeemDelivery(await body(request), url));
      if (path === '/internal/payments/sweep' && request.method === 'POST') return response(await paymentSweep(await body(request)));
      if (path === '/internal/wallets/seed' && request.method === 'POST') return response(await seed(await body(request)));
      // The authenticated Bubble backend derives every field from server-side
      // records (ownership, route, consent, capacity and administrator tariff).
      // SQL reserves groups before opening chats, then debits only at conversion.
      if (path === '/internal/group-packages/contract' && request.method === 'POST') {
        if (process.env.MP_LIVE_MODE !== 'false') fail(503, 'Pacotes em homologação exclusiva do Development');
        const data = await body(request);
        const blank = { status:'rejected', repeated:false, trip_id:'', credits:0,
          seats:0, balance_before:0, balance_after:0, ledger_key:'', error:'' };
        if (data?.mode === 'schema_probe') {
          return response({...blank,status:'schema_probe',trip_id:'schema_probe',ledger_key:'schema_probe'});
        }
        const queries = {
          reserve:'SELECT bubble_integrity.reserve_group_package($1::jsonb) AS result',
          contract:'SELECT bubble_integrity.contract_confirmed_group_package($1::jsonb) AS result',
          release:'SELECT bubble_integrity.release_group_package($1::jsonb) AS result'
        };
        if (!Object.hasOwn(queries,data?.mode)) fail(400,'Modo de contratação inválido');
        try {
          const result = await pool.query(queries[data.mode], [JSON.stringify(data)]);
          return response({...blank,...result.rows[0].result});
        } catch (error) {
          // No write is committed on conflict or validation failure.
          if (['22023','22P02','22007','22008','23505','23503'].includes(error?.code)) {
            return response({...blank,trip_id:typeof data?.trip_id==='string'?data.trip_id:'',
              error:error.code==='23505'?'Pacote já reservado ou contratado; atualize os dados.':'Dados, confirmações, capacidade ou saldo inválidos.'});
          }
          throw error;
        }
      }
      if (path === '/internal/wallets/entry' && request.method === 'POST') return response(await entry(await body(request)));
      if (path === '/internal/reviews' && request.method === 'POST') return response(await review(await body(request)));
      if (path === '/internal/orders' && request.method === 'POST') return response(await register(await body(request)));
      let match;
      if (request.method === 'GET' && (match = /^\/internal\/projections\/([^/]+)\/status$/.exec(path))) return response(await projectionStatus(decodeURIComponent(match[1])));
      if (request.method === 'GET' && (match = /^\/internal\/wallets\/([^/]+)$/.exec(path)))
        return response(await wallet(decodeURIComponent(match[1])));
      if (request.method === 'GET' && (match = /^\/internal\/reviews\/([^/]+)\/summary$/.exec(path)))
        return response(await summary(decodeURIComponent(match[1])));
      if (request.method === 'POST' && (match = /^\/internal\/orders\/([^/]+)\/reconcile$/.exec(path)))
        return response(await reconcile(decodeURIComponent(match[1])));
      if (path === '/internal/orders/find' && request.method === 'GET')
        return response(await findOrderByReference(url.searchParams.get('reference')));
      if (path === '/internal/payments/pending-sandbox-audit' && request.method === 'GET')
        return response(await auditPendingSandbox());
      fail(404, 'Não encontrado');
    } catch (error) {
      if (error instanceof HttpError) return response({ error: error.message }, error.status);
      if (error?.code === '23505') return response({ error: 'Registro já existente para outra chave' }, 409);
      if (error?.code === '23514' && error.constraint === 'wallets_reserved_credits_check')
        return response({ error: 'Saldo disponível insuficiente' }, 402);
      console.error('integrity request failed', { code: error?.code, name: error?.name });
      return response({ error: 'Erro interno' }, 500);
    }
  },
};
