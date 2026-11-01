# Aceite carona, Desbloqueio Alerta, Aceite Pacote
# app/api/v1/transacional.py
from datetime import datetime
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from app.core.database import get_db
from app.models.entities import (
    Usuario, Viagem, Solicitacao, AlertaPassageiro, PacoteViagem, TransacaoCredito, Mensagem
)
from app.api.deps import get_current_user

router = APIRouter(prefix="/api/v1/operacoes", tags=["Operações Transacionais"])

@router.post("/solicitacoes/{solicitacao_id}/aceitar")
async def aceitar_solicitacao_carona(
    solicitacao_id: str,
    db: AsyncSession = Depends(get_db),
    motorista: Usuario = Depends(get_current_user)
):
    """
    Aceita um passageiro na viagem:
    1. Trava a solicitação, a viagem e o registro do motorista (SELECT ... FOR UPDATE).
    2. Valida assentos disponíveis para impedir overbooking.
    3. Se for o 1º passageiro aceito (credito_debitado == False), debita 1 crédito do motorista.
    """
    async with db.begin():
        # 1. Lock na solicitação
        stmt_sol = select(Solicitacao).where(Solicitacao.id == solicitacao_id).with_for_update()
        solicitacao = (await db.execute(stmt_sol)).scalar_one_or_none()
        if not solicitacao or solicitacao.status != "pendente":
            raise HTTPException(status_code=400, detail="Solicitação inválida ou já processada.")

        # 2. Lock na viagem
        stmt_viagem = select(Viagem).where(Viagem.id == solicitacao.viagem_id).with_for_update()
        viagem = (await db.execute(stmt_viagem)).scalar_one_or_none()
        if not viagem or viagem.motorista_id != motorista.id:
            raise HTTPException(status_code=403, detail="Acesso negado à viagem.")
        if viagem.status not in ("publicada",):
            raise HTTPException(status_code=400, detail="A viagem não está aceitando novos passageiros.")
        if viagem.vagas_disponiveis < solicitacao.quantidade_vagas:
            raise HTTPException(status_code=409, detail="Vagas insuficientes no veículo.")

        # 3. Verifica se precisa debitar o 1º crédito da viagem (Débito Sob Demanda)
        if not viagem.credito_debitado:
            stmt_user = select(Usuario).where(Usuario.id == motorista.id).with_for_update()
            user_locked = (await db.execute(stmt_user)).scalar_one()

            if user_locked.saldo_creditos < 1:
                raise HTTPException(
                    status_code=status.HTTP_402_PAYMENT_REQUIRED,
                    detail="Saldo insuficiente. Recarregue no mínimo 1 crédito para aceitar o primeiro passageiro."
                )

            user_locked.saldo_creditos -= 1
            viagem.credito_debitado = True

            db.add(TransacaoCredito(
                usuario_id=user_locked.id,
                tipo="consumo_match",
                quantidade=-1,
                saldo_resultante=user_locked.saldo_creditos,
                status="aprovada"
            ))

        # 4. Atualiza assentos e status
        viagem.vagas_disponiveis -= solicitacao.quantidade_vagas
        if viagem.vagas_disponiveis == 0:
            viagem.status = "lotada"

        solicitacao.status = "aceita"
        solicitacao.respondida_em = datetime.utcnow()

    return {
        "mensagem": "Passageiro confirmado com sucesso.",
        "vagas_restantes": viagem.vagas_disponiveis,
        "credito_debitado_nesta_operacao": True
    }


