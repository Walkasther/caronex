# app/api/v1/modulos_app.py
from datetime import datetime
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select, or_
from sqlalchemy.orm import aliased
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.models.entities import (
    Usuario, Veiculo, Local, Rota, Viagem, Solicitacao, Avaliacao, Denuncia, Notificacao
)
from app.api.deps import get_current_user

router = APIRouter(prefix="/api/v1/app", tags=["Módulos Passageiro & Motorista"])

# --- SCHEMAS ---
class VeiculoSchema(BaseModel):
    marca: str = Field(..., min_length=2, max_length=60)
    modelo: str = Field(..., min_length=2, max_length=80)
    cor: str = Field(..., min_length=3, max_length=40)
    placa: str = Field(..., min_length=7, max_length=10)
    capacidade_passageiros: int = Field(..., ge=1, le=8)

class CriarViagemSchema(BaseModel):
    veiculo_id: str
    rota_id: str
    partida_em: datetime
    vagas_totais: int = Field(..., ge=1, le=8)
    observacoes: str | None = None

class CriarSolicitacaoSchema(BaseModel):
    viagem_id: str
    quantidade_vagas: int = Field(default=1, ge=1, le=4)

class AvaliacaoSchema(BaseModel):
    viagem_id: str
    avaliado_id: str
    nota: int = Field(..., ge=1, le=5)
    comentario: str | None = None

class DenunciaSchema(BaseModel):
    denunciado_id: str
    viagem_id: str | None = None
    motivo: str = Field(..., min_length=3, max_length=100)
    descricao: str | None = None

# --- FUNÇÃO AUXILIAR DE NOTIFICAÇÃO (RF-030 / UC-14) ---
async def criar_notificacao(db: AsyncSession, usuario_id: str, titulo: str, mensagem: str):
    db.add(Notificacao(usuario_id=usuario_id, titulo=titulo, mensagem=mensagem))

# --- 1. ROTAS DIRECIONAIS OFICIAIS ---
@router.get("/rotas")
async def listar_rotas_ativas(db: AsyncSession = Depends(get_db)):
    Origem = aliased(Local)
    Destino = aliased(Local)
    stmt = (
        select(Rota, Origem.nome.label("origem_nome"), Destino.nome.label("destino_nome"))
        .join(Origem, Origem.id == Rota.origem_id)
        .join(Destino, Destino.id == Rota.destino_id)
        .where(Rota.ativa == True)
    )
    rows = (await db.execute(stmt)).all()
    return [
        {
            "id": r.Rota.id,
            "origem_id": r.Rota.origem_id,
            "destino_id": r.Rota.destino_id,
            "origem_nome": r.origem_nome,
            "destino_nome": r.destino_nome,
            "custo_creditos_pacote": r.Rota.custo_creditos_pacote
        }
        for r in rows
    ]

