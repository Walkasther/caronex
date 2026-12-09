import { createHash, randomUUID } from 'node:crypto';

const bubbleId = value => typeof value === 'string' && /^\d{10,20}x\d{10,24}$/.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_:-]{4,150}$/.test(value);
const expiryActor = 'system:expiry';
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export function makePassengerCreditService({ transaction, fail }) {
  function subject(data, action) {
    if (!bubbleId(data?.passenger_id) || !identifier(data.event_id))
      fail(400, 'Passageiro ou evento inválido');
    const source = data.source;
    const connection = data.connection;
    const origin = data.origin;
    const isSource = value => value && ['alert','group'].includes(value.kind) && bubbleId(value.id);
    const isConnection = value => value && bubbleId(value.driver_id) && bubbleId(value.trip_id)
      && value.driver_id !== data.passenger_id;
    if ((source && connection) || (!source && !connection) || (source && !isSource(source))
        || (connection && !isConnection(connection))
        || (origin && (!connection || action !== 'reserve' || !isSource(origin))))
      fail(400, 'Origem ou conexão inválida');
    const generation = connection?.generation_id ?? null;
    const hasPrevious = connection != null && Object.hasOwn(connection,'previous_generation_id');
    const previousGeneration = connection?.previous_generation_id ?? null;
    if ((generation!==null&&!bubbleId(generation)) ||
        (hasPrevious && (action!=='reserve' || generation===null ||
          (previousGeneration!==null && !bubbleId(previousGeneration)))))
      fail(400,'Geração de solicitação inválida');
    if (action === 'capture') {
      if (!connection || data.actor_id !== connection.driver_id)
        fail(403, 'Somente o motorista vinculado pode confirmar');
    } else if (action === 'release' && data.reason === 'expired') {
      if (data.actor_id !== expiryActor) fail(403, 'Expiração exclusiva da rotina interna');
    } else if (data.actor_id !== data.passenger_id) {
      fail(403, 'Somente o passageiro proprietário pode alterar esta reserva');
    }
    if (action === 'release' && !['cancelled','expired','publish_failed'].includes(data.reason))
      fail(400, 'Motivo da liberação inválido');
    let expires = null;
    if (action === 'reserve' && !origin) {
      if (typeof data.expires_at !== 'string'
          || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(data.expires_at)
          || !Number.isFinite(Date.parse(data.expires_at))) fail(400, 'Prazo UTC da reserva inválido');
      expires = new Date(data.expires_at).toISOString();
    }
    return {
      actor: data.actor_id, passenger: data.passenger_id, event: data.event_id,
      source: source ? { kind:source.kind,id:source.id } : null,
      connection: connection ? { driver:connection.driver_id,trip:connection.trip_id,
        ...(generation!==null ? {generation} : {}),
        ...(hasPrevious ? {hasPrevious:true,previousGeneration} : {}) } : null,
      origin: origin ? { kind:origin.kind,id:origin.id } : null,
      expires, reason:action === 'release' ? data.reason : null,
    };
  }
  const summary = (row, w, repeated, extra = {}) => ({
    reservation_id: row?.id ?? null, state: row?.state ?? null,
    balance: w.balance, reserved_credits: w.reserved_credits,
    available_credits: w.balance - w.reserved_credits, repeated, ...extra,
  });
  async function wallet(db, passenger, lock = false) {
    const q = await db.query('SELECT balance,reserved_credits,restricted FROM bubble_integrity.wallets WHERE bubble_user_id=$1'+(lock?' FOR UPDATE':''),[passenger]);
    return q.rows[0] ?? { balance:0,reserved_credits:0,restricted:false };
  }
  async function byRef(db, passenger, ref) {
    const q=await db.query(`SELECT *,expires_at<=clock_timestamp() AS expired FROM bubble_integrity.passenger_credit_reservations
      WHERE passenger_id=$1 AND source_kind=$2 AND source_id=$3`,[passenger,ref.kind,ref.id]);
    return q.rows[0];
  }
  async function byId(db, passenger, id) {
    const q=await db.query(`SELECT *,expires_at<=clock_timestamp() AS expired FROM bubble_integrity.passenger_credit_reservations
      WHERE passenger_id=$1 AND id=$2`,[passenger,id]);
    return q.rows[0];
  }
  async function canonical(db, passenger, row) {
    if (!row) return undefined;
    const visited=new Set();
    while(row?.merged_into) {
      if(visited.has(row.id)||visited.size>=8)fail(409,'Vínculo financeiro requer revisão');
      visited.add(row.id);
      row=await byId(db,passenger,row.merged_into);
    }
    if(!row)fail(409,'Vínculo financeiro inconsistente');
    return row;
  }
  async function link(db, s) {
    if (!s.connection) return undefined;
    const q=await db.query(`SELECT * FROM bubble_integrity.passenger_credit_connections
      WHERE passenger_id=$1 AND driver_id=$2 AND trip_id=$3`,[s.passenger,s.connection.driver,s.connection.trip]);
    return q.rows[0];
  }
  async function createHold(db,s,w,ref) {
    if (w.restricted) fail(423,'Carteira restrita para revisão');
    if (w.balance-w.reserved_credits < 1) fail(402,'Saldo disponível insuficiente');
    const q=await db.query(`INSERT INTO bubble_integrity.passenger_credit_reservations
      (id,passenger_id,source_kind,source_id,expires_at)
      SELECT $1,$2,$3,$4,$5::timestamptz WHERE $5::timestamptz>clock_timestamp()
      RETURNING *,false AS expired`,[randomUUID(),s.passenger,ref.kind,ref.id,s.expires]);
    if (!q.rows[0]) fail(409,'Prazo da reserva já encerrado');
    await db.query('UPDATE bubble_integrity.wallets SET reserved_credits=reserved_credits+1 WHERE bubble_user_id=$1',[s.passenger]);
    return q.rows[0];
  }
  async function mergeHeld(db,s,loser,winner) {
    // The passenger wallet lock serializes connection/expiry/spend. Only a
    // never-settled hold may be released to represent an existing debit.
    await db.query(`UPDATE bubble_integrity.passenger_credit_reservations
      SET state='released',finished_at=now(),merged_into=$2 WHERE id=$1 AND state='held'`,[loser.id,winner.id]);
    await db.query(`UPDATE bubble_integrity.passenger_credit_connections
      SET reservation_id=$2 WHERE passenger_id=$1 AND reservation_id=$3`,[s.passenger,winner.id,loser.id]);
    await db.query('UPDATE bubble_integrity.wallets SET reserved_credits=reserved_credits-1 WHERE bubble_user_id=$1',[s.passenger]);
    return winner;
  }
  function requireCurrent(edge,s) {
    if (edge && edge.generation_id!==(s.connection.generation??null))
      fail(409,'Geração da solicitação já substituída');
  }

  async function registerGeneration(db,s) {
    if(!s.connection.generation)return;
    const q=await db.query(`INSERT INTO bubble_integrity.passenger_credit_connection_generations
      (generation_id,passenger_id,driver_id,trip_id) VALUES($1,$2,$3,$4)
      ON CONFLICT DO NOTHING RETURNING generation_id`,
      [s.connection.generation,s.passenger,s.connection.driver,s.connection.trip]);
    if(!q.rows[0])fail(409,'Geração da solicitação já utilizada');
  }

  async function reopen(db,s,w,edge,known,origin) {
    const {generation,hasPrevious,previousGeneration}=s.connection;
    if(!generation || !hasPrevious || previousGeneration!==edge.generation_id ||
        generation===edge.generation_id)
      fail(409,'Nova solicitação exige geração distinta e a geração cancelada esperada');
    if(known.state==='captured') fail(409,'Conexão já debitada não pode reabrir');
    if(known.source_kind!=='connection' && (!origin || origin.id!==known.id))
      fail(409,'Reabertura exige a mesma origem do alerta ou grupo');
    if(known.source_kind==='connection' && known.state!=='released')
      fail(409,'Reserva anterior ainda não foi liberada');
    if(origin && (origin.state!=='held' || origin.expired))
      fail(409,'Origem sem reserva vigente');
    await registerGeneration(db,s);
    const row=origin ?? await createHold(db,s,w,{kind:'connection',
      id:[s.connection.driver,s.connection.trip,generation].join(':')});
    await db.query(`UPDATE bubble_integrity.passenger_credit_connections
      SET reservation_id=$4,generation_id=$5,cancelled_at=NULL
      WHERE passenger_id=$1 AND driver_id=$2 AND trip_id=$3`,
      [s.passenger,s.connection.driver,s.connection.trip,row.id,generation]);
    return row;
  }

  async function reserve(db,s,w) {
    if (s.source) {
      const old = await byRef(db,s.passenger,s.source);
      return old ? canonical(db,s.passenger,old) : createHold(db,s,w,s.source);
    }
    const existing=await link(db,s);
    const known=existing ? await canonical(db,s.passenger,await byId(db,s.passenger,existing.reservation_id)) : undefined;
    const originRecord=s.origin ? await byRef(db,s.passenger,s.origin) : undefined;
    const origin=originRecord ? await canonical(db,s.passenger,originRecord) : undefined;
    if(s.origin&&!origin)fail(409,'Origem sem reserva canônica');
    if(existing?.cancelled_at)return reopen(db,s,w,existing,known,origin);
    requireCurrent(existing,s);
    if(!existing && s.connection.hasPrevious && s.connection.previousGeneration!==null)
      fail(409,'Geração anterior inexistente');
    if(origin?.state==='held'&&origin.expired)fail(409,'Origem sem reserva vigente');
    if(known&&!origin)return known;
    if(known&&origin) {
      if(known.id===origin.id)return origin;
      if(known.source_kind!=='connection')fail(409,'Conexão já vinculada a outra origem');
      if(known.state==='held'&&['held','captured'].includes(origin.state))
        return mergeHeld(db,s,known,origin);
      if(known.state==='captured'&&origin.state==='held')
        return mergeHeld(db,s,origin,known);
      fail(409,'Vínculos já finalizados exigem revisão');
    }
    if(origin?.state==='released'||(origin?.state==='held'&&origin.expired))
      fail(409,'Origem sem reserva vigente');
    const id=[s.connection.driver,s.connection.trip,s.connection.generation].filter(x=>x!=null).join(':');
    const row=origin ?? await createHold(db,s,w,{kind:'connection',id});
    await db.query(`INSERT INTO bubble_integrity.passenger_credit_connections
      (passenger_id,driver_id,trip_id,reservation_id,generation_id) VALUES($1,$2,$3,$4,$5)`,
      [s.passenger,s.connection.driver,s.connection.trip,row.id,s.connection.generation??null]);
    await registerGeneration(db,s);
    return row;
  }
  async function existingReservation(db,s) {
    const edge=await link(db,s);
    requireCurrent(edge,s);
    const subject=s.source ? await byRef(db,s.passenger,s.source)
      : edge ? await byId(db,s.passenger,edge.reservation_id) : undefined;
    const row=await canonical(db,s.passenger,subject);
    if (!row) fail(404,'Reserva não encontrada');
    return { row,edge };
  }
  async function capture(db,s,w) {
    const {row,edge}=await existingReservation(db,s);
    if(edge?.cancelled_at)fail(409,'Conexão já cancelada');
    if(row.state==='captured')return { row,settlement_created:false };
    if(row.state!=='held'||row.expired)fail(409,'Reserva não está disponível para confirmação');
    if(w.restricted)fail(423,'Carteira restrita para revisão');
    const key='passenger-contact:'+row.id;
    const result=await db.query(`UPDATE bubble_integrity.wallets
      SET balance=balance-1,reserved_credits=reserved_credits-1 WHERE bubble_user_id=$1 RETURNING balance`,[s.passenger]);
    await db.query(`INSERT INTO bubble_integrity.ledger(operation_key,bubble_user_id,delta,balance_after,kind)
      VALUES($1,$2,-1,$3,'passenger_contact')`,[key,s.passenger,result.rows[0].balance]);
    const settled=await db.query(`UPDATE bubble_integrity.passenger_credit_reservations
      SET state='captured',settlement_key=$2,finished_at=now() WHERE id=$1 RETURNING *`,[row.id,key]);
    return { row:settled.rows[0],settlement_created:true };
  }
  async function release(db,s) {
    const {row,edge}=await existingReservation(db,s);
    if(row.state!=='held')return { row,released:false };
    if(s.reason==='expired'&&!row.expired)fail(409,'Reserva ainda não expirou');
    if(edge&&!s.source) {
      if (s.reason==='expired'&&row.source_kind!=='connection')
        fail(409,'Expiração da origem deve usar alerta ou grupo');
      await db.query(`UPDATE bubble_integrity.passenger_credit_connections SET cancelled_at=COALESCE(cancelled_at,now())
        WHERE passenger_id=$1 AND driver_id=$2 AND trip_id=$3`,[s.passenger,s.connection.driver,s.connection.trip]);
      // Leaving one driver conversation does not release an active alert/group.
      if(row.source_kind!=='connection')return {row,released:false,connection_cancelled:true};
    }
    const q=await db.query(`UPDATE bubble_integrity.passenger_credit_reservations
      SET state='released',finished_at=now() WHERE id=$1 RETURNING *`,[row.id]);
    await db.query('UPDATE bubble_integrity.wallets SET reserved_credits=reserved_credits-1 WHERE bubble_user_id=$1',[s.passenger]);
    return { row:q.rows[0],released:true };
  }
  return async function execute(action,data) {
    if (action==='wallet') {
      if(!bubbleId(data?.passenger_id)||data.actor_id!==data.passenger_id) fail(403,'Carteira não pertence ao solicitante');
      return transaction(async db=>summary(null,await wallet(db,data.passenger_id),false));
    }
    const s=subject(data,action);
    return transaction(async db=>{
      // All mutations take the passenger wallet first. The table CHECK also
      // prevents an existing top-up/admin/trip path from using held balance.
      const w=await wallet(db,s.passenger,true);
      const hash=digest({action,...s});
      const previous=(await db.query(`SELECT * FROM bubble_integrity.passenger_credit_events
        WHERE passenger_id=$1 AND event_id=$2`,[s.passenger,s.event])).rows[0];
      if(previous) {
        if(previous.request_digest!==hash)fail(409,'Evento já registrado com outros dados');
        requireCurrent(await link(db,s),s);
        const row=await canonical(db,s.passenger,await byId(db,s.passenger,previous.reservation_id));
        return summary(row,w,true,{event_state:previous.result_state,settlement_created:false});
      }
      const outcome=action==='reserve' ? {row:await reserve(db,s,w)}
        : action==='capture' ? await capture(db,s,w) : await release(db,s);
      const {row,...extra}=outcome;
      if(!row)fail(409,'Conexão sem reserva canônica');
      await db.query(`INSERT INTO bubble_integrity.passenger_credit_events
        (passenger_id,event_id,actor_id,action,request_digest,context,reservation_id,result_state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[s.passenger,s.event,s.actor,action,hash,
        JSON.stringify({source:s.source,connection:s.connection,origin:s.origin,reason:s.reason}),row.id,row.state]);
      return summary(row,await wallet(db,s.passenger),false,{event_state:row.state,...extra});
    });
  };
}
