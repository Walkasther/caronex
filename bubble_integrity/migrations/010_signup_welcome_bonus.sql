-- Welcome credit persistence. Intentionally inactive; rolling out is a separate decision.
CREATE TABLE IF NOT EXISTS bubble_integrity.signup_welcome_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  installed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  eligible_since timestamptz CHECK (eligible_since >= installed_at),
  enabled boolean NOT NULL DEFAULT false CHECK (NOT enabled OR eligible_since IS NOT NULL)
);
INSERT INTO bubble_integrity.signup_welcome_policy (singleton) VALUES (true)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS bubble_integrity.signup_welcome_events (
  bubble_user_id text PRIMARY KEY,
  signup_event_id text NOT NULL UNIQUE,
  source text NOT NULL CHECK (source IN ('email', 'google', 'facebook')),
  account_created_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  granted_at timestamptz,
  ledger_operation_key text UNIQUE REFERENCES bubble_integrity.ledger(operation_key),
  CHECK (account_created_at <= recorded_at),
  CHECK ((granted_at IS NULL) = (ledger_operation_key IS NULL))
);

-- Call ONLY from the trusted account-created path. No login/restore event,
-- arbitrary client payload, or missing ledger key proves signup.
CREATE OR REPLACE FUNCTION bubble_integrity.record_signup_welcome_event(
  p_user text, p_event text, p_source text, p_account_created_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql
SET search_path = pg_catalog, bubble_integrity AS $body$
DECLARE
  policy bubble_integrity.signup_welcome_policy%ROWTYPE;
  proof bubble_integrity.signup_welcome_events%ROWTYPE;
  added int;
BEGIN
  IF p_user IS NULL OR p_user !~ '^[A-Za-z0-9_-]{1,120}$'
     OR p_event IS NULL OR p_event !~ '^[A-Za-z0-9_-]{1,160}$'
     OR p_source IS NULL OR p_source NOT IN ('email', 'google', 'facebook')
     OR p_account_created_at IS NULL THEN
    RAISE EXCEPTION 'invalid trusted signup proof' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO policy FROM bubble_integrity.signup_welcome_policy WHERE singleton FOR SHARE;
  IF policy.enabled IS DISTINCT FROM true THEN
    RETURN jsonb_build_object('status', 'disabled');
  END IF;
  IF p_account_created_at < policy.eligible_since OR p_account_created_at > clock_timestamp() THEN
    RETURN jsonb_build_object('status', 'not_eligible');
  END IF;
  INSERT INTO bubble_integrity.signup_welcome_events
    (bubble_user_id, signup_event_id, source, account_created_at)
  VALUES (p_user, p_event, p_source, p_account_created_at)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;
  SELECT * INTO proof FROM bubble_integrity.signup_welcome_events
  WHERE bubble_user_id = p_user;
  IF NOT FOUND OR proof.signup_event_id IS DISTINCT FROM p_event
     OR proof.source IS DISTINCT FROM p_source
     OR proof.account_created_at IS DISTINCT FROM p_account_created_at THEN
    RAISE EXCEPTION 'signup proof conflict' USING ERRCODE = '23505';
  END IF;
  RETURN jsonb_build_object('status', 'recorded', 'repeated', added = 0);
END
$body$;

CREATE OR REPLACE FUNCTION bubble_integrity.grant_signup_welcome_bonus(
  p_authenticated_user text, p_event text
) RETURNS jsonb LANGUAGE plpgsql
SET search_path = pg_catalog, bubble_integrity AS $body$
DECLARE
  policy bubble_integrity.signup_welcome_policy%ROWTYPE;
  proof bubble_integrity.signup_welcome_events%ROWTYPE;
  movement bubble_integrity.ledger%ROWTYPE;
  v_before int;
  v_after int;
  v_amount constant int := 40;
  v_key text;
BEGIN
  SELECT * INTO policy FROM bubble_integrity.signup_welcome_policy WHERE singleton FOR SHARE;
  SELECT * INTO proof FROM bubble_integrity.signup_welcome_events
  WHERE bubble_user_id = p_authenticated_user AND signup_event_id = p_event FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_eligible');
  END IF;
  IF proof.ledger_operation_key IS NOT NULL THEN
    SELECT * INTO STRICT movement FROM bubble_integrity.ledger WHERE operation_key = proof.ledger_operation_key;
    IF movement.bubble_user_id IS DISTINCT FROM proof.bubble_user_id OR movement.kind <> 'bonus'
       OR movement.delta <> v_amount THEN
      RAISE EXCEPTION 'welcome credit ledger inconsistent' USING ERRCODE = '23514';
    END IF;
    RETURN jsonb_build_object('status', 'granted', 'repeated', true, 'credits', v_amount,
      'balance_before', movement.balance_after - v_amount, 'balance_after', movement.balance_after,
      'operation_key', movement.operation_key);
  END IF;
  IF policy.enabled IS DISTINCT FROM true THEN
    RETURN jsonb_build_object('status', 'disabled');
  END IF;
  IF proof.account_created_at < policy.eligible_since THEN
    RETURN jsonb_build_object('status', 'not_eligible');
  END IF;
  v_key := 'signup:welcome:' || proof.bubble_user_id;
  INSERT INTO bubble_integrity.wallets (bubble_user_id, balance) VALUES (proof.bubble_user_id, 0)
  ON CONFLICT (bubble_user_id) DO NOTHING;
  SELECT balance INTO STRICT v_before FROM bubble_integrity.wallets
  WHERE bubble_user_id = proof.bubble_user_id FOR UPDATE;
  v_after := v_before + v_amount;
  INSERT INTO bubble_integrity.ledger (operation_key, bubble_user_id, delta, balance_after, kind)
  VALUES (v_key, proof.bubble_user_id, v_amount, v_after, 'bonus');
  UPDATE bubble_integrity.wallets SET balance = v_after WHERE bubble_user_id = proof.bubble_user_id;
  UPDATE bubble_integrity.signup_welcome_events
  SET granted_at = clock_timestamp(), ledger_operation_key = v_key
  WHERE bubble_user_id = proof.bubble_user_id;
  RETURN jsonb_build_object('status', 'granted', 'repeated', false, 'credits', v_amount,
    'balance_before', v_before, 'balance_after', v_after, 'operation_key', v_key);
END
$body$;

REVOKE ALL ON FUNCTION bubble_integrity.record_signup_welcome_event(text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bubble_integrity.grant_signup_welcome_bonus(text, text) FROM PUBLIC;
