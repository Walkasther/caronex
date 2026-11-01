# Ponto de entrada FastAPI + APScheduler + WebSockets
# app/main.py
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from apscheduler.schedulers.asyncio import AsyncIOScheduler

from app.tasks.pool_matcher import agrupar_alertas_em_pacotes
from app.api.v1 import (
    auth,
    transacional,
    pagamentos,
    ws_chat,
    modulos_app,
    admin
)

scheduler = AsyncIOScheduler()

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Executa o agrupador de alertas em pacotes de 3-4 passageiros a cada 2 minutos
    scheduler.add_job(agrupar_alertas_em_pacotes, "interval", minutes=2, id="pool_matcher_job")
    scheduler.start()
    yield
    scheduler.shutdown()

app = FastAPI(
    title="Caronex API — Sua rota. Sua carona.",
    version="1.0.0",
    description="Backend Full Stack para Mobile (Android/iOS) e Painel Administrativo Web.",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Registro de todos os módulos da API
app.include_router(auth.router)
app.include_router(transacional.router)
app.include_router(pagamentos.router)
app.include_router(ws_chat.router)
app.include_router(modulos_app.router)
app.include_router(admin.router)

@app.get("/health", tags=["Infraestrutura"])
async def health_check():
    return {"status": "ok", "service": "Caronex API"}