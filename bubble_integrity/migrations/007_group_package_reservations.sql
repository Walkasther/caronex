-- Two-stage group booking. Reserve first (no debit); contract only with all confirmations.
CREATE TABLE IF NOT EXISTS bubble_integrity.group_package_intents (
 trip_id text PRIMARY KEY CHECK (trip_id ~ '^[A-Za-z0-9_-]{4,100}$'),
 driver_id text NOT NULL,
 state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','contracted','released')),
 snapshot jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz
);
CREATE TABLE IF NOT EXISTS bubble_integrity.group_package_claims (
 trip_id text NOT NULL REFERENCES bubble_integrity.group_package_intents(trip_id),
 group_id text NOT NULL CHECK (group_id ~ '^[A-Za-z0-9_-]{4,100}$'),
 proposal_id text NOT NULL CHECK (proposal_id ~ '^[A-Za-z0-9_-]{4,100}$'),
 released_at timestamptz,
 PRIMARY KEY(trip_id,group_id),
 UNIQUE(trip_id,proposal_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS group_package_claims_active_group_uq ON bubble_integrity.group_package_claims(group_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS group_package_claims_active_proposal_uq ON bubble_integrity.group_package_claims(proposal_id) WHERE released_at IS NULL;
CREATE OR REPLACE FUNCTION bubble_integrity.normalize_package_intent(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE v_group jsonb; gs jsonb; v_seats integer; v_capacity integer; v_price integer; v_departure timestamptz;
BEGIN
 IF jsonb_typeof(p) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'invalid package' USING ERRCODE='22023'; END IF;
 IF EXISTS (SELECT 1 FROM unnest(ARRAY['trip_id','driver_id','vehicle_id','route_id']) k WHERE coalesce(p->>k,'') !~ '^[A-Za-z0-9_-]{4,100}$') THEN RAISE EXCEPTION 'invalid identifiers' USING ERRCODE='22023'; END IF;
 IF EXISTS (SELECT 1 FROM unnest(ARRAY['capacity','base','initial','interval','increment','price_cents']) k WHERE coalesce(p->>k,'') !~ '^[0-9]{1,9}$') THEN RAISE EXCEPTION 'invalid numeric fields' USING ERRCODE='22023'; END IF;
 v_capacity:=(p->>'capacity')::integer; v_price:=(p->>'price_cents')::integer; v_departure:=(p->>'departure_at')::timestamptz;
 IF v_departure IS NULL OR NOT isfinite(v_departure) OR v_capacity<1 THEN RAISE EXCEPTION 'invalid capacity or departure' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p->'groups') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid groups' USING ERRCODE='22023'; END IF;
 IF jsonb_array_length(p->'groups') NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid group count' USING ERRCODE='22023'; END IF;
 FOR v_group IN SELECT value FROM jsonb_array_elements(p->'groups') LOOP
  IF jsonb_typeof(v_group) IS DISTINCT FROM 'object' OR coalesce(v_group->>'group_id','') !~ '^[A-Za-z0-9_-]{4,100}$' OR coalesce(v_group->>'proposal_id','') !~ '^[A-Za-z0-9_-]{4,100}$' OR coalesce(v_group->>'price_cents','') !~ '^[0-9]{1,9}$' OR (v_group->>'price_cents')::integer<>v_price OR jsonb_typeof(v_group->'members') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid group or price' USING ERRCODE='22023'; END IF;
  IF jsonb_array_length(v_group->'members') NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'invalid members' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_group->'members') m WHERE jsonb_typeof(m) IS DISTINCT FROM 'object' OR coalesce(m->>'user_id','') !~ '^[A-Za-z0-9_-]{4,100}$' OR m->>'user_id'=p->>'driver_id' OR coalesce(m->>'seats','') !~ '^[1-9][0-9]{0,2}$') THEN RAISE EXCEPTION 'invalid member' USING ERRCODE='22023'; END IF;
 END LOOP;
 SELECT jsonb_agg(jsonb_build_object('group_id',g->>'group_id','proposal_id',g->>'proposal_id','price_cents',v_price,'members',(SELECT jsonb_agg(jsonb_build_object('user_id',m->>'user_id','seats',(m->>'seats')::integer) ORDER BY m->>'user_id') FROM jsonb_array_elements(g->'members') m)) ORDER BY g->>'group_id') INTO gs FROM jsonb_array_elements(p->'groups') g;
 IF (SELECT count(*) FROM jsonb_array_elements(gs))<>(SELECT count(DISTINCT g->>'group_id') FROM jsonb_array_elements(gs) g) OR (SELECT count(*) FROM jsonb_array_elements(gs))<>(SELECT count(DISTINCT g->>'proposal_id') FROM jsonb_array_elements(gs) g) THEN RAISE EXCEPTION 'duplicate group or proposal' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT m->>'user_id' FROM jsonb_array_elements(gs) g CROSS JOIN LATERAL jsonb_array_elements(g->'members') m GROUP BY m->>'user_id' HAVING count(*)>1) THEN RAISE EXCEPTION 'duplicate passenger' USING ERRCODE='22023'; END IF;
 SELECT sum((m->>'seats')::integer)::integer INTO v_seats FROM jsonb_array_elements(gs) g CROSS JOIN LATERAL jsonb_array_elements(g->'members') m;
 IF v_seats<1 OR v_seats>v_capacity THEN RAISE EXCEPTION 'capacity exceeded' USING ERRCODE='22023'; END IF;
 PERFORM bubble_integrity.group_tariff(v_seats,(p->>'base')::integer,(p->>'initial')::integer,(p->>'interval')::integer,(p->>'increment')::integer);
 RETURN jsonb_build_object('trip_id',p->>'trip_id','driver_id',p->>'driver_id','vehicle_id',p->>'vehicle_id','route_id',p->>'route_id','departure_at',v_departure,'capacity',v_capacity,'base',(p->>'base')::integer,'initial',(p->>'initial')::integer,'interval',(p->>'interval')::integer,'increment',(p->>'increment')::integer,'price_cents',v_price,'groups',gs);
