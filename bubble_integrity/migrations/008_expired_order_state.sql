BEGIN;
-- Run before deploying the handler that can persist terminal expiry.
-- Does not reclassify historic rows without a fresh verified provider response.
ALTER TABLE bubble_integrity.orders
  DROP CONSTRAINT IF EXISTS orders_state_check,
  ADD CONSTRAINT orders_state_check CHECK (state IN ('pending','credited','reversed','expired'));
COMMIT;
