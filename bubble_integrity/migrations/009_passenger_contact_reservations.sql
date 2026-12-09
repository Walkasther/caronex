BEGIN;
ALTER TABLE bubble_integrity.wallets ADD COLUMN IF NOT EXISTS reserved_credits integer NOT NULL DEFAULT 0;
ALTER TABLE bubble_integrity.wallets
  ADD CONSTRAINT wallets_reserved_credits_check CHECK (reserved_credits >= 0 AND reserved_credits <= balance);
ALTER TABLE bubble_integrity.ledger DROP CONSTRAINT ledger_kind_check;
ALTER TABLE bubble_integrity.ledger ADD CONSTRAINT ledger_kind_check CHECK (kind IN
  ('publication','trip_refund','admin','bonus','mercado_pago','payment_reversal','passenger_contact'));

CREATE TABLE bubble_integrity.passenger_credit_reservations (
  id uuid PRIMARY KEY,
  passenger_id text NOT NULL REFERENCES bubble_integrity.wallets(bubble_user_id),
  source_kind text NOT NULL CHECK (source_kind IN ('alert','group','connection')),
  source_id text NOT NULL,
  state text NOT NULL DEFAULT 'held' CHECK (state IN ('held','captured','released')),
  expires_at timestamptz NOT NULL,
  settlement_key text UNIQUE REFERENCES bubble_integrity.ledger(operation_key),
  merged_into uuid REFERENCES bubble_integrity.passenger_credit_reservations(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (passenger_id,source_kind,source_id),
  UNIQUE (id,passenger_id),
  CHECK ((state='captured') = (settlement_key IS NOT NULL)),
  CHECK ((state='held') = (finished_at IS NULL)),
  CHECK (merged_into IS NULL OR (id<>merged_into AND state='released'))
);
CREATE INDEX passenger_credit_reservation_expiry ON bubble_integrity.passenger_credit_reservations(expires_at)
  WHERE state='held';
CREATE TABLE bubble_integrity.passenger_credit_connections (
  passenger_id text NOT NULL,
  driver_id text NOT NULL CHECK (driver_id <> passenger_id),
  trip_id text NOT NULL,
  reservation_id uuid NOT NULL,
  cancelled_at timestamptz,
  PRIMARY KEY (passenger_id,driver_id,trip_id),
  FOREIGN KEY (reservation_id,passenger_id)
    REFERENCES bubble_integrity.passenger_credit_reservations(id,passenger_id)
);
CREATE INDEX passenger_credit_connections_reservation
  ON bubble_integrity.passenger_credit_connections(reservation_id);
CREATE TABLE bubble_integrity.passenger_credit_events (
  passenger_id text NOT NULL,
  event_id text NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('reserve','capture','release')),
  request_digest text NOT NULL,
  context jsonb NOT NULL CHECK (jsonb_typeof(context)='object'),
  reservation_id uuid NOT NULL,
  result_state text NOT NULL CHECK (result_state IN ('held','captured','released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (passenger_id,event_id),
  FOREIGN KEY (reservation_id,passenger_id)
     REFERENCES bubble_integrity.passenger_credit_reservations(id,passenger_id)
);
COMMIT;