END $function$;

CREATE OR REPLACE FUNCTION bubble_integrity.reserve_group_package(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE s jsonb; t text; d text; v_group jsonb; prev bubble_integrity.group_package_intents%ROWTYPE; v_seats integer; v_cost integer;
BEGIN
 s:=bubble_integrity.normalize_package_intent(p); t:=s->>'trip_id'; d:=s->>'driver_id';
 SELECT sum((m->>'seats')::integer)::integer INTO v_seats FROM jsonb_array_elements(s->'groups') g CROSS JOIN LATERAL jsonb_array_elements(g->'members') m;
 v_cost:=bubble_integrity.group_tariff(v_seats,(s->>'base')::integer,(s->>'initial')::integer,(s->>'interval')::integer,(s->>'increment')::integer);
 PERFORM pg_advisory_xact_lock(hashtextextended('group-package:'||t,0));
 SELECT * INTO prev FROM bubble_integrity.group_package_intents WHERE trip_id=t FOR UPDATE;
 IF FOUND THEN
  IF prev.snapshot IS DISTINCT FROM s OR prev.state='released' THEN RAISE EXCEPTION 'intent reused or released' USING ERRCODE='23505'; END IF;
  RETURN jsonb_build_object('status',prev.state,'repeated',true,'trip_id',t,'credits',v_cost,'seats',v_seats);
 END IF;
 IF (s->>'departure_at')::timestamptz<=now() THEN RAISE EXCEPTION 'past departure' USING ERRCODE='22023'; END IF;
 IF NOT EXISTS(SELECT 1 FROM bubble_integrity.wallets WHERE bubble_user_id=d AND NOT restricted) THEN RAISE EXCEPTION 'wallet unavailable' USING ERRCODE='22023'; END IF;
 INSERT INTO bubble_integrity.group_package_intents(trip_id,driver_id,snapshot) VALUES(t,d,s);
 FOR v_group IN SELECT value FROM jsonb_array_elements(s->'groups') ORDER BY value->>'group_id' LOOP
  IF EXISTS(SELECT 1 FROM bubble_integrity.group_package_groups WHERE group_id=v_group->>'group_id') THEN RAISE EXCEPTION 'group already contracted' USING ERRCODE='23505'; END IF;
  INSERT INTO bubble_integrity.group_package_claims(trip_id,group_id,proposal_id) VALUES(t,v_group->>'group_id',v_group->>'proposal_id');
 END LOOP;
 RETURN jsonb_build_object('status','reserved','repeated',false,'trip_id',t,'credits',v_cost,'seats',v_seats);
END $function$;

CREATE OR REPLACE FUNCTION bubble_integrity.contract_confirmed_group_package(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE t text; d text; intent bubble_integrity.group_package_intents%ROWTYPE; expected jsonb; supplied jsonb; answer jsonb;
BEGIN
 t:=p->>'trip_id'; d:=p->>'driver_id';
 IF coalesce(t,'') !~ '^[A-Za-z0-9_-]{4,100}$' OR coalesce(d,'') !~ '^[A-Za-z0-9_-]{4,100}$' THEN RAISE EXCEPTION 'invalid request' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('group-package:'||t,0));
 SELECT * INTO intent FROM bubble_integrity.group_package_intents WHERE trip_id=t FOR UPDATE;
 IF NOT FOUND OR intent.driver_id<>d OR intent.state='released' THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p->'confirmed_users') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'confirmation list required' USING ERRCODE='22023'; END IF;
 SELECT jsonb_agg(m->>'user_id' ORDER BY m->>'user_id') INTO expected FROM jsonb_array_elements(intent.snapshot->'groups') g CROSS JOIN LATERAL jsonb_array_elements(g->'members') m;
 SELECT jsonb_agg(u ORDER BY u) INTO supplied FROM jsonb_array_elements_text(p->'confirmed_users') AS x(u);
 IF expected IS DISTINCT FROM supplied THEN RAISE EXCEPTION 'all reserved passengers must confirm' USING ERRCODE='22023'; END IF;
 IF (SELECT count(*) FROM bubble_integrity.group_package_claims WHERE trip_id=t AND released_at IS NULL)<>jsonb_array_length(intent.snapshot->'groups') THEN RAISE EXCEPTION 'claim set incomplete' USING ERRCODE='22023'; END IF;
 answer:=bubble_integrity.contract_group_package(intent.snapshot);
 UPDATE bubble_integrity.group_package_intents SET state='contracted',finished_at=coalesce(finished_at,now()) WHERE trip_id=t;
 RETURN answer;
