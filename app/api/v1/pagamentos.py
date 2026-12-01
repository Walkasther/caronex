# Integração PIX/Cartão e Webhook Mercado Pago
# app/api/v1/pagamentos.py
import os
import hmac
import hashlib
from decimal import Decimal, InvalidOperation
import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.models.entities import Usuario, TransacaoCredito
from app.api.deps import get_current_user

router = APIRouter(prefix="/api/v1/pagamentos", tags=["Mercado Pago & Carteira"])

MP_ACCESS_TOKEN = os.getenv("MP_ACCESS_TOKEN", "APP_USR-SEU-TOKEN-AQUI")
MP_WEBHOOK_SECRET = os.getenv("MP_WEBHOOK_SECRET", "SEU_WEBHOOK_SECRET")
VALOR_UNITARIO_CREDITO = 1.00  # 1 Crédito = R$ 1,00


class CompraCreditosRequest(BaseModel):
    quantidade_creditos: int = Field(..., ge=1, le=500)
    meio_pagamento: str = Field(..., pattern="^(pix|cartao)$")
    token_cartao: str | None = None
    parcelas: int = 1
    payment_method_id: str | None = None  # ex: 'visa', 'master'


@router.post("/comprar-creditos")
async def criar_cobranca_creditos(
        payload: CompraCreditosRequest,
        db: AsyncSession = Depends(get_db),
        usuario: Usuario = Depends(get_current_user)
):
    valor_total = round(payload.quantidade_creditos * VALOR_UNITARIO_CREDITO, 2)

    mp_body = {
        "transaction_amount": valor_total,
        "description": f"Caronex - Recarga de {payload.quantidade_creditos} creditos",
        "payer": {
            "email": usuario.email,
            "first_name": usuario.nome.split(" ")[0]
        },
        "metadata": {
            "usuario_id": usuario.id,
            "quantidade_creditos": payload.quantidade_creditos
        }
    }

    if payload.meio_pagamento == "pix":
        mp_body["payment_method_id"] = "pix"
    else:
        if not payload.token_cartao or not payload.payment_method_id:
            raise HTTPException(status_code=400, detail="Token do cartão e bandeira são obrigatórios.")
        mp_body["token"] = payload.token_cartao
        mp_body["installments"] = payload.parcelas
        mp_body["payment_method_id"] = payload.payment_method_id

    headers = {
        "Authorization": f"Bearer {MP_ACCESS_TOKEN}",
        "X-Idempotency-Key": f"{usuario.id}-{payload.quantidade_creditos}-{os.urandom(8).hex()}"
    }

    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post("https://api.mercadopago.com/v1/payments", json=mp_body, headers=headers)
        if resp.status_code not in (200, 201):
            raise HTTPException(status_code=502, detail="Erro ao comunicar com o Mercado Pago.")
        mp_data = resp.json()

    payment_id = str(mp_data["id"])
    status_mp = mp_data["status"]  # pending, approved, rejected

    async with db.begin():
        # Registra a transação pendente (ou já aprovada no caso de cartão síncrono)
        stmt_user = select(Usuario).where(Usuario.id == usuario.id).with_for_update()
        user_locked = (await db.execute(stmt_user)).scalar_one()

        status_interno = "pendente"
        if status_mp == "approved":
            user_locked.saldo_creditos += payload.quantidade_creditos
            status_interno = "aprovada"

        transacao = TransacaoCredito(
            usuario_id=usuario.id,
            tipo="recarga_mp",
            quantidade=payload.quantidade_creditos,
            saldo_resultante=user_locked.saldo_creditos,
            referencia_transacao_mp=payment_id,
            status=status_interno
        )
        db.add(transacao)

    resposta = {
        "payment_id": payment_id,
        "status": status_interno,
        "valor_cobrado": valor_total,
        "quantidade_creditos": payload.quantidade_creditos
    }

    if payload.meio_pagamento == "pix":
        poi = mp_data.get("point_of_interaction", {}).get("transaction_data", {})
        resposta["qr_code_copia_e_cola"] = poi.get("qr_code")
        resposta["qr_code_base64"] = poi.get("qr_code_base64")

    return resposta