# --- 2. GESTÃO DE VEÍCULOS (RF-007, RF-008, UC-04) ---
@router.get("/veiculos")
async def listar_meus_veiculos(
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    stmt = select(Veiculo).where(Veiculo.proprietario_id == usuario.id)
    return (await db.execute(stmt)).scalars().all()

@router.post("/veiculos", status_code=status.HTTP_201_CREATED)
async def cadastrar_veiculo(
    payload: VeiculoSchema,
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    placa_norm = payload.placa.upper().replace("-", "").strip()
    existente = (await db.execute(select(Veiculo).where(Veiculo.placa == placa_norm))).scalar_one_or_none()
    if existente:
        raise HTTPException(status_code=409, detail="Placa já cadastrada no sistema.")

    novo = Veiculo(
        proprietario_id=usuario.id,
        marca=payload.marca.strip(),
        modelo=payload.modelo.strip(),
        cor=payload.cor.strip(),
        placa=placa_norm,
        capacidade_passageiros=payload.capacidade_passageiros
    )
    db.add(novo)
    await db.commit()
    await db.refresh(novo)
    return novo

@router.put("/veiculos/{veiculo_id}")
async def atualizar_veiculo(
    veiculo_id: str,
    payload: VeiculoSchema,
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    veic = (await db.execute(
        select(Veiculo).where(Veiculo.id == veiculo_id, Veiculo.proprietario_id == usuario.id)
    )).scalar_one_or_none()
    if not veic:
        raise HTTPException(status_code=404, detail="Veículo não encontrado.")

    veic.marca = payload.marca.strip()
    veic.modelo = payload.modelo.strip()
    veic.cor = payload.cor.strip()
    veic.placa = payload.placa.upper().replace("-", "").strip()
    veic.capacidade_passageiros = payload.capacidade_passageiros
    await db.commit()
    return veic

# --- 3. PUBLICAÇÃO E GESTÃO DE VIAGENS (RF-010 a RF-020, UC-05 a UC-08, UC-15) ---
@router.post("/viagens", status_code=status.HTTP_201_CREATED)
async def publicar_viagem(
    payload: CriarViagemSchema,
    db: AsyncSession = Depends(get_db),
    motorista: Usuario = Depends(get_current_user)
):
    veiculo = (await db.execute(
        select(Veiculo).where(Veiculo.id == payload.veiculo_id, Veiculo.proprietario_id == motorista.id)
    )).scalar_one_or_none()
    if not veiculo:
        raise HTTPException(status_code=403, detail="Veículo inválido ou não pertence ao motorista.")

    # RN-002: Impede publicar mais assentos do que a capacidade do veículo
    if payload.vagas_totais > veiculo.capacidade_passageiros:
        raise HTTPException(
            status_code=400,
            detail=f"O veículo comporta no máximo {veiculo.capacidade_passageiros} passageiros."
        )

    rota = (await db.execute(select(Rota).where(Rota.id == payload.rota_id, Rota.ativa == True))).scalar_one_or_none()
    if not rota:
        raise HTTPException(status_code=400, detail="Rota inativa ou inexistente.")

    viagem = Viagem(
        motorista_id=motorista.id,
        veiculo_id=veiculo.id,
        rota_id=rota.id,
        partida_em=payload.partida_em,
        vagas_totais=payload.vagas_totais,
        vagas_disponiveis=payload.vagas_totais,
        status="publicada",
        credito_debitado=False,
        observacoes=payload.observacoes
    )
    db.add(viagem)
    await db.commit()
    await db.refresh(viagem)
    return viagem

@router.get("/minhas-viagens")
async def listar_minhas_viagens_e_solicitacoes(
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    """UC-11: Retorna as viagens publicadas pelo motorista e as solicitações feitas como passageiro."""
    viagens_mot = (await db.execute(
        select(Viagem).where(Viagem.motorista_id == usuario.id).order_by(Viagem.partida_em.desc())
    )).scalars().all()

    solicitacoes_pass = (await db.execute(
        select(Solicitacao).where(Solicitacao.passageiro_id == usuario.id).order_by(Solicitacao.criada_em.desc())
    )).scalars().all()

    # Busca solicitações recebidas nas viagens do motorista (UC-10)
    ids_viagens = [v.id for v in viagens_mot]
    solicitacoes_recebidas = []
    if ids_viagens:
        solicitacoes_recebidas = (await db.execute(
            select(Solicitacao).where(Solicitacao.viagem_id.in_(ids_viagens))
        )).scalars().all()

    return {
        "como_motorista": viagens_mot,
        "solicitacoes_recebidas": solicitacoes_recebidas,
        "como_passageiro": solicitacoes_pass
    }

# --- 4. SOLICITAÇÃO, RECUSA, CANCELAMENTO E CONCLUSÃO (UC-09, UC-10, UC-12, UC-15) ---
@router.post("/solicitacoes", status_code=status.HTTP_201_CREATED)
async def solicitar_vaga(
    payload: CriarSolicitacaoSchema,
    db: AsyncSession = Depends(get_db),
    passageiro: Usuario = Depends(get_current_user)
):
    async with db.begin():
        viagem = (await db.execute(
            select(Viagem).where(Viagem.id == payload.viagem_id).with_for_update()
        )).scalar_one_or_none()
        if not viagem or viagem.status != "publicada":
            raise HTTPException(status_code=400, detail="Viagem indisponível para solicitação.")
        if viagem.motorista_id == passageiro.id:
            raise HTTPException(status_code=400, detail="Você é o motorista desta viagem.")
        if viagem.vagas_disponiveis < payload.quantidade_vagas:
            raise HTTPException(status_code=409, detail="Não há assentos suficientes.")

        nova_sol = Solicitacao(
            viagem_id=viagem.id,
            passageiro_id=passageiro.id,
            quantidade_vagas=payload.quantidade_vagas,
            status="pendente"
        )
        db.add(nova_sol)
        await criar_notificacao(
            db,
            viagem.motorista_id,
            "Nova Solicitação de Carona",
            f"{passageiro.nome} solicitou {payload.quantidade_vagas} vaga(s) na sua viagem."
        )
    return {"mensagem": "Solicitação enviada e aguardando confirmação do motorista."}

@router.post("/solicitacoes/{solicitacao_id}/recusar")
async def recusar_solicitacao(
    solicitacao_id: str,
    db: AsyncSession = Depends(get_db),
    motorista: Usuario = Depends(get_current_user)
):
    async with db.begin():
        sol = (await db.execute(
            select(Solicitacao).where(Solicitacao.id == solicitacao_id).with_for_update()
        )).scalar_one_or_none()
        if not sol or sol.status != "pendente":
            raise HTTPException(status_code=400, detail="Solicitação não está pendente.")

        viagem = (await db.execute(select(Viagem).where(Viagem.id == sol.viagem_id))).scalar_one()
        if viagem.motorista_id != motorista.id:
            raise HTTPException(status_code=403, detail="Sem permissão.")

        sol.status = "recusada"
        sol.respondida_em = datetime.utcnow()
        await criar_notificacao(
            db, sol.passageiro_id, "Solicitação não atendida", "O motorista não pôde aceitar sua solicitação."
        )
    return {"status": "recusada"}

@router.post("/solicitacoes/{solicitacao_id}/cancelar")
async def cancelar_solicitacao(
    solicitacao_id: str,
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    """RF-025 / UC-12: Cancela solicitação e devolve os assentos à viagem caso já estivesse aceita."""
    async with db.begin():
        sol = (await db.execute(
            select(Solicitacao).where(Solicitacao.id == solicitacao_id).with_for_update()
        )).scalar_one_or_none()
        if not sol or sol.status in ("cancelada", "recusada"):
            raise HTTPException(status_code=400, detail="Solicitação já encerrada.")

        viagem = (await db.execute(
            select(Viagem).where(Viagem.id == sol.viagem_id).with_for_update()
        )).scalar_one()

        if usuario.id not in (sol.passageiro_id, viagem.motorista_id):
            raise HTTPException(status_code=403, detail="Não autorizado.")

        if sol.status == "aceita":
            viagem.vagas_disponiveis = min(viagem.vagas_totais, viagem.vagas_disponiveis + sol.quantidade_vagas)
            if viagem.status == "lotada" and viagem.vagas_disponiveis > 0:
                viagem.status = "publicada"

        sol.status = "cancelada"
        destinatario_aviso = viagem.motorista_id if usuario.id == sol.passageiro_id else sol.passageiro_id
        await criar_notificacao(
            db, destinatario_aviso, "Solicitação Cancelada", "Uma participação na viagem foi cancelada."
        )
    return {"status": "cancelada", "vagas_disponiveis": viagem.vagas_disponiveis}

@router.post("/viagens/{viagem_id}/concluir")
async def concluir_viagem(
    viagem_id: str,
    db: AsyncSession = Depends(get_db),
    motorista: Usuario = Depends(get_current_user)
):
    """RF-033 / UC-15: Marca a viagem como concluída e habilita avaliações."""
    async with db.begin():
        viagem = (await db.execute(
            select(Viagem).where(Viagem.id == viagem_id, Viagem.motorista_id == motorista.id).with_for_update()
        )).scalar_one_or_none()
        if not viagem:
            raise HTTPException(status_code=404, detail="Viagem não encontrada.")
        viagem.status = "concluida"
    return {"status": "concluida"}

# --- 5. AVALIAÇÕES E DENÚNCIAS (RF-034, RF-035, UC-16, UC-17) ---
@router.post("/avaliacoes", status_code=status.HTTP_201_CREATED)
async def registrar_avaliacao(
    payload: AvaliacaoSchema,
    db: AsyncSession = Depends(get_db),
    avaliador: Usuario = Depends(get_current_user)
):
    if avaliador.id == payload.avaliado_id:
        raise HTTPException(status_code=400, detail="Autoavaliação não permitida.")

    viagem = (await db.execute(select(Viagem).where(Viagem.id == payload.viagem_id))).scalar_one_or_none()
    if not viagem or viagem.status != "concluida":
        raise HTTPException(status_code=400, detail="Apenas viagens concluídas podem ser avaliadas (RF-034).")

    av = Avaliacao(
        viagem_id=payload.viagem_id,
        avaliador_id=avaliador.id,
        avaliado_id=payload.avaliado_id,
        nota=payload.nota,
        comentario=payload.comentario
    )
    db.add(av)
    await db.commit()
    return {"mensagem": "Avaliação registrada com sucesso."}

@router.post("/denuncias", status_code=status.HTTP_201_CREATED)
async def registrar_denuncia(
    payload: DenunciaSchema,
    db: AsyncSession = Depends(get_db),
    denunciante: Usuario = Depends(get_current_user)
):
    if denunciante.id == payload.denunciado_id:
        raise HTTPException(status_code=400, detail="Não é possível denunciar a própria conta.")

    den = Denuncia(
        denunciante_id=denunciante.id,
        denunciado_id=payload.denunciado_id,
        viagem_id=payload.viagem_id,
        motivo=payload.motivo.strip(),
        descricao=payload.descricao,
        status="aberta"
    )
    db.add(den)
    await db.commit()
    return {"mensagem": "Denúncia encaminhada para a moderação do Caronex."}

# --- 6. CENTRAL DE NOTIFICAÇÕES (UC-14) ---
@router.get("/notificacoes")
async def listar_notificacoes(
    db: AsyncSession = Depends(get_db),
    usuario: Usuario = Depends(get_current_user)
):
    stmt = (
        select(Notificacao)
        .where(Notificacao.usuario_id == usuario.id)
        .order_by(Notificacao.criada_em.desc())
        .limit(50)
    )
    return (await db.execute(stmt)).scalars().all()