# Caronex Development: contrato privado da recarga v2

Sem deploy, sem criação de pagamentos pelo Neon e sem alteração da recarga anterior. As duas rotas exigem o backend Bubble autenticado pela chave de integração privada, URL exata do Neon Development e `MP_LIVE_MODE=false`. Execução real exige `INTEGRITY_WRITES_ENABLED=true` e `ECONOMY_V2_ORDER_ENABLED=true`. A flag é desligada por padrão; aplique a migração 011 antes de habilitar. O botão e a UI nunca sabem a chave de integração.

## Passo 1 — cotar antes de qualquer chamada ao provedor

`POST /internal/orders/quote-v2`

- Fixo: `{"price_version":2,"pack_id":"brl-10"}`
- Personalizado: `{"price_version":2,"pack_id":"custom","custom_credits":101}`

Preço devolvido pelo servidor: `status:"quoted"`, `price_version`, `pack_id`, `credits`, `amount_cents` (inteiro) e `amount_brl` (texto canônico de duas casas). Em Bubble, guardar a cotação junto com a Recarga no backend. Só depois, no caso `status=quoted`, chamar Criação Pix Orders ou Checkout Pro, usando **exatamente** o valor cotado. Nunca ler novamente o preço do catálogo ou copiar um valor vindo da interface. Uma falha da cotação deve encerrar a tentativa, sem fallback para v1. Configurar conectores fixo e personalizado separadamente: a variante fixa omite `custom_credits`.

## Passo 2 — registrar a Order

`POST /internal/orders/register-v2`, com `price_version:2`, `pack_id`, `custom_credits` apenas no personalizado, `credits` e `amount_brl` guardadas na cotação, e `recarga_id`, `order_id`, `reference`, `user_id` derivados pelo backend. A função recusa divergência de configuração/preço antes de consultar o Mercado Pago; consulta valor, referência e moeda antes de vincular. Neo conserva versão/pacote, valor, quantidade e canal no snapshot. O registro não concede créditos; o processamento confirmado segue o mecanismo existente. A versão anterior `/internal/orders` não mudou: use-a apenas no fluxo anterior, inclusive para recuperação de uma recarga legada.

A rota de registro atua **depois** da emissão de uma Order no provedor. Ela não impede emissão indevida se o Bubble ignorar a cotação: o gate do passo 1 é obrigatório antes de chamadas Pix/card. Para um pedido já persistido, a consulta/reconciliação existente usa as colunas imutáveis, não os preços de catálogo; não chamar o fluxo de nova cotação para autorizar pedidos já existentes. Se houver nova versão futuramente, não redefinir a tabela v2.

## API Connector e homologação

Ambas as rotas aceitam `{"schema_only":true}` ou o mesmo protótipo de campos necessários da operação com `schema_only:true`: inicialize valores numéricos `price_version`, `credits` e `custom_credits` com **0**; demais campos com **schema-preview**. `custom_credits` é opcional na inicialização. Nenhuma consulta ou gravação acontece na prévia, que responde `status=preview` mesmo com writes pausados. Não trate status preview como cotação ou pedido criado.

Testar os quatro fixos, custom 101/102/500, 100/501 e uma entrada não inteira; confirmar que falha não chama o provedor. Abrir Pix/cartão em sandbox para cada caminho e conferir valor cotado e id do pedido. Confirmar que tentativa duplicada não muda snapshot e que pedido legado R$50/10 créditos preserva exatamente essa relação. Aprovação/recusa/expiração e crédito/repetição além do registro pertencem à homologação end-to-end, não comprovada por este draft isolado.
