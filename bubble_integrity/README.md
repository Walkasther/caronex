# Integridade financeira do Caronex (Bubble + Neon)

Este serviço está em **migração no Development**. O Bubble ainda grava Avaliações e Transações diretamente; a tela da carteira e as verificações prévias de saldo ainda leem o Bubble. Publicar esta função por si só não elimina duplicatas no Bubble e não autoriza pagamentos reais.

## Estado do corte em Development (01/12/2026)

- Os 11 saldos de teste do Bubble foram zerados por cinco Transações de correção, preservando o histórico. Os 11 Bubble User IDs foram provisionados com saldo zero na branch Neon `dev-bubble-integrity`; a branch padrão do Neon não foi alterada.
- A função `caronexintegrity` foi implantada nessa branch com chave privada entre Neon e Bubble, `INTEGRITY_WRITES_ENABLED=true` e `MP_LIVE_MODE=false`. Não há token nem segredo do Mercado Pago configurados. O endpoint de pagamentos reais segue desligado.
- O API Connector `Caronex Integridade Neon - Development` tem `Consultar saldo Neon` e `Registrar lancamento Neon` inicializados. Um crédito e uma reversão de teste passaram pelo conector; o saldo das 11 carteiras Neon permaneceu zero. Um teste externo paralelo com 12 requisições por operação comprovou um lançamento de cada tipo `publication`, `trip_refund` e `admin`; o usuário sintético foi removido após a conferência.
- Os eventos Bubble `ev_publicar_viagem`, `ev_cancelar_viagem`, `ev_recuperar_publicacao`, `ev_ajuste_admin` e `ev_conta_motorista` receberam ação de lançamento no Neon **antes** da projeção Bubble. As projeções só ocorrem quando a chamada retorna um saldo. Os fluxos ainda precisam de teste ponta a ponta com as contas do aplicativo.
- `Registrar Order Neon` e `Conciliar Order Neon` existem como definições, mas não foram inicializados nem ligados às recargas. Faltam as credenciais de teste do Mercado Pago. A leitura da carteira e a pré-validação de saldo permanecem no Bubble até todos os caminhos financeiros estarem ligados.
- Leituras de saldo a substituir no corte: `ct_saldo_v` (carteira), `in_cr_v` (início), `pb_res_6_v` (publicar) e `ad_fin_sal_saldo` (financeiro admin). A condição `ev_publicar_viagem_f3` também usa a soma do Bubble para autorizar a publicação. As listas de Transação podem continuar como histórico se as projeções estiverem íntegras; não as use como saldo canônico.
- A checagem completa do Bubble segue parcial (`skippedNodeCount=46`) e apontou uma configuração incompleta de Sign in with Apple, não ligada ao serviço financeiro. Os cinco workflows modificados foram checados individualmente sem problemas retornados.

**Não marcar a migração como concluída neste estado.** Não publicar estas edições em Live, nem ativar pagamentos reais.

## Arquitetura

- A função JavaScript em Neon recebe chamadas HTTPS do Bubble pelo API Connector. O cabeçalho `X-Integration-Key` deve ser **Private** no conector e a operação deve passar por um workflow de backend que valida o usuário autenticado, a viagem e o proprietário da recarga. Nunca use identidade, saldo ou preço vindos de campos editáveis do cliente.
- PostgreSQL guarda avaliações canônicas com UNIQUE(viagem, autor, avaliado), carteira e ledger por chave de operação, e uma associação imutável entre Recarga e Order. Débitos, estornos e créditos são gravados na mesma transação de atualização do saldo.
- Notificações de Orders do Mercado Pago chegam à função, que valida `x-signature` com HMAC-SHA256 e comparação em tempo constante, preserva as maiúsculas do `data.id`, consulta `GET /v1/orders/{id}` e só credita status `processed/accredited`, valor integral, moeda BRL e `external_reference` registrado. A repetição da mesma Order retorna `already_credited`.
- A função exige `INTEGRITY_WRITES_ENABLED=true`. Sem a chave privada do Bubble, segredos do Mercado Pago ou sinalizador habilitado, as rotas relevantes recusam operações.

## Ambiente isolado e testes

Aplicar `schema.sql` apenas na branch de testes do Neon usando conexão direta. Para uma branch criada com a versão antiga do ledger, aplicar `migrations/002_wallet_kinds.sql` depois de remover os lançamentos sintéticos `contact/refund`. Para desenvolvimento local, definir `DATABASE_URL` de um PostgreSQL descartável, executar `npm ci`, `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema.sql` e `npm test`. O teste de concorrência em `npm test` usa 12 requisições paralelas para avaliações, débitos e notificações; verifica uma avaliação, um débito e um crédito no banco. Sem `DATABASE_URL`, esse teste aparece como **SKIP**: nunca interpretar isso como concorrência aprovada.

