# Caronex: validação da economia v2 (rascunho, sem deploy)

## Contrato

- Um crédito: R$ 0,25. Cadastro novo: +40 créditos (R$ 10 nominais), uma única vez por conta. Login, logout, reativação e vínculo social de conta existente não geram bônus.
- Pacotes: R$ 1 → 4; R$ 5 → 20; R$ 10 → 40; R$ 25 → 100. Personalizado começa em 101. A implementação atual de `register` no Neon limita uma recarga a 500; este rascunho mantém 101–500. Não apresentar como ilimitado sem mudar e validar esse limite, os limites do Mercado Pago e a interface.
- Cobranças do motorista: multiplicar por 4, uma vez, cada tarifa antiga configurada. Não multiplicar o preço, em reais, negociado entre usuários. Não multiplicar todas as operações do ledger: ajustes, bônus, recargas e devoluções só recebem suas regras próprias.
- Não alterar pedidos anteriores nem suas conversões. Não conceder bônus retroativo. **Decisão separada antes de ativação:** se créditos já existentes ficarem com o mesmo número, perdem poder de compra após a troca. Preservá-lo requer uma política de conversão contábil explícita. Não fazer UPDATE global de carteiras ou reescrever histórico sem essa decisão.

## Pontos canônicos

1. **Catálogo e checkout:** enviar ao servidor somente o identificador fixo ou a quantidade inteira custom. Revalidar e calcular em centavos antes de criar a Order. Exibir o retorno cotado; nunca confiar em valor monetário ou tarifa preenchida no cliente. Manter método, valor e quantidade no snapshot do pedido. Conciliar com o valor, a referência e a quantidade imutáveis já registrados; não consultar o catálogo atual para decidir o crédito de pedido antigo.
2. **Signup:** fluxo confiável após a criação da conta (e submódulo equivalente no signup social, se habilitado). Usar chave `signup:welcome:<id>` sem versão; autenticar/identificar a conta no backend e exigir elegibilidade real de cadastro novo. A inscrição no Bubble e o ledger no Neon são sistemas distintos; para recuperar falha intermediária, persistir um marker durável do novo signup e reenfileirar. A unicidade e a transação do Neon impedem duplicidade de concessão; o cliente nunca fornece a quantia do bônus.
3. **Tarifas do motorista:** inventariar publicação por rota/faixa, contratação de grupos, contato por alerta e configuração de tarifas/admin. Guardar versão da tarifa e custo fechado na operação relevante; migrar configurações uma vez por chave/versão; não aplicar novamente em retries e não modificar consentimentos/reservas ativos sem um tratamento de transição definido. Reembolso consulta o débito original, não o preço da rota hoje. Ledger e contratos de grupo limitam cada operação a 500 atualmente (tarifa antiga até 125 antes de x4). Validar todas as faixas antes de habilitar; não arredondar nem truncar um valor acima do limite.
4. **Apresentação:** disponibilizar a unidade na carteira, nos pacotes fixos/custom e no checkout; exibir saldos e extratos já persistidos, sem recomputar o histórico. Não tratar créditos Caronex como tarifa da corrida.
5. **Redeploy e reversão:** validar em Development com catálogo/versionamento isolado e fixtures. A reversão de configuração não revoga automaticamente a expectativa econômica de pedidos já cotados. Nunca usar a alteração de estoque como recuperação de saldo.

## Matriz mínima

| Cenário | Evidência exigida |
|---|---|
| Preços fixos e custom 101/102/103/500 | Quantidade e valor corretos na interface, no request sandbox e no registro Neon. 100, fracionário, vazio e 501 tratados conforme a política atual. |
| Pix e cartão: pendente, aprovado, recusado, cancelado e repetição | Pendente sem crédito; aprovação lança uma vez o snapshot; recusado não concede; reimportar sem segundo lançamento. |
| Pedido anterior criado no preço antigo | Mudar catálogo sem tocar na Order; conciliar com valor/quantidade originais. |
| Signup novo por e-mail e login social permitido | Uma carteira/projeção; o saldo após signup recebe exatamente +40. |
| Inscrição concorrente, retry após perda de resposta e login repetido | Uma linha de ledger e uma projeção; zero novos efeitos em repetir. |
| Conta existente, recuperação de senha, conta reativada e vínculo social | Nenhum novo bônus, inclusive se a carteira antiga não tiver a chave. |
| Publicação, contratação de grupo e contato de alerta por rota/faixa | Débito igual a 4x para novas operações, nenhuma duplicidade, mesma tarifa nominal em reais e preço da corrida inalterado. |
| Negociação, reserva, falha, saldo insuficiente e reembolso | Negociação/reserva sem débito; operação não elegível sem saldo negativo; estorno usa o lançamento original e ocorre uma vez. |
| Ação admin, reembolso de pagamento e operação histórica | Nenhum ajuste ou inversão recalcula pela nova unidade. |
| Indicadores e carteira após mudança | Total canônico no Neon e projeção Bubble correta, sem alterar pedidos/ledger históricos; plano de conversão dos saldos legados aprovado antes do corte. |

O módulo e os testes são puros. Eles não ativam nada, não chamam Bubble, Neon ou Mercado Pago e não comprovam os cenários E2E acima.

## Entrada interna do bônus (Development, desativada por padrão)

- `POST /internal/signup-welcome/record` recebe `authenticated_user_id`, `event_id`, `source` e `account_created_at`. `POST /internal/signup-welcome/grant` recebe somente o mesmo usuário autenticado e evento. As duas chamadas exigem o conector backend Bubble autenticado e o host Development com Mercado Pago sandbox. Não expor a ação de criação de provas como API pública nem associá-la a evento de login.
- Na inicialização do conector, envie `schema_only: true` e, opcionalmente, TODOS os campos da respectiva ação preenchidos com o sentinela exato `schema-preview`. Nenhuma leitura/gravação de banco ocorre no modo preview.
- Para execução real, configure o ID do User criado e um ID de evento persistido e estável gerados no fluxo servidor, não recebidos do cliente. Envie `source` reconhecido (email/google/facebook) e Created Date real de User em UTC ISO. O namespace `signup:welcome:` é reservado ao serviço de cadastro; o lançamento genérico não o aceita.
- Antes de uma ativação futura: aplicar migration 010 somente no ambiente autorizado, confirmar role com acesso mínimo, configurar o corte prospectivo da política e ativar a flag de serviço `SIGNUP_WELCOME_BONUS_ENABLED`. Certificar que o consumidor Bubble projeta `kind=bonus` com idempotência separada do canário Pix antes de declarar o extrato sincronizado.
