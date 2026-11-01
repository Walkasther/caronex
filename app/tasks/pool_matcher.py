# Job agendado para agrupar Alertas em Pacotes
# app/tasks/pool_matcher.py
from datetime import timedelta
from sqlalchemy import select
from app.core.database import AsyncSessionLocal
from app.models.entities import AlertaPassageiro, Rota, PacoteViagem

async def agrupar_alertas_em_pacotes():
    """
    Job executado periodicamente em background (APScheduler):
    Busca alertas ativos na mesma rota dentro de uma janela de 45 minutos
    e forma pacotes fechados de 3 a 4 passageiros.
    """
    async with AsyncSessionLocal() as db:
        async with db.begin():
            rotas = (await db.execute(select(Rota).where(Rota.ativa == True))).scalars().all()

            for rota in rotas:
                stmt_alertas = (
                    select(AlertaPassageiro)
                    .where(
                        AlertaPassageiro.rota_id == rota.id,
                        AlertaPassageiro.status == "ativo",
                        AlertaPassageiro.vagas_desejadas == 1
                    )
                    .order_by(AlertaPassageiro.data_prevista.asc())
                    .with_for_update(skip_locked=True)
                )
                alertas = list((await db.execute(stmt_alertas)).scalars().all())

                i = 0
                while i < len(alertas):
                    base = alertas[i]
                    janela_fim = base.data_prevista + timedelta(minutes=45)
                    grupo = [base]

                    for j in range(i + 1, len(alertas)):
                        candidato = alertas[j]
                        if candidato.data_prevista <= janela_fim and candidato.passageiro_id not in [a.passageiro_id for a in grupo]:
                            grupo.append(candidato)
                            if len(grupo) == 4:
                                break

                    # Se formou lote de 3 ou 4 passageiros compatíveis, gera o Pacote
                    if len(grupo) >= 3:
                        novo_pacote = PacoteViagem(
                            rota_id=rota.id,
                            total_passageiros=len(grupo),
                            custo_creditos=rota.custo_creditos_pacote, # 1 (Ceilândia/Taguatinga) ou 2 (Brasília)
                            status="disponivel"
                        )
                        db.add(novo_pacote)
                        await db.flush()

                        for item in grupo:
                            item.status = "em_pacote"
                            item.pacote_id = novo_pacote.id

                        i += len(grupo)
                    else:
                        i += 1