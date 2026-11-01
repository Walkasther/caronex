# app/api/v1/auth.py
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.security import get_password_hash, verify_password, create_access_token, create_refresh_token
from app.models.entities import Usuario
from app.api.deps import get_current_user

router = APIRouter(prefix="/api/v1/auth", tags=["Autenticação & Conta"])

class CadastroRequest(BaseModel):
    nome: str = Field(..., min_length=3, max_length=120)
    email: EmailStr
    telefone: str = Field(..., min_length=10, max_length=25)
    senha: str = Field(..., min_length=6)
    aceite_termos: bool = Field(..., description="RF-005: Aceite obrigatório dos termos e LGPD")

class LoginRequest(BaseModel):
    email: EmailStr
    senha: str

@router.post("/cadastro", status_code=status.HTTP_201_CREATED)
async def registrar_usuario(payload: CadastroRequest, db: AsyncSession = Depends(get_db)):
    if not payload.aceite_termos:
        raise HTTPException(status_code=400, detail="É obrigatório aceitar os Termos de Uso e Privacidade.")

    existente = (await db.execute(select(Usuario).where(Usuario.email == payload.email))).scalar_one_or_none()
    if existente:
        raise HTTPException(status_code=409, detail="E-mail já cadastrado. Recupere o acesso ou faça login.")

    novo_usuario = Usuario(
        nome=payload.nome.strip(),
        email=payload.email.lower(),
        telefone=payload.telefone.strip(),
        senha_hash=get_password_hash(payload.senha),
        saldo_creditos=0,
        status="ativo"
    )
    db.add(novo_usuario)
    await db.commit()
    await db.refresh(novo_usuario)

    return {
        "id": novo_usuario.id,
        "nome": novo_usuario.nome,
        "access_token": create_access_token(novo_usuario.id),
        "refresh_token": create_refresh_token(novo_usuario.id)
    }

@router.post("/login")
async def login(payload: LoginRequest, db: AsyncSession = Depends(get_db)):
    stmt = select(Usuario).where(Usuario.email == payload.email.lower())
    user = (await db.execute(stmt)).scalar_one_or_none()

    if not user or not verify_password(payload.senha, user.senha_hash):
        raise HTTPException(status_code=401, detail="E-mail ou senha inválidos.")
    if user.status != "ativo":
        raise HTTPException(status_code=403, detail=f"Conta {user.status}.")

    is_adm = getattr(user, "is_admin", False)
    return {
        "access_token": create_access_token(user.id, is_admin=is_adm),
        "refresh_token": create_refresh_token(user.id),
        "usuario": {
            "id": user.id,
            "nome": user.nome,
            "email": user.email,
            "saldo_creditos": user.saldo_creditos,
            "is_admin": is_adm
        }
    }

@router.get("/me")
async def obter_perfil(usuario: Usuario = Depends(get_current_user)):
    return {
        "id": usuario.id,
        "nome": usuario.nome,
        "email": usuario.email,
        "telefone": usuario.telefone,
        "saldo_creditos": usuario.saldo_creditos,
        "status": usuario.status,
        "is_admin": getattr(usuario, "is_admin", False)
    }