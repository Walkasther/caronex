# Schemas Pydantic v2
# caronex_backend/app/schemas/dto.py
from datetime import datetime
from pydantic import BaseModel, EmailStr, Field, ConfigDict, model_validator


# ============================================================================
# 1. USUÁRIOS & AUTENTICAÇÃO
# ============================================================================
class UsuarioCreateDTO(BaseModel):
    nome: str = Field(..., min_length=3, max_length=120)
    email: EmailStr
    telefone: str = Field(..., min_length=10, max_length=25)
    senha: str = Field(..., min_length=6)
    aceite_termos: bool = Field(..., description="Aceite obrigatório (RF-005)")


class UsuarioResponseDTO(BaseModel):
    id: str
    nome: str
    email: EmailStr
    telefone: str
    foto_url: str | None = None
    saldo_creditos: int
    status: str
    is_admin: bool = False
    criado_em: datetime

    model_config = ConfigDict(from_attributes=True)


# ============================================================================
# 2. LOCAIS & ROTAS DIRECIONAIS (Valida origem_id != destino_id)
# ============================================================================
class RotaCreateDTO(BaseModel):
    origem_id: str = Field(..., min_length=36, max_length=36)
    destino_id: str = Field(..., min_length=36, max_length=36)
    custo_creditos_pacote: int = Field(default=1, ge=1, le=20)
    ativa: bool = True

    @model_validator(mode="after")
    def validar_sentido_direcional(self):
        if self.origem_id == self.destino_id:
            raise ValueError("A origem e o destino da rota devem ser diferentes.")
        return self


class RotaResponseDTO(BaseModel):
    id: str
    origem_id: str
    destino_id: str
    origem_nome: str
    destino_nome: str
    custo_creditos_pacote: int
    ativa: bool = True

    model_config = ConfigDict(from_attributes=True)


# ============================================================================
# 3. VEÍCULOS (RF-007 / RF-008)
# ============================================================================
class VeiculoDTO(BaseModel):
    marca: str = Field(..., min_length=2, max_length=60)
    modelo: str = Field(..., min_length=2, max_length=80)
    cor: str = Field(..., min_length=3, max_length=40)
    placa: str = Field(..., min_length=7, max_length=10)
    capacidade_passageiros: int = Field(..., ge=1, le=8)


class VeiculoResponseDTO(VeiculoDTO):
    id: str
    proprietario_id: str
    verificado: bool
    criado_em: datetime

    model_config = ConfigDict(from_attributes=True)


# ============================================================================
# 4. VIAGENS, SOLICITAÇÕES, ALERTAS E PACOTES
# ============================================================================
class ViagemCreateDTO(BaseModel):
    veiculo_id: str
    rota_id: str
    partida_em: datetime
    vagas_totais: int = Field(..., ge=1, le=8)
    observacoes: str | None = None


class ViagemResponseDTO(BaseModel):
    id: str
    motorista_id: str
    veiculo_id: str
    rota_id: str
    partida_em: datetime
    vagas_totais: int
    vagas_disponiveis: int
    status: str
    credito_debitado: bool
    observacoes: str | None = None
    criada_em: datetime

    model_config = ConfigDict(from_attributes=True)


class AlertaCreateDTO(BaseModel):
    rota_id: str
    data_prevista: datetime
    vagas_desejadas: int = Field(default=1, ge=1, le=4)


class PacoteResponseDTO(BaseModel):
    id: str
    rota_id: str
    total_passageiros: int
    custo_creditos: int
    status: str
    motorista_aceitou_id: str | None = None
    criado_em: datetime

    model_config = ConfigDict(from_attributes=True)


# ============================================================================
# 5. AVALIAÇÕES E DENÚNCIAS (RF-034 a RF-036)
# ============================================================================
class AvaliacaoCreateDTO(BaseModel):
    viagem_id: str
    avaliado_id: str
    nota: int = Field(..., ge=1, le=5)
    comentario: str | None = None


class DenunciaCreateDTO(BaseModel):
    denunciado_id: str
    viagem_id: str | None = None
    motivo: str = Field(..., min_length=3, max_length=100)
    descricao: str | None = None