-- Apply only on Neon dev-bubble-integrity. New triggers affect new writes only.
-- No backfill of legacy QA ledger/reviews to avoid reprojecting historical entries.
ALTER TABLE bubble_integrity.wallets ADD COLUMN IF NOT EXISTS restricted boolean NOT NULL DEFAULT false;

ALTER TABLE bubble_integrity.wallets ADD COLUMN IF NOT EXISTS restriction_reason text;

ALTER TABLE bubble_integrity.ledger DROP CONSTRAINT IF EXISTS ledger_kind_check;

ALTER TABLE bubble_integrity.ledger ADD CONSTRAINT ledger_kind_check CHECK (kind IN ('publication','trip_refund','admin','bonus','mercado_pago','payment_reversal'));

ALTER TABLE bubble_integrity.orders DROP CONSTRAINT IF EXISTS orders_state_check;
ALTER TABLE bubble_integrity.orders ADD CONSTRAINT orders_state_check CHECK (state IN ('pending','credited','reversed'));

CREATE TABLE IF NOT EXISTS bubble_integrity.projection_outbox (
  projection_key text PRIMARY KEY,
  entity_kind text NOT NULL CHECK (entity_kind IN ('ledger','review')),
  source_id text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','leased','acked','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claim_token text,
  lease_until timestamptz,
  bubble_thing_id text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  acked_at timestamptz
);

CREATE INDEX IF NOT EXISTS projection_retry_idx ON bubble_integrity.projection_outbox (status,next_attempt_at,created_at);

CREATE TABLE IF NOT EXISTS bubble_integrity.payment_incidents (
  mp_order_id text PRIMARY KEY REFERENCES bubble_integrity.orders(mp_order_id),
  incident_kind text NOT NULL CHECK (incident_kind IN ('chargeback','dispute','refund','partial_refund','provider_mismatch')),
  status text NOT NULL DEFAULT 'review_required' CHECK (status IN ('review_required','reversed','resolved')),
  provider_status text,
  required_credits integer NOT NULL DEFAULT 0 CHECK (required_credits >= 0),
  reversed_credits integer NOT NULL DEFAULT 0 CHECK (reversed_credits >= 0),
  description text NOT NULL DEFAULT '',
  reported_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bubble_integrity.payment_checks (
  mp_order_id text PRIMARY KEY REFERENCES bubble_integrity.orders(mp_order_id),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_checked_at timestamptz,
  last_error text,
  last_provider_status text
);

CREATE INDEX IF NOT EXISTS payment_checks_due_idx ON bubble_integrity.payment_checks (next_attempt_at);

CREATE OR REPLACE FUNCTION bubble_integrity.enqueue_ledger_projection() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO bubble_integrity.projection_outbox(projection_key,entity_kind,source_id,payload)
  VALUES ('ledger:'||NEW.operation_key, 'ledger', NEW.operation_key,
    jsonb_build_object(
      'operation_key',NEW.operation_key, 'user_id',NEW.bubble_user_id,
      'delta',NEW.delta, 'kind',NEW.kind,
      'balance_after',NEW.balance_after,
      'recarga_id',COALESCE((SELECT o.bubble_recarga_id FROM bubble_integrity.orders o WHERE o.mp_order_id = SUBSTRING(NEW.operation_key FROM '^mp:order:(.*)$')),'')
    ))
  ON CONFLICT (projection_key) DO NOTHING;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS enqueue_ledger_projection ON bubble_integrity.ledger;

CREATE TRIGGER enqueue_ledger_projection AFTER INSERT ON bubble_integrity.ledger FOR EACH ROW EXECUTE FUNCTION bubble_integrity.enqueue_ledger_projection();

CREATE OR REPLACE FUNCTION bubble_integrity.enqueue_review_projection() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  INSERT INTO bubble_integrity.projection_outbox(projection_key,entity_kind,source_id,payload)
  VALUES ('review:'||NEW.id::text,'review',NEW.id::text,
    jsonb_build_object(
      'trip_id',NEW.bubble_trip_id,'author_id',NEW.bubble_author_id,
      'subject_id',NEW.bubble_subject_id,'stars',NEW.stars,'comment',NEW.comment,
      'bubble_key',NEW.bubble_author_id||'-'||NEW.bubble_subject_id||'-'||NEW.bubble_trip_id
    ))
  ON CONFLICT(projection_key) DO NOTHING;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS enqueue_review_projection ON bubble_integrity.reviews;

CREATE TRIGGER enqueue_review_projection AFTER INSERT ON bubble_integrity.reviews FOR EACH ROW EXECUTE FUNCTION bubble_integrity.enqueue_review_projection();

INSERT INTO bubble_integrity.payment_checks(mp_order_id)
 SELECT mp_order_id FROM bubble_integrity.orders ON CONFLICT DO NOTHING;
