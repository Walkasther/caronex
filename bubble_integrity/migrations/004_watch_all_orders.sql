-- Every new Mercado Pago Order must be inspected even if webhooks are missed.
CREATE OR REPLACE FUNCTION bubble_integrity.enqueue_payment_check() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO bubble_integrity.payment_checks(mp_order_id,next_attempt_at)
  VALUES (NEW.mp_order_id,now())
  ON CONFLICT(mp_order_id) DO NOTHING;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS enqueue_payment_check ON bubble_integrity.orders;
CREATE TRIGGER enqueue_payment_check
AFTER INSERT ON bubble_integrity.orders
FOR EACH ROW EXECUTE FUNCTION bubble_integrity.enqueue_payment_check();

INSERT INTO bubble_integrity.payment_checks(mp_order_id)
SELECT mp_order_id FROM bubble_integrity.orders
ON CONFLICT(mp_order_id) DO NOTHING;