O projeto Neon conectado chama-se `Caronex`; branch de trabalho `dev-bubble-integrity`. Mantenha a branch `production` fora dos testes e migrações até o corte ser aprovado.

## Corte para Development (necessário antes de usar)

1. Faça backup de User, Avaliação, Recarga e Transação e reconcilie os saldos e as seis avaliações antigas. Investigue duplicidades já existentes. Pause novas escritas de carteira durante a importação.
2. Importe cada saldo reconciliado uma vez em `POST /internal/wallets/seed`. Importe as avaliações históricas em `POST /internal/reviews` e confira contagem/média. O mesmo usuário com saldo diferente recebe 409 e requer revisão.
3. No Bubble, substitua `vg_rv_wf_save_a0` pelo workflow servidor que confere participação e chama `/internal/reviews`; leia a média de `/internal/reviews/{subject_id}/summary`. Desative a criação original só depois de verificar a nova tela. Não use a projeção Bubble para calcular reputação.
4. Passe **todos** os consumos, estornos, ajustes e leitura de saldo para `/internal/wallets/entry` e `/internal/wallets/{user_id}`. A regra atual cobra na publicação (`ev_publicar_viagem_d0`); o workflow `ev_cobrar_mensagem` está obsoleto e desabilitado. Use chave estável `pub:<id-da-viagem>` com `kind=publication` e `delta` negativo igual ao custo da rota. O estorno `ev_cancelar_viagem_r0` usa `refund:<id-da-viagem>`, `kind=trip_refund` e só ocorre se não houve contato nem solicitação, conforme as condições atuais do Bubble. A recuperação administrativa `ev_recuperar_publicacao_r0` deve usar a mesma chave de estorno para impedir dois créditos. Inclua também `ev_ajuste_admin_n0` (`kind=admin`) e o bônus de teste de motorista `ev_conta_motorista_a2` (`kind=bonus`, apenas Development). Teste esses casos antes de trocar a origem do saldo.
5. Quando toda a carteira estiver na função, substitua as ações `ev_atualizar_recarga_orders_a1` e `ev_confirmar_recarga_a1` que criam Transação. O histórico Bubble pode ser preservado como projeção somente leitura. **Duas fontes de saldo ativas anulam a garantia**.
6. Ao criar uma Order no Mercado Pago, registre em `/internal/orders` o Bubble unique ID da Recarga, seu campo `referencia_text` (igual ao external_reference enviado ao MP), o MP Order ID, usuário, valor exato em BRL e créditos. Após o registro chame `/internal/orders/{order_id}/reconcile` para cobrir a aprovação que ocorrer antes da notificação. A função confirma esses dados com o MP antes de aceitar o registro.
7. Configure o webhook de **Orders** para `/webhooks/mercadopago/orders` somente após colocar `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `MP_LIVE_MODE` e `BUBBLE_INTEGRATION_KEY` nos segredos da função. Mantenha `webhook_mercado_pago` do Bubble desativado. As chaves não devem aparecer em URL, campo de usuário ou valor padrão público do API Connector.
8. Execute novamente a busca com contas distintas, o motivo do cancelamento para cada passageiro, chat encerrado em modo leitura, acesso a arquivos antigos, teste paralelo e notificações MP válidas, inválidas, pendentes, rejeitadas e repetidas. Identifique os dois nós pulados na checagem de `mv_viagem`. Só depois avalie habilitar pagamentos reais.

## Contrato privado

| Método e rota | Conteúdo | Resultado |
| --- | --- | --- |
| POST `/internal/wallets/seed` | `{user_id,balance}` | Saldo inicial confirmado |
| GET `/internal/wallets/{user_id}` | — | Saldo canônico |
| POST `/internal/wallets/entry` | `{user_id,operation_key,delta,kind}` | Novo saldo ou `repeated` |
| POST `/internal/reviews` | `{trip_id,author_id,subject_id,stars,comment}` | ID e `created` |
| GET `/internal/reviews/{subject_id}/summary` | — | Média e quantidade |
| POST `/internal/orders` | `{recarga_id,order_id,reference,user_id,amount_brl,credits}` | Recarga vinculada |
| POST `/internal/orders/{order_id}/reconcile` | — | `credited`, `already_credited` ou `not_accredited` |

Chargeback, reembolso no provedor e disputas posteriores ainda exigem uma rotina própria de reconciliação. O estorno de pagamento legado `ev_confirmar_recarga_a4` também cria Transação separada e deve ser migrado antes do corte. A carteira nova impede saldo negativo; qualquer ajuste ou estorno maior que o saldo disponível precisará de tratamento explícito, sem apagar o débito. Uma Order já creditada não recebe segundo crédito. Mantenha vendas reais desativadas até cobrir esses eventos e confirmar a migração integral da carteira.
