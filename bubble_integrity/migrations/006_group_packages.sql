-- Caronex group package integrity; Development only until application integration is approved.
-- No production data, credentials, or test records.
CREATE TABLE IF NOT EXISTS bubble_integrity.group_packages (
 trip_id text PRIMARY KEY CHECK (trip_id ~ '^[A-Za-z0-9_-]{4,100}$'),
 driver_id text NOT NULL REFERENCES bubble_integrity.wallets(bubble_user_id),
 vehicle_id text NOT NULL, route_id text NOT NULL, departure_at timestamptz NOT NULL,
 seats integer NOT NULL CHECK (seats > 0), price_cents integer NOT NULL CHECK (price_cents >= 0),
 credits integer NOT NULL CHECK (credits BETWEEN 1 AND 500),
 request_snapshot jsonb NOT NULL, ledger_key text UNIQUE NOT NULL REFERENCES bubble_integrity.ledger(operation_key) DEFERRABLE INITIALLY DEFERRED,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bubble_integrity.group_package_groups (
 group_id text PRIMARY KEY CHECK (group_id ~ '^[A-Za-z0-9_-]{4,100}$'),
 proposal_id text UNIQUE NOT NULL CHECK (proposal_id ~ '^[A-Za-z0-9_-]{4,100}$'),
 trip_id text NOT NULL REFERENCES bubble_integrity.group_packages(trip_id),
 seats integer NOT NULL CHECK (seats > 0),
 member_snapshot jsonb NOT NULL
);
CREATE OR REPLACE FUNCTION bubble_integrity.group_tariff(p_seats integer, p_base integer, p_initial integer, p_interval integer, p_increment integer)
 RETURNS integer
 LANGUAGE plpgsql
 IMMUTABLE STRICT
 SET search_path TO 'pg_catalog'
AS $function$
 DECLARE result numeric;
 BEGIN
 IF p_seats<1 OR p_base<1 OR p_initial<1 OR p_interval<1 OR p_increment<0 THEN RAISE EXCEPTION 'invalid tariff parameters' USING ERRCODE='22023'; END IF;
 result:=p_base::numeric+ceil(greatest(p_seats::numeric-p_initial,0)/p_interval)*p_increment;
 IF result>500 THEN RAISE EXCEPTION 'tariff exceeds supported limit' USING ERRCODE='22023'; END IF;
 RETURN result::integer;
 END $function$;

CREATE OR REPLACE FUNCTION bubble_integrity.contract_group_package(p_request jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
 DECLARE
  v_trip text; v_driver text; v_vehicle text; v_route text; v_departure timestamptz;
  v_seats integer; v_price integer; v_cost integer; v_capacity integer; v_base integer; v_initial integer; v_interval integer; v_increment integer;
  v_groups jsonb; v_snapshot jsonb; v_group jsonb; v_group_seats integer; v_before integer; v_restricted boolean; v_old bubble_integrity.group_packages%ROWTYPE; v_ledger bubble_integrity.ledger%ROWTYPE;
 BEGIN
  IF jsonb_typeof(p_request) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'invalid request' USING ERRCODE='22023'; END IF;
  v_trip:=p_request->>'trip_id'; v_driver:=p_request->>'driver_id'; v_vehicle:=p_request->>'vehicle_id'; v_route:=p_request->>'route_id';
  IF EXISTS (SELECT 1 FROM unnest(ARRAY[v_trip,v_driver,v_vehicle,v_route]) AS u(id) WHERE id IS NULL OR id !~ '^[A-Za-z0-9_-]{4,100}$') THEN RAISE EXCEPTION 'invalid id' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['capacity','base','initial','interval','increment','price_cents']) AS u(k) WHERE p_request->>k IS NULL OR p_request->>k !~ '^[0-9]{1,9}$') THEN RAISE EXCEPTION 'invalid numeric fields' USING ERRCODE='22023'; END IF;
  v_capacity:=(p_request->>'capacity')::integer; v_base:=(p_request->>'base')::integer; v_initial:=(p_request->>'initial')::integer; v_interval:=(p_request->>'interval')::integer; v_increment:=(p_request->>'increment')::integer; v_price:=(p_request->>'price_cents')::integer;
  v_departure:=(p_request->>'departure_at')::timestamptz;
  IF v_departure IS NULL OR NOT isfinite(v_departure) OR v_capacity<1 THEN RAISE EXCEPTION 'invalid departure or capacity' USING ERRCODE='22023'; END IF;
  IF jsonb_typeof(p_request->'groups') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid groups' USING ERRCODE='22023'; END IF;
  IF jsonb_array_length(p_request->'groups') NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid group count' USING ERRCODE='22023'; END IF;
  FOR v_group IN SELECT value FROM jsonb_array_elements(p_request->'groups') LOOP
   IF jsonb_typeof(v_group) IS DISTINCT FROM 'object' OR coalesce(v_group->>'group_id','') !~ '^[A-Za-z0-9_-]{4,100}$' OR coalesce(v_group->>'proposal_id','') !~ '^[A-Za-z0-9_-]{4,100}$' OR coalesce(v_group->>'price_cents','') !~ '^[0-9]{1,9}$' OR (v_group->>'price_cents')::integer<>v_price OR jsonb_typeof(v_group->'members') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid group or inconsistent price' USING ERRCODE='22023'; END IF;
   IF jsonb_array_length(v_group->'members') NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'invalid member count' USING ERRCODE='22023'; END IF;
   IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_group->'members') m WHERE jsonb_typeof(m) IS DISTINCT FROM 'object' OR coalesce(m->>'user_id','') !~ '^[A-Za-z0-9_-]{4,100}$' OR m->>'user_id'=v_driver OR coalesce(m->>'seats','') !~ '^[1-9][0-9]{0,2}$') THEN RAISE EXCEPTION 'invalid member' USING ERRCODE='22023'; END IF;
  END LOOP;
  SELECT jsonb_agg(jsonb_build_object('group_id',g->>'group_id','proposal_id',g->>'proposal_id','price_cents',v_price,'members',(SELECT jsonb_agg(jsonb_build_object('user_id',m->>'user_id','seats',(m->>'seats')::integer) ORDER BY m->>'user_id') FROM jsonb_array_elements(g->'members') m)) ORDER BY g->>'group_id') INTO v_groups FROM jsonb_array_elements(p_request->'groups') g;
  IF (SELECT count(*) FROM jsonb_array_elements(v_groups)) <> (SELECT count(DISTINCT g->>'group_id') FROM jsonb_array_elements(v_groups) g) OR (SELECT count(*) FROM jsonb_array_elements(v_groups)) <> (SELECT count(DISTINCT g->>'proposal_id') FROM jsonb_array_elements(v_groups) g) THEN RAISE EXCEPTION 'duplicate group or proposal' USING ERRCODE='22023'; END IF;
  IF EXISTS(SELECT m->>'user_id' FROM jsonb_array_elements(v_groups) g CROSS JOIN LATERAL jsonb_array_elements(g->'members') m GROUP BY m->>'user_id' HAVING count(*)>1) THEN RAISE EXCEPTION 'duplicate passenger' USING ERRCODE='22023'; END IF;
  SELECT sum((m->>'seats')::integer)::integer INTO v_seats FROM jsonb_array_elements(v_groups) g CROSS JOIN LATERAL jsonb_array_elements(g->'members') m;
  IF v_seats<1 OR v_seats>v_capacity THEN RAISE EXCEPTION 'insufficient vehicle capacity' USING ERRCODE='22023'; END IF;
  v_cost:=bubble_integrity.group_tariff(v_seats,v_base,v_initial,v_interval,v_increment);
  v_snapshot:=jsonb_build_object('trip_id',v_trip,'driver_id',v_driver,'vehicle_id',v_vehicle,'route_id',v_route,'departure_at',v_departure,'capacity',v_capacity,'base',v_base,'initial',v_initial,'interval',v_interval,'increment',v_increment,'price_cents',v_price,'groups',v_groups);
  PERFORM pg_advisory_xact_lock(hashtextextended('group-package:'||v_trip,0));
  SELECT * INTO v_old FROM bubble_integrity.group_packages WHERE trip_id=v_trip;
  IF FOUND THEN
   IF v_old.request_snapshot IS DISTINCT FROM v_snapshot THEN RAISE EXCEPTION 'trip id reused with different package' USING ERRCODE='23505'; END IF;
   SELECT * INTO STRICT v_ledger FROM bubble_integrity.ledger WHERE operation_key=v_old.ledger_key;
   IF v_ledger.bubble_user_id<>v_driver OR v_ledger.delta<>-v_cost OR v_ledger.kind<>'publication' THEN RAISE EXCEPTION 'inconsistent existing package ledger'; END IF;
   RETURN jsonb_build_object('status','contracted','repeated',true,'trip_id',v_trip,'credits',v_cost,'seats',v_seats,'balance_before',v_ledger.balance_after-v_ledger.delta,'balance_after',v_ledger.balance_after,'ledger_key',v_old.ledger_key);
  END IF;
  IF v_departure<=now() THEN RAISE EXCEPTION 'departure already passed' USING ERRCODE='22023'; END IF;
  SELECT balance,restricted INTO v_before,v_restricted FROM bubble_integrity.wallets WHERE bubble_user_id=v_driver FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wallet not found' USING ERRCODE='22023'; END IF;
  IF v_restricted OR v_before<v_cost THEN RAISE EXCEPTION 'wallet restricted or insufficient credits' USING ERRCODE='22023'; END IF;
  INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind) VALUES('pub:'||v_trip,v_driver,-v_cost,v_before-v_cost,'publication');
  INSERT INTO bubble_integrity.group_packages(trip_id,driver_id,vehicle_id,route_id,departure_at,seats,price_cents,credits,request_snapshot,ledger_key) VALUES(v_trip,v_driver,v_vehicle,v_route,v_departure,v_seats,v_price,v_cost,v_snapshot,'pub:'||v_trip);
  FOR v_group IN SELECT value FROM jsonb_array_elements(v_groups) LOOP
   SELECT sum((m->>'seats')::integer)::integer INTO v_group_seats FROM jsonb_array_elements(v_group->'members') m;
   INSERT INTO bubble_integrity.group_package_groups(group_id,proposal_id,trip_id,seats,member_snapshot) VALUES(v_group->>'group_id',v_group->>'proposal_id',v_trip,v_group_seats,v_group->'members');
  END LOOP;
  UPDATE bubble_integrity.wallets SET balance=v_before-v_cost WHERE bubble_user_id=v_driver;
  RETURN jsonb_build_object('status','contracted','repeated',false,'trip_id',v_trip,'credits',v_cost,'seats',v_seats,'balance_before',v_before,'balance_after',v_before-v_cost,'ledger_key','pub:'||v_trip);
 END $function$;

REVOKE EXECUTE ON FUNCTION bubble_integrity.contract_group_package(jsonb) FROM PUBLIC;