END $function$;

CREATE OR REPLACE FUNCTION bubble_integrity.release_group_package(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
DECLARE t text; d text; intent bubble_integrity.group_package_intents%ROWTYPE;
BEGIN
 t:=p->>'trip_id'; d:=p->>'driver_id';
 IF coalesce(t,'') !~ '^[A-Za-z0-9_-]{4,100}$' OR coalesce(d,'') !~ '^[A-Za-z0-9_-]{4,100}$' THEN RAISE EXCEPTION 'invalid request' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('group-package:'||t,0));
 SELECT * INTO intent FROM bubble_integrity.group_package_intents WHERE trip_id=t FOR UPDATE;
 IF NOT FOUND OR intent.driver_id<>d OR intent.state='contracted' THEN RAISE EXCEPTION 'reservation unavailable' USING ERRCODE='22023'; END IF;
 IF intent.state='released' THEN RETURN jsonb_build_object('status','released','repeated',true,'trip_id',t); END IF;
 UPDATE bubble_integrity.group_package_claims SET released_at=now() WHERE trip_id=t AND released_at IS NULL;
 UPDATE bubble_integrity.group_package_intents SET state='released',finished_at=now() WHERE trip_id=t;
 RETURN jsonb_build_object('status','released','repeated',false,'trip_id',t);
END $function$;

REVOKE EXECUTE ON FUNCTION bubble_integrity.normalize_package_intent(jsonb), bubble_integrity.reserve_group_package(jsonb), bubble_integrity.contract_confirmed_group_package(jsonb), bubble_integrity.release_group_package(jsonb) FROM PUBLIC;