@router.post("/alertas/{alerta_id}/desbloquear-contato")
async def desbloquear_contato_alerta(
    alerta_id: str,
    mensagem_inicial: str,
    db: AsyncSession = Depends(get_db),
    motorista: Usuario = Depends(get_current_user)
):
    """
    Motorista visualiza um Alerta Gratuito de Passageiro e decide iniciar conversa:
    Consome atomicamente 1 crédito e abre o canal de chat direto.
    """
    async with db.begin():
        stmt_alerta = select(AlertaPassageiro).where(AlertaPassageiro.id == alerta_id).with_for_update()
        alerta = (await db.execute(stmt_alerta)).scalar_one_or_none()

        if not alerta or alerta.status != "ativo":
            raise HTTPException(status_code=404, detail="Alerta não está mais disponível.")
        if alerta.passageiro_id == motorista.id:
            raise HTTPException(status_code=400, detail="Não é permitido responder ao próprio alerta.")

        stmt_mot = select(Usuario).where(Usuario.id == motorista.id).with_for_update()
        mot_locked = (await db.execute(stmt_mot)).scalar_one()

        if mot_locked.saldo_creditos < 1:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail="Você precisa de 1 crédito para abrir contato com este passageiro."
            )

        # Debita 1 crédito
        mot_locked.saldo_creditos -= 1
        db.add(TransacaoCredito(
            usuario_id=mot_locked.id,
            tipo="consumo_contato_alerta",
            quantidade=-1,
            saldo_resultante=mot_locked.saldo_creditos,
            status="aprovada"
        ))

        # Cria a primeira mensagem que habilita o chat entre ambos
        nova_msg = Mensagem(
            contexto_tipo="alerta_direto",
            referencia_id=alerta.id,
            remetente_id=mot_locked.id,
            destinatario_id=alerta.passageiro_id,
            conteudo=mensagem_inicial
        )
        db.add(nova_msg)

    return {
        "mensagem": "Contato desbloqueado e mensagem enviada.",
        "saldo_atual": mot_locked.saldo_creditos,
        "alerta_id": alerta.id
    }


@router.post("/pacotes/{pacote_id}/aceitar")
async def aceitar_pacote_passageiros(
    pacote_id: str,
    db: AsyncSession = Depends(get_db),
    motorista: Usuario = Depends(get_current_user)
):
    """
    Aceite de lote fechado de passageiros (3 a 4 pessoas):
    Debita 1 crédito (Ceilândia/Taguatinga) ou 2 créditos (Brasília - Plano Piloto).
    """
    async with db.begin():
        stmt_pacote = select(PacoteViagem).where(PacoteViagem.id == pacote_id).with_for_update()
        pacote = (await db.execute(stmt_pacote)).scalar_one_or_none()

        if not pacote or pacote.status != "disponivel":
            raise HTTPException(status_code=409, detail="Pacote indisponível ou já aceito por outro motorista.")

        stmt_mot = select(Usuario).where(Usuario.id == motorista.id).with_for_update()
        mot_locked = (await db.execute(stmt_mot)).scalar_one()

        if mot_locked.saldo_creditos < pacote.custo_creditos:
            raise HTTPException(
                status_code=status.HTTP_402_PAYMENT_REQUIRED,
                detail=f"Saldo insuficiente. Este pacote exige {pacote.custo_creditos} crédito(s)."
            )

        # Debita os créditos correspondentes à rota (1 ou 2 créditos)
        mot_locked.saldo_creditos -= pacote.custo_creditos
        pacote.status = "aceito"
        pacote.motorista_aceitou_id = mot_locked.id

        db.add(TransacaoCredito(
            usuario_id=mot_locked.id,
            tipo="consumo_pacote",
            quantidade=-pacote.custo_creditos,
            saldo_resultante=mot_locked.saldo_creditos,
            status="aprovada"
        ))

        # Atualiza todos os alertas vinculados para 'atendido'
        stmt_alertas = select(AlertaPassageiro).where(AlertaPassageiro.pacote_id == pacote.id).with_for_update()
        alertas_pacote = (await db.execute(stmt_alertas)).scalars().all()
        for al in alertas_pacote:
            al.status = "atendido"

    return {
        "mensagem": "Pacote de passageiros aceito com sucesso!",
        "creditos_debitados": pacote.custo_creditos,
        "saldo_restante": mot_locked.saldo_creditos,
        "total_passageiros": pacote.total_passageiros
    }