-- Checkout Pro (web) uses a hosted credit-card payment; never store PAN, CVV or expiry in Bubble/Neon.
ALTER TABLE bubble_integrity.orders ADD COLUMN IF NOT EXISTS checkout_channel text NOT NULL DEFAULT 'pix';
ALTER TABLE bubble_integrity.orders DROP CONSTRAINT IF EXISTS orders_checkout_channel_check;
ALTER TABLE bubble_integrity.orders ADD CONSTRAINT orders_checkout_channel_check CHECK (checkout_channel IN ('pix','card'));
