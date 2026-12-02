import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { attachDatabasePool } from '@neon/functions';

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
      || data.operation_key.startsWith('mp:') || !Number.isSafeInteger(data.delta)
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

async function register(data) {
  if (!validId(data?.recarga_id) || !validId(data.order_id, 80) || !validId(data.reference, 64)
      || !validId(data.user_id) || !Number.isInteger(data.credits) || data.credits < 1 || data.credits > 500) fail(400, 'Recarga inválida');
  const expected = cents(data.amount_brl);
  if (expected <= 0n) fail(400, 'Valor da recarga inválido');
  const providerOrder = await getOrder(data.order_id);
  const expectedRow = { mp_order_id: data.order_id, external_reference: data.reference, amount_brl: data.amount_brl };
  if (!orderMatches(providerOrder, expectedRow)) fail(409, 'Order não corresponde à recarga');
  return transaction(async (db) => {
    await db.query(`INSERT INTO bubble_integrity.orders
      (bubble_recarga_id,mp_order_id,external_reference,bubble_user_id,amount_brl,credits)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(bubble_recarga_id) DO NOTHING`,
      [data.recarga_id, data.order_id, data.reference, data.user_id,
        `${expected / 100n}.${String(expected % 100n).padStart(2, '0')}`, data.credits]);
    const { rows } = await db.query('SELECT * FROM bubble_integrity.orders WHERE bubble_recarga_id=$1', [data.recarga_id]);
    const old = rows[0];
    if (old.mp_order_id !== data.order_id || old.external_reference !== data.reference
        || old.bubble_user_id !== data.user_id || old.credits !== data.credits || cents(old.amount_brl) !== expected)
      fail(409, 'Recarga já vinculada a outros dados');
    return { state: old.state, recarga_id: data.recarga_id };
  });
}

async function reconcile(id) {
  if (!/^[-_A-Za-z0-9]{1,80}$/.test(id)) fail(400, 'Order ID inválido');
  const found = await pool.query('SELECT 1 FROM bubble_integrity.orders WHERE mp_order_id=$1', [id]);
  if (!found.rows.length) fail(404, 'Order ainda não registrada');
  const providerOrder = await getOrder(id);
  return transaction(async (db) => {
    const { rows } = await db.query('SELECT * FROM bubble_integrity.orders WHERE mp_order_id=$1 FOR UPDATE', [id]);
    const order = rows[0];
    if (!orderMatches(providerOrder, order)) fail(409, 'Divergência na Order; revisão necessária');
    if (order.state === 'credited') return { status: 'already_credited' };
    if (!isAccredited(providerOrder, order.amount_brl)) return { status: 'not_accredited' };
    const owner = await db.query('SELECT balance FROM bubble_integrity.wallets WHERE bubble_user_id=$1 FOR UPDATE', [order.bubble_user_id]);
    if (!owner.rows.length) fail(409, 'Carteira ainda não migrada');
    const newBalance = owner.rows[0].balance + order.credits;
    await db.query('UPDATE bubble_integrity.wallets SET balance=$1 WHERE bubble_user_id=$2', [newBalance, order.bubble_user_id]);
    await db.query(`INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind)
      VALUES($1,$2,$3,$4,'mercado_pago')`, [`mp:order:${id}`, order.bubble_user_id, order.credits, newBalance]);
    await db.query("UPDATE bubble_integrity.orders SET state='credited',credited_at=now() WHERE bubble_recarga_id=$1", [order.bubble_recarga_id]);
    return { status: 'credited', balance: newBalance };
  });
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
  return reconcile(ids[0]);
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
      if (!path.startsWith('/internal/')) fail(404, 'Não encontrado');
      authenticate(request);
      // Authenticated reads remain available during a paused cutover; only
      // mutations depend on the write-enable switch.
      if (request.method !== 'GET') enabled();
      if (path === '/internal/wallets/seed' && request.method === 'POST') return response(await seed(await body(request)));
      if (path === '/internal/wallets/entry' && request.method === 'POST') return response(await entry(await body(request)));
      if (path === '/internal/reviews' && request.method === 'POST') return response(await review(await body(request)));
      if (path === '/internal/orders' && request.method === 'POST') return response(await register(await body(request)));
      let match;
      if (request.method === 'GET' && (match = /^\/internal\/wallets\/([^/]+)$/.exec(path)))
        return response(await wallet(decodeURIComponent(match[1])));
      if (request.method === 'GET' && (match = /^\/internal\/reviews\/([^/]+)\/summary$/.exec(path)))
        return response(await summary(decodeURIComponent(match[1])));
      if (request.method === 'POST' && (match = /^\/internal\/orders\/([^/]+)\/reconcile$/.exec(path)))
        return response(await reconcile(decodeURIComponent(match[1])));
      if (path === '/internal/orders/find' && request.method === 'GET')
        return response(await findOrderByReference(url.searchParams.get('reference')));
      fail(404, 'Não encontrado');
    } catch (error) {
      if (error instanceof HttpError) return response({ error: error.message }, error.status);
      if (error?.code === '23505') return response({ error: 'Registro já existente para outra chave' }, 409);
      console.error('integrity request failed', { code: error?.code, name: error?.name });
      return response({ error: 'Erro interno' }, 500);
    }
  },
};