@router.post("/webhook/mercadopago")
async def webhook_mercadopago(
        request: Request,
        x_signature: str | None = Header(default=None),
        x_request_id: str | None = Header(default=None),
        db: AsyncSession = Depends(get_db)
):
    """
    Webhook oficial do Mercado Pago:
    1. Valida assinatura HMAC-SHA256.
    2. Consulta o pagamento diretamente na API do MP.
    3. Garante idempotência com SELECT ... FOR UPDATE para não creditar duas vezes.
    """
    # Nunca aceitar notificações quando a configuração de segurança está ausente.
    secret = os.getenv("MP_WEBHOOK_SECRET")
    token = os.getenv("MP_ACCESS_TOKEN")
    if not secret or secret == "SEU_WEBHOOK_SECRET" or not token or token == "APP_USR-SEU-TOKEN-AQUI":
        raise HTTPException(status_code=503, detail="Webhook não configurado.")
    data_id = request.query_params.get("data.id")
    if not data_id or not x_signature or not x_request_id:
        raise HTTPException(status_code=401, detail="Assinatura ausente.")
    try:
        pairs = [part.strip().split("=", 1) for part in x_signature.split(",")]
        if any(len(pair) != 2 for pair in pairs) or len({pair[0] for pair in pairs}) != len(pairs):
            raise ValueError
        values = dict(pairs)
        ts, v1 = values["ts"], values["v1"]
        if not ts.isdigit() or len(v1) != 64 or any(c not in "0123456789abcdefABCDEF" for c in v1):
            raise ValueError
    except (KeyError, ValueError):
        raise HTTPException(status_code=401, detail="Assinatura inválida.")
    manifest = f"id:{data_id};request-id:{x_request_id};ts:{ts};"
    expected = hmac.new(secret.encode(), manifest.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, v1.lower()):
        raise HTTPException(status_code=401, detail="Assinatura inválida.")
    body = await request.json()
    if not isinstance(body, dict) or not isinstance(body.get("data"), dict):
        raise HTTPException(status_code=400, detail="Notificação inválida.")
    if str(body["data"].get("id")) != data_id:
        raise HTTPException(status_code=400, detail="ID inconsistente.")
    action = body.get("action") or body.get("type")
    if "payment" not in str(action):
        return {"status": "ignored"}

    # Consulta estado real na API do Mercado Pago
    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.get(
            f"https://api.mercadopago.com/v1/payments/{data_id}",
            headers={"Authorization": f"Bearer {token}"}
        )
        if resp.status_code != 200:
            raise HTTPException(status_code=400, detail="Pagamento não encontrado no provedor.")
        payment_info = resp.json()

    status_mp = payment_info.get("status")

    async with db.begin():
        stmt_tx = (
            select(TransacaoCredito)
            .where(TransacaoCredito.referencia_transacao_mp == data_id)
            .with_for_update()
        )
        transacao = (await db.execute(stmt_tx)).scalar_one_or_none()

        if not transacao:
            return {"status": "transaction_not_registered"}

        metadata = payment_info.get("metadata") or {}
        try:
            paid = Decimal(str(payment_info["transaction_amount"]))
            expected_amount = Decimal(str(VALOR_UNITARIO_CREDITO)) * transacao.quantidade
        except (KeyError, InvalidOperation, TypeError):
            raise HTTPException(status_code=409, detail="Valor do pagamento inválido.")
        if (str(payment_info.get("id")) != data_id or
                payment_info.get("currency_id") != "BRL" or
                paid != expected_amount or
                str(metadata.get("usuario_id")) != str(transacao.usuario_id) or
                str(metadata.get("quantidade_creditos")) != str(transacao.quantidade)):
            raise HTTPException(status_code=409, detail="Pagamento não corresponde à recarga.")

        # Idempotência: se já foi aprovada anteriormente, ignora
        if transacao.status == "aprovada":
            return {"status": "already_processed"}

        if status_mp == "approved":
            stmt_user = select(Usuario).where(Usuario.id == transacao.usuario_id).with_for_update()
            usuario = (await db.execute(stmt_user)).scalar_one()

            usuario.saldo_creditos += transacao.quantidade
            transacao.status = "aprovada"
            transacao.saldo_resultante = usuario.saldo_creditos
        elif status_mp in ("rejected", "cancelled"):
            transacao.status = "falha"

    return {"status": "processed"}
