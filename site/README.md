# StreamCare Control Compartilhado

Painel interno com:

- registro de ponto compartilhado
- atendimentos/tickets em tempo real
- cadastro de clientes para renovação
- geração de cobrança Pix via Mercado Pago
- envio automático da cobrança pelo WhatsApp
- automação periódica para clientes vencendo hoje ou em atraso
- layout responsivo para celular, tablet e desktop

## Requisito

Use **Node.js 22+**.

O projeto continua sem dependências externas no `package.json`.

## Como iniciar

```bash
npm start
```

O servidor sobe em:

```text
http://localhost:3000
```

## Configuração rápida

1. Copie o arquivo de exemplo:

```bash
cp .env.example .env
```

2. Preencha suas credenciais no `.env`.

3. Suba o projeto com `npm start`.

## Variáveis do `.env`

### Gerais

- `HOST` e `PORT`: endereço e porta do servidor
- `PUBLIC_BASE_URL`: URL pública do seu projeto para receber webhooks
- `AUTO_BILLING_ENABLED`: ativa ou desativa a automação
- `AUTO_BILLING_INTERVAL_MINUTES`: intervalo da automação em minutos

### Mercado Pago

- `MERCADO_PAGO_ACCESS_TOKEN`: token privado da sua conta/app
- `MERCADO_PAGO_WEBHOOK_SECRET`: assinatura secreta do webhook
- `MERCADO_PAGO_STATEMENT_DESCRIPTOR`: texto curto opcional da fatura

### WhatsApp Cloud API (Meta)

- `WHATSAPP_ACCESS_TOKEN`: token do system user
- `WHATSAPP_PHONE_NUMBER_ID`: ID do número conectado na Meta
- `WHATSAPP_VERIFY_TOKEN`: token usado para validar o webhook
- `WHATSAPP_TEMPLATE_NAME`: template principal de cobrança
- `WHATSAPP_TEMPLATE_LANGUAGE`: idioma, ex. `pt_BR`
- `WHATSAPP_CONFIRMATION_TEMPLATE_NAME`: template opcional de confirmação
- `WHATSAPP_GRAPH_VERSION`: versão da Graph API usada no endpoint

## Template principal recomendado

Crie um template com **5 variáveis** no corpo, nesta ordem:

1. nome do cliente
2. nome do produto/streaming
3. data de vencimento
4. valor
5. Pix copia e cola

Exemplo de corpo:

```text
Olá {{1}}, sua renovação de {{2}} está disponível.
Vencimento: {{3}}
Valor: {{4}}
Pix copia e cola:
{{5}}
```

## Template opcional de confirmação

Se quiser confirmação automática após pagamento aprovado, crie um template com **4 variáveis**:

1. nome do cliente
2. produto/streaming
3. valor
4. referência/vencimento

## Rotas principais da API

### Painel e sincronização

- `GET /api/bootstrap`
- `GET /api/events`
- `GET /api/health`

### Pontos

- `POST /api/pontos`
- `DELETE /api/pontos/:id`

### Tickets

- `POST /api/tickets`
- `POST /api/tickets/:id/cycle-status`
- `DELETE /api/tickets/:id`

### Clientes e cobranças

- `POST /api/clientes`
- `PUT /api/clientes/:id`
- `DELETE /api/clientes/:id`
- `POST /api/clientes/:id/cobrancas`
- `POST /api/clientes/:id/cobrar-agora`
- `POST /api/cobrancas/:id/whatsapp`
- `POST /api/cobrancas/:id/sync-status`
- `DELETE /api/cobrancas/:id`
- `POST /api/automacao/run`

### Webhooks

- `POST /api/webhooks/mercado-pago`
- `GET /api/webhooks/whatsapp`
- `POST /api/webhooks/whatsapp`

## Como a automação funciona

- a cada intervalo configurado, o servidor busca clientes ativos com automação ligada e vencimento em aberto
- se ainda não existir cobrança para aquela referência, ele gera um Pix no Mercado Pago
- se o WhatsApp estiver configurado, ele dispara o template automaticamente
- quando o pagamento é confirmado, a cobrança é atualizada e o próximo vencimento do cliente avança

## O que baixar / instalar

Obrigatório:

- **Node.js 22 ou superior**

Dependendo de como você vai publicar:

- **ngrok** ou **cloudflared** para expor sua máquina local e receber webhooks, se o projeto ficar rodando no seu computador
- ou uma hospedagem com URL pública, caso vá subir em VPS/servidor

Você **não precisa rodar `npm install` para bibliotecas do projeto**, porque a aplicação usa apenas recursos nativos do Node.js.

## Observações

- se `PUBLIC_BASE_URL` não estiver configurada, o painel ainda funciona, mas a atualização do pagamento dependerá do botão **Atualizar status** ou de um servidor público
- se o WhatsApp não estiver configurado, você ainda pode usar o link manual `wa.me` exibido nas cobranças
- os logs da automação aparecem no próprio painel
