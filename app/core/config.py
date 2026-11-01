# Variáveis de ambiente (Pydantic Settings)
# caronex_backend/app/core/config.py
from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    # Metadados da API
    APP_NAME: str = "Caronex API — Sua rota. Sua carona."
    APP_VERSION: str = "1.0.0"
    DEBUG: bool = False

    # Conexão MySQL 8.0+ Assíncrona
    DATABASE_URL: str = (
        "mysql+aiomysql://caronex_user:caronex_pass@localhost:3306/caronex_db"
    )

    # Segurança e Autenticação JWT
    JWT_SECRET_KEY: str = "caronex_super_secret_key_change_in_prod_2026"
    JWT_ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60 * 24  # 24 horas
    REFRESH_TOKEN_EXPIRE_DAYS: int = 30

    # Integração Mercado Pago
    MP_ACCESS_TOKEN: str = "APP_USR-SEU-TOKEN-AQUI"
    MP_WEBHOOK_SECRET: str = "SEU_WEBHOOK_SECRET"
    VALOR_UNITARIO_CREDITO: float = 1.00  # 1 Crédito = R$ 1,00

    # Parâmetros do Agrupador de Pacotes (Pool de Caronas)
    JANELA_AGRUPAMENTO_MINUTOS: int = 45
    INTERVALO_JOB_PACOTES_MINUTOS: int = 2

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()