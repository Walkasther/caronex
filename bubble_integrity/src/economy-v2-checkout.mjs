import { quoteCreditPurchase } from './economy-v2.mjs';

const quoteKeys = ['price_version', 'pack_id'];
const orderKeys = [...quoteKeys, 'recarga_id', 'order_id', 'reference', 'user_id', 'credits', 'amount_brl'];
const numberKeys = new Set(['price_version', 'custom_credits', 'credits']);
const allowedSandboxOrder = /^ORDTST[A-Z0-9]{12,74}$/;
const own = (object, key) => Object.hasOwn(object, key);

function validKeys(data, keys) {
  const expected = [...keys];
  if (own(data, 'schema_only')) expected.push('schema_only');
  if (own(data, 'custom_credits')) expected.push('custom_credits');
  return Object.keys(data).length === expected.length && expected.every(key => own(data, key));
}

export function checkoutQuoteResponse(quote) {
  return {
    price_version: quote.priceVersion, pack_id: quote.packId, credits: quote.credits,
    amount_cents: quote.amountCents, amount_brl: quote.amountBrl,
  };
}

export function checkoutPreviewResponse(operation) {
  const preview = { status: 'preview', price_version: 2, pack_id: 'schema-preview',
    credits: 0, amount_cents: 0, amount_brl: '0.00' };
  return operation === 'quote' ? preview : { ...preview, state: 'preview', recarga_id: 'schema-preview' };
}

/** Trusted Bubble sends a package selection before order creation and its immutable quote for registration. */
export function parseCheckoutV2Request(operation, data) {
  const keys = operation === 'quote' ? quoteKeys : operation === 'register' ? orderKeys : null;
  if (!keys || !data || typeof data !== 'object' || Array.isArray(data)) return { error: 'invalid' };
  if (data.schema_only === true) {
    if (Object.keys(data).length === 1 || (
      validKeys(data, keys) && Object.keys(data).filter(key => key !== 'schema_only')
        .every(key => data[key] === (numberKeys.has(key) ? 0 : 'schema-preview'))
    )) return { preview: true };
    return { error: 'invalid' };
  }
  if ((own(data, 'schema_only') && data.schema_only !== false) ||
      !validKeys(data, keys) || data.price_version !== 2 ||
      (data.pack_id !== 'custom' && own(data, 'custom_credits'))) return { error: 'invalid' };

  let quote;
  try {
    quote = quoteCreditPurchase(data.pack_id, data.custom_credits);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { error: 'invalid' };
  }
  if (operation === 'quote') return { quote };
  if (!Number.isSafeInteger(data.credits) ||
      data.credits !== quote.credits || data.amount_brl !== quote.amountBrl) return { error: 'mismatch' };
  if (typeof data.order_id !== 'string' || !allowedSandboxOrder.test(data.order_id)) return { error: 'invalid' };

  // Send only the existing registration DTO; pass the validated metadata separately.
  return { quote, order: {
    recarga_id: data.recarga_id, order_id: data.order_id, reference: data.reference,
    user_id: data.user_id, credits: quote.credits, amount_brl: quote.amountBrl,
  } };
}

export async function insertV2Order(db, data, checkoutChannel, quote) {
  await db.query(`INSERT INTO bubble_integrity.orders
    (bubble_recarga_id,mp_order_id,external_reference,bubble_user_id,amount_brl,credits,checkout_channel,price_version,price_pack_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(bubble_recarga_id) DO NOTHING`,
  [data.recarga_id, data.order_id, data.reference, data.user_id,
    quote.amountBrl, quote.credits, checkoutChannel, quote.priceVersion, quote.packId]);
}
