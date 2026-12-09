-- Add explicit immutable provenance for new v2 orders. Nothing updates existing orders.
ALTER TABLE bubble_integrity.orders
  ADD COLUMN IF NOT EXISTS price_version integer,
  ADD COLUMN IF NOT EXISTS price_pack_id text;

DO $body$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'bubble_integrity.orders'::regclass
      AND conname = 'orders_economy_v2_snapshot'
  ) THEN
    ALTER TABLE bubble_integrity.orders ADD CONSTRAINT orders_economy_v2_snapshot CHECK (
      (price_version IS NULL AND price_pack_id IS NULL)
      OR (
        price_version IS NOT DISTINCT FROM 2
        AND price_pack_id IS NOT NULL
        AND (amount_brl * 100) = (credits::bigint * 25)
        AND CASE price_pack_id
          WHEN 'brl-1' THEN credits = 4
          WHEN 'brl-5' THEN credits = 20
          WHEN 'brl-10' THEN credits = 40
          WHEN 'brl-25' THEN credits = 100
          WHEN 'custom' THEN credits BETWEEN 101 AND 500
          ELSE false
        END
      )
    );
  END IF;
END
$body$;
