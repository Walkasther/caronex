# app/api/v1/admin.py
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.models.entities import (
    Usuario, Veiculo, Viagem, Solicitacao, Denuncia, Rota, TransacaoCredito
)
from app.api.deps import get_current_admin

router = APIRouter(prefix="/api/v1/admin", tags=["Painel Administrativo (UC-18)"])

class AtualizarStatusUsuarioSchema(BaseModel):
    status: str = Field(..., pattern="^(ativo|suspenso|inativo)$")

class ModeracaoDenunciaSchema(BaseModel):
    status: str = Field(..., pattern="^(aberta|em_analise|resolvida|arquivada)$")

class AtualizarTarifaRotaSchema(BaseModel):
    custo_creditos_pacote: int = Field(..., ge=1, le=20)
    ativa: bool = True

@router.get("/dashboard")
async def obter_indicadores_gerais(
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    """Tela 22: Indicadores operacionais de usuários, viagens, solicitações e denúncias."""
    total_usuarios = (await db.execute(select(func.count(Usuario.id)))).scalar() or 0
    total_viagens = (await db.execute(select(func.count(Viagem.id)))).scalar() or 0
    total_solicitacoes = (await db.execute(select(func.count(Solicitacao.id)))).scalar() or 0
    denuncias_abertas = (await db.execute(
        select(func.count(Denuncia.id)).where(Denuncia.status == "aberta")
    )).scalar() or 0

    return {
        "total_usuarios": total_usuarios,
        "total_viagens": total_viagens,
        "total_solicitacoes": total_solicitacoes,
        "denuncias_abertas": denuncias_abertas
    }

@router.get("/usuarios")
async def listar_usuarios_admin(
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    stmt = select(Usuario).order_by(Usuario.criado_em.desc()).limit(100)
    return (await db.execute(stmt)).scalars().all()

@router.patch("/usuarios/{usuario_id}/status")
async def alterar_status_usuario(
    usuario_id: str,
    payload: AtualizarStatusUsuarioSchema,
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    """Tela 23 / RF-044: Suspender ou reativar contas de usuários."""
    user = (await db.execute(select(Usuario).where(Usuario.id == usuario_id))).scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="Usuário não encontrado.")
    user.status = payload.status
    await db.commit()
    return {"id": user.id, "novo_status": user.status}

@router.patch("/veiculos/{veiculo_id}/verificar")
async def aprovar_verificacao_veiculo(
    veiculo_id: str,
    verificado: bool,
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    """Tela 24 / RF-009: Aprovar verificação de veículo de motorista."""
    veic = (await db.execute(select(Veiculo).where(Veiculo.id == veiculo_id))).scalar_one_or_none()
    if not veic:
        raise HTTPException(status_code=404, detail="Veículo não encontrado.")
    veic.verificado = verificado
    await db.commit()
    return {"id": veic.id, "verificado": veic.verificado}

@router.get("/denuncias")
async def listar_denuncias_admin(
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    stmt = select(Denuncia).order_by(Denuncia.criada_em.desc())
    return (await db.execute(stmt)).scalars().all()

@router.patch("/denuncias/{denuncia_id}")
async def moderar_denuncia(
    denuncia_id: str,
    payload: ModeracaoDenunciaSchema,
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    """Tela 26 / RF-036: Atualiza o estado de uma denúncia após análise da moderação."""
    den = (await db.execute(select(Denuncia).where(Denuncia.id == denuncia_id))).scalar_one_or_none()
    if not den:
        raise HTTPException(status_code=404, detail="Denúncia não encontrada.")
    den.status = payload.status
    await db.commit()
    return {"id": den.id, "status": den.status}

@router.put("/rotas/{rota_id}/tarifa")
async def configurar_tarifa_rota(
    rota_id: str,
    payload: AtualizarTarifaRotaSchema,
    db: AsyncSession = Depends(get_db),
    admin: Usuario = Depends(get_current_admin)
):
    """Tela 27 / RF-038: Configura o custo de créditos e ativação por sentido de rota."""
    rota = (await db.execute(select(Rota).where(Rota.id == rota_id))).scalar_one_or_none()
    if not rota:
        raise HTTPException(status_code=404, detail="Rota não encontrada.")
    rota.custo_creditos_pacote = payload.custo_creditos_pacote
    rota.ativa = payload.ativa
    await db.commit()
    return {
        "id": rota.id,
        "custo_creditos_pacote": rota.custo_creditos_pacote,
        "ativa": rota.ativa
    }