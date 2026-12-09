/** Credit economy v2. Pure policy only: callers still own authorization and atomic persistence. */
export const CREDIT_CENTS = 25;
export const LEGACY_CREDIT_CENTS = 100;
export const SIGNUP_BONUS_CREDITS = 40;
export const MIN_CUSTOM_CREDITS = 101;

// Existing register() and driver accounting operations cap each operation at 500 credits.
// Raising these limits requires a coordinated change in the actual financial writers.
export const MAX_ORDER_CREDITS = 500;
export const MAX_DRIVER_OPERATION_CREDITS = 500;

export const FIXED_PACKS = Object.freeze({
  'brl-1': 4,
  'brl-5': 20,
  'brl-10': 40,
  'brl-25': 100,
});

export function quoteCreditPurchase(packId, customCredits) {
  let credits;
  if (packId === 'custom') {
    if (!Number.isSafeInteger(customCredits) ||
        customCredits < MIN_CUSTOM_CREDITS || customCredits > MAX_ORDER_CREDITS) {
      throw new RangeError('Quantidade personalizada fora dos limites');
    }
    credits = customCredits;
  } else {
    if (typeof packId !== 'string' || !Object.hasOwn(FIXED_PACKS, packId)) {
      throw new RangeError('Pacote inválido');
    }
    if (customCredits !== undefined) throw new RangeError('Pacote fixo não aceita quantidade');
    credits = FIXED_PACKS[packId];
  }
  const amountCents = credits * CREDIT_CENTS;
  const amountBrl = `${Math.floor(amountCents / 100)}.${String(amountCents % 100).padStart(2, '0')}`;
  return Object.freeze({ priceVersion: 2, packId, credits, amountCents, amountBrl });
}

export function scaleLegacyDriverCost(oldCredits) {
  if (!Number.isSafeInteger(oldCredits) || oldCredits < 0) {
    throw new RangeError('Tarifa antiga inválida');
  }
  const factor = LEGACY_CREDIT_CENTS / CREDIT_CENTS;
  if (oldCredits > Math.floor(MAX_DRIVER_OPERATION_CREDITS / factor)) {
    throw new RangeError('Tarifa convertida excede o limite do lançamento');
  }
  return oldCredits * factor;
}

// Canonical key intentionally has no policy version: one welcome grant per account,
// even if the bonus amount changes later. This only proposes a ledger entry;
// the backend must certify new signup and persist the key atomically.
export function signupBonusEntry(userId) {
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(userId)) {
    throw new TypeError('Identificador de usuário inválido');
  }
  return Object.freeze({
    user_id: userId,
    operation_key: `signup:welcome:${userId}`,
    delta: SIGNUP_BONUS_CREDITS,
    kind: 'bonus',
  });
}
