# Modelos ORM SQLAlchemy 2.0
# app/models/entities.py
import uuid
from datetime import datetime
from sqlalchemy import (
    String, Integer, Boolean, Text, DateTime, Enum, ForeignKey, SmallInteger
)
from sqlalchemy.orm import Mapped, mapped_column
from app.core.database import Base

def gen_uuid() -> str:
    return str(uuid.uuid4())

class Usuario(Base):
    __tablename__ = "usuarios"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    nome: Mapped[str] = mapped_column(String(120), nullable=False)
    email: Mapped[str] = mapped_column(String(180), unique=True, nullable=False)
    telefone: Mapped[str] = mapped_column(String(25), nullable=False)
    senha_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    foto_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    saldo_creditos: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    status: Mapped[str] = mapped_column(Enum('ativo', 'suspenso', 'inativo'), default='ativo')
    criado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Rota(Base):
    __tablename__ = "rotas"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    origem_id: Mapped[str] = mapped_column(String(36), ForeignKey("locais.id"), nullable=False)
    destino_id: Mapped[str] = mapped_column(String(36), ForeignKey("locais.id"), nullable=False)
    custo_creditos_pacote: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    ativa: Mapped[bool] = mapped_column(Boolean, default=True)

class PacoteViagem(Base):
    __tablename__ = "pacotes_viagem"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    rota_id: Mapped[str] = mapped_column(String(36), ForeignKey("rotas.id"), nullable=False)
    total_passageiros: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    custo_creditos: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(Enum('disponivel', 'aceito', 'expirado'), default='disponivel')
    motorista_aceitou_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=True)
    criado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class AlertaPassageiro(Base):
    __tablename__ = "alertas_passageiros"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    passageiro_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    rota_id: Mapped[str] = mapped_column(String(36), ForeignKey("rotas.id"), nullable=False)
    data_prevista: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    vagas_desejadas: Mapped[int] = mapped_column(SmallInteger, default=1)
    pacote_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("pacotes_viagem.id"), nullable=True)
    status: Mapped[str] = mapped_column(Enum('ativo', 'em_pacote', 'atendido', 'cancelado'), default='ativo')
    criado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Viagem(Base):
    __tablename__ = "viagens"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    motorista_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    veiculo_id: Mapped[str] = mapped_column(String(36), ForeignKey("veiculos.id"), nullable=False)
    rota_id: Mapped[str] = mapped_column(String(36), ForeignKey("rotas.id"), nullable=False)
    partida_em: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    vagas_totais: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    vagas_disponiveis: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    status: Mapped[str] = mapped_column(
        Enum('publicada', 'lotada', 'em_andamento', 'concluida', 'cancelada'), default='publicada'
    )
    credito_debitado: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    observacoes: Mapped[str | None] = mapped_column(Text, nullable=True)
    criada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Solicitacao(Base):
    __tablename__ = "solicitacoes"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    viagem_id: Mapped[str] = mapped_column(String(36), ForeignKey("viagens.id"), nullable=False)
    passageiro_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    quantidade_vagas: Mapped[int] = mapped_column(SmallInteger, default=1, nullable=False)
    status: Mapped[str] = mapped_column(Enum('pendente', 'aceita', 'recusada', 'cancelada'), default='pendente')
    criada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    respondida_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

class Mensagem(Base):
    __tablename__ = "mensagens"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    contexto_tipo: Mapped[str] = mapped_column(Enum('solicitacao', 'alerta_direto'), nullable=False)
    referencia_id: Mapped[str] = mapped_column(String(36), nullable=False)
    remetente_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    destinatario_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    conteudo: Mapped[str] = mapped_column(Text, nullable=False)
    enviada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)
    lida_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)

class TransacaoCredito(Base):
    __tablename__ = "transacoes_creditos"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    usuario_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    tipo: Mapped[str] = mapped_column(
        Enum('recarga_mp', 'consumo_match', 'consumo_contato_alerta', 'consumo_pacote', 'estorno'),
        nullable=False
    )
    quantidade: Mapped[int] = mapped_column(Integer, nullable=False)
    saldo_resultante: Mapped[int] = mapped_column(Integer, nullable=False)
    referencia_transacao_mp: Mapped[str | None] = mapped_column(String(180), unique=True, nullable=True)
    status: Mapped[str] = mapped_column(Enum('pendente', 'aprovada', 'falha'), default='pendente')
    criado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

# Adicionar ao final de app/models/entities.py
class Local(Base):
    __tablename__ = "locais"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    nome: Mapped[str] = mapped_column(String(120), unique=True, nullable=False)
    tipo: Mapped[str] = mapped_column(Enum('cidade', 'regiao', 'ponto'), default='cidade')

class Veiculo(Base):
    __tablename__ = "veiculos"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    proprietario_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    marca: Mapped[str] = mapped_column(String(60), nullable=False)
    modelo: Mapped[str] = mapped_column(String(80), nullable=False)
    cor: Mapped[str] = mapped_column(String(40), nullable=False)
    placa: Mapped[str] = mapped_column(String(10), unique=True, nullable=False)
    capacidade_passageiros: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    verificado: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    criado_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Avaliacao(Base):
    __tablename__ = "avaliacoes"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    viagem_id: Mapped[str] = mapped_column(String(36), ForeignKey("viagens.id"), nullable=False)
    avaliador_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    avaliado_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    nota: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    comentario: Mapped[str | None] = mapped_column(Text, nullable=True)
    criada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Denuncia(Base):
    __tablename__ = "denuncias"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    denunciante_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    denunciado_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    viagem_id: Mapped[str | None] = mapped_column(String(36), ForeignKey("viagens.id"), nullable=True)
    motivo: Mapped[str] = mapped_column(String(100), nullable=False)
    descricao: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(
        Enum('aberta', 'em_analise', 'resolvida', 'arquivada'), default='aberta'
    )
    criada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

class Notificacao(Base):
    __tablename__ = "notificacoes"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=gen_uuid)
    usuario_id: Mapped[str] = mapped_column(String(36), ForeignKey("usuarios.id"), nullable=False)
    titulo: Mapped[str] = mapped_column(String(120), nullable=False)
    mensagem: Mapped[str] = mapped_column(Text, nullable=False)
    lida_em: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    criada_em: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow)

# Na classe Usuario (app/models/entities.py), inclua também o atributo:
# is_admin: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)