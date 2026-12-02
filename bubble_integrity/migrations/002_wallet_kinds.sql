-- Apply to the isolated Development branch after removing disposable test rows.
-- The original deployed schema accepted contact/refund; Bubble now charges
-- publication and supports trip refunds, admin adjustments and test bonuses.
ALTER TABLE bubble_integrity.ledger DROP CONSTRAINT IF EXISTS ledger_kind_check;
ALTER TABLE bubble_integrity.ledger ADD CONSTRAINT ledger_kind_check
  CHECK (kind IN ('publication', 'trip_refund', 'admin', 'bonus', 'mercado_pago'));
