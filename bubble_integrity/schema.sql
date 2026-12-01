CREATE SCHEMA IF NOT EXISTS bubble_integrity;

CREATE TABLE IF NOT EXISTS bubble_integrity.wallets (
  bubble_user_id text PRIMARY KEY,
  balance integer NOT NULL CHECK (balance >= 0),
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bubble_integrity.ledger (
  operation_key text PRIMARY KEY,
  bubble_user_id text NOT NULL REFERENCES bubble_integrity.wallets(bubble_user_id),
  delta integer NOT NULL CHECK (delta <> 0),
  balance_after integer NOT NULL CHECK (balance_after >= 0),
  kind text NOT NULL CHECK (kind IN ('publication', 'trip_refund', 'admin', 'bonus', 'mercado_pago')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS integrity_ledger_user_idx
  ON bubble_integrity.ledger (bubble_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bubble_integrity.orders (
  bubble_recarga_id text PRIMARY KEY,
  mp_order_id text NOT NULL UNIQUE,
  external_reference text NOT NULL UNIQUE,
  bubble_user_id text NOT NULL REFERENCES bubble_integrity.wallets(bubble_user_id),
  amount_brl numeric(12,2) NOT NULL CHECK (amount_brl > 0),
  credits integer NOT NULL CHECK (credits > 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'credited')),
  credited_at timestamptz
);

CREATE TABLE IF NOT EXISTS bubble_integrity.reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bubble_trip_id text NOT NULL,
  bubble_author_id text NOT NULL,
  bubble_subject_id text NOT NULL,
  stars smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  comment text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT one_review_per_trip_pair UNIQUE (bubble_trip_id, bubble_author_id, bubble_subject_id),
  CONSTRAINT no_self_review CHECK (bubble_author_id <> bubble_subject_id)
);
