# WebSockets para Chat e Notificações
# app/api/v1/ws_chat.py
import json
from datetime import datetime
from fastapi import APIRouter, WebSocket, WebSocketDisconnect, Depends, HTTPException, Query
from sqlalchemy import select, or_, and_
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import AsyncSessionLocal, get_db
from app.core.security import decode_token
from app.models.entities import Mensagem, Solicitacao, Viagem, AlertaPassageiro, Usuario
from app.api.deps import get_current_user

router = APIRouter(prefix="/api/v1/chat", tags=["Chat & Tempo Real (UC-13)"])

class ConnectionManager:
    def __init__(self):
        # Mapeia usuario_id -> lista de conexões WebSocket ativas
        self.active_connections: dict[str, list[WebSocket]] = {}

    async def connect(self, user_id: str, websocket: WebSocket):
        await websocket.accept()
        self.active_connections.setdefault(user_id, []).append(websocket)

    def disconnect(self, user_id: str, websocket: WebSocket):
        if user_id in self.active_connections:
            self.active_connections[user_id].remove(websocket)
            if not self.active_connections[user_id]:
                del self.active_connections[user_id]

    async def send_to_user(self, user_id: str, payload: dict):
        for ws in self.active_connections.get(user_id, []):
            await ws.send_text(json.dumps(payload, default=str))

manager = ConnectionManager()

async def validar_participante_conversa(
    db: AsyncSession, usuario_id: str, contexto_tipo: str, referencia_id: str
) -> str:
    """
    RF-028 e RF-029: Verifica se o remetente pertence à solicitação ou ao alerta
    e retorna o ID do destinatário legítimo.
    """
    if contexto_tipo == "solicitacao":
        stmt = (
            select(Solicitacao, Viagem)
            .join(Viagem, Viagem.id == Solicitacao.viagem_id)
            .where(Solicitacao.id == referencia_id)
        )
        row = (await db.execute(stmt)).first()
        if not row:
            raise HTTPException(status_code=404, detail="Solicitação não encontrada.")
        sol, viagem = row
        if usuario_id == sol.passageiro_id:
            return viagem.motorista_id
        elif usuario_id == viagem.motorista_id:
            return sol.passageiro_id
        raise HTTPException(status_code=403, detail="Acesso negado a esta conversa.")

    elif contexto_tipo == "alerta_direto":
        alerta = (await db.execute(
            select(AlertaPassageiro).where(AlertaPassageiro.id == referencia_id)
        )).scalar_one_or_none()
        if not alerta:
            raise HTTPException(status_code=404, detail="Alerta não encontrado.")
        # Busca a primeira mensagem de desbloqueio para identificar o motorista autorizado
        msg_inicial = (await db.execute(
            select(Mensagem).where(
                Mensagem.contexto_tipo == "alerta_direto",
                Mensagem.referencia_id == referencia_id
            ).order_by(Mensagem.enviada_em.asc())
        )).scalars().first()
        if not msg_inicial:
            raise HTTPException(status_code=403, detail="Contato do alerta ainda não foi desbloqueado.")
        participantes = {alerta.passageiro_id, msg_inicial.remetente_id}
        if usuario_id not in participantes:
            raise HTTPException(status_code=403, detail="Você não participa deste chat.")
        return (participantes - {usuario_id}).pop()

    raise HTTPException(status_code=400, detail="Contexto inválido.")

@router.get("/historico/{contexto_tipo}/{referencia_id}")
async def listar_historico_mensagens(
    contexto_tipo: str,
    referencia_id: str,
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    await validar_participante_conversa(db, usuario.id, contexto_tipo, referencia_id)
    stmt = (
        select(Mensagem)
        .where(
            Mensagem.contexto_tipo == contexto_tipo,
            Mensagem.referencia_id == referencia_id
        )
        .order_by(Mensagem.enviada_em.asc())
    )
    msgs = (await db.execute(stmt)).scalars().all()
    return [
        {
            "id": m.id,
            "remetente_id": m.remetente_id,
            "destinatario_id": m.destinatario_id,
            "conteudo": m.conteudo,
            "enviada_em": m.enviada_em.isoformat()
        }
        for m in msgs
    ]

@router.websocket("/ws")
async def websocket_chat_endpoint(websocket: WebSocket, token: str = Query(...)):
    try:
        payload = decode_token(token)
        user_id: str = payload.get("sub")
        if not user_id:
            await websocket.close(code=1008)
            return
    except Exception:
        await websocket.close(code=1008)
        return

    await manager.connect(user_id, websocket)
    try:
        while True:
            raw_data = await websocket.receive_text()
            data = json.loads(raw_data)
            contexto_tipo = data.get("contexto_tipo")
            referencia_id = data.get("referencia_id")
            conteudo = (data.get("conteudo") or "").strip()

            if not conteudo:
                continue

            async with AsyncSessionLocal() as db:
                destinatario_id = await validar_participante_conversa(
                    db, user_id, contexto_tipo, referencia_id
                )
                nova_msg = Mensagem(
                    contexto_tipo=contexto_tipo,
                    referencia_id=referencia_id,
                    remetente_id=user_id,
                    destinatario_id=destinatario_id,
                    conteudo=conteudo,
                    enviada_em=datetime.utcnow()
                )
                db.add(nova_msg)
                await db.commit()
                await db.refresh(nova_msg)

                evento = {
                    "id": nova_msg.id,
                    "contexto_tipo": contexto_tipo,
                    "referencia_id": referencia_id,
                    "remetente_id": user_id,
                    "destinatario_id": destinatario_id,
                    "conteudo": conteudo,
                    "enviada_em": nova_msg.enviada_em.isoformat()
                }

            # Envia em tempo real para o destinatário e confirma para o remetente
            await manager.send_to_user(destinatario_id, evento)
            await manager.send_to_user(user_id, evento)

    except WebSocketDisconnect:
        manager.disconnect(user_id, websocket)