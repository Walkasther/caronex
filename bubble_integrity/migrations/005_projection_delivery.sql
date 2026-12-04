ALTER TABLE bubble_integrity.projection_outbox
  ADD COLUMN IF NOT EXISTS delivery_ticket_hash text,
  ADD COLUMN IF NOT EXISTS delivery_redeemed_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS projection_delivery_ticket_idx
  ON bubble_integrity.projection_outbox (delivery_ticket_hash)
  WHERE delivery_ticket_hash IS NOT NULL;
