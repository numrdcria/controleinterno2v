const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT_DIR = __dirname;
loadEnvFile(path.join(ROOT_DIR, '.env'));

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DB_PATH = path.join(DATA_DIR, 'streamcare.db');

const CONFIG = {
  publicBaseUrl: normalizeBaseUrl(process.env.PUBLIC_BASE_URL || ''),
  autoBillingEnabled: (process.env.AUTO_BILLING_ENABLED || 'true').toLowerCase() !== 'false',
  autoBillingIntervalMinutes: Math.max(1, Number(process.env.AUTO_BILLING_INTERVAL_MINUTES || 15)),
  mercadoPago: {
    apiBase: 'https://api.mercadopago.com',
    accessToken: (process.env.MERCADO_PAGO_ACCESS_TOKEN || '').trim(),
    webhookSecret: (process.env.MERCADO_PAGO_WEBHOOK_SECRET || '').trim(),
    statementDescriptor: (process.env.MERCADO_PAGO_STATEMENT_DESCRIPTOR || '').trim(),
  },
  whatsapp: {
    accessToken: (process.env.WHATSAPP_ACCESS_TOKEN || '').trim(),
    phoneNumberId: (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
    verifyToken: (process.env.WHATSAPP_VERIFY_TOKEN || '').trim(),
    templateName: (process.env.WHATSAPP_TEMPLATE_NAME || '').trim(),
    templateLanguage: (process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'pt_BR').trim(),
    confirmationTemplateName: (process.env.WHATSAPP_CONFIRMATION_TEMPLATE_NAME || '').trim(),
    graphVersion: (process.env.WHATSAPP_GRAPH_VERSION || 'v22.0').trim(),
  },
};

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
const sseClients = new Map();
let automationRunning = false;
let automationTimer = null;

initializeDatabase();
ensureSeedLog();

const server = http.createServer(async (req, res) => {
  try {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;

    if (pathname.startsWith('/api/')) {
      await handleApiRoute(req, res, url);
      return;
    }

    await serveStaticFile(res, pathname);
  } catch (error) {
    handleError(res, error);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`StreamCare Control disponivel em http://${HOST}:${PORT}`);
  console.log(`Banco SQLite em ${DB_PATH}`);
  console.log(`Automacao de cobranca: ${CONFIG.autoBillingEnabled ? 'ativa' : 'desativada'}`);
  scheduleAutomation();
});

function initializeDatabase() {
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS pontos (
      id TEXT PRIMARY KEY,
      nome TEXT NOT NULL,
      cargo TEXT NOT NULL,
      tipo TEXT NOT NULL CHECK (tipo IN ('entrada', 'saida')),
      observacao TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      clienteNome TEXT NOT NULL,
      whatsapp TEXT NOT NULL,
      streaming TEXT NOT NULL,
      analista TEXT NOT NULL,
      problema TEXT NOT NULL,
      solucao TEXT NOT NULL,
      prazo TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('Pendente', 'Em andamento', 'Concluido')),
      createdAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clientes (
      id TEXT PRIMARY KEY,
      nome TEXT NOT NULL,
      whatsapp TEXT NOT NULL,
      email TEXT NOT NULL,
      cpf TEXT NOT NULL DEFAULT '',
      streaming TEXT NOT NULL,
      valor REAL NOT NULL,
      proximoVencimento TEXT NOT NULL,
      recorrenciaMeses INTEGER NOT NULL DEFAULT 1,
      ativo INTEGER NOT NULL DEFAULT 1,
      automacaoAtiva INTEGER NOT NULL DEFAULT 1,
      observacao TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cobrancas (
      id TEXT PRIMARY KEY,
      clienteId TEXT NOT NULL,
      referencia TEXT NOT NULL,
      valor REAL NOT NULL,
      status TEXT NOT NULL,
      mercadoPagoPaymentId TEXT,
      mercadoPagoStatus TEXT NOT NULL DEFAULT '',
      mercadoPagoStatusDetail TEXT NOT NULL DEFAULT '',
      externalReference TEXT NOT NULL DEFAULT '',
      pixQrCode TEXT NOT NULL DEFAULT '',
      pixQrCodeBase64 TEXT NOT NULL DEFAULT '',
      pixTicketUrl TEXT NOT NULL DEFAULT '',
      mensagemWhatsapp TEXT NOT NULL DEFAULT '',
      envioStatus TEXT NOT NULL DEFAULT 'nao_enviado',
      enviadoWhatsappEm TEXT NOT NULL DEFAULT '',
      ultimoErro TEXT NOT NULL DEFAULT '',
      paidAt TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      FOREIGN KEY (clienteId) REFERENCES clientes(id) ON DELETE CASCADE,
      UNIQUE (clienteId, referencia)
    );

    CREATE TABLE IF NOT EXISTS automacao_logs (
      id TEXT PRIMARY KEY,
      nivel TEXT NOT NULL,
      origem TEXT NOT NULL,
      mensagem TEXT NOT NULL,
      detalhes TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pontos_timestamp ON pontos (timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_tickets_createdAt ON tickets (createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_tickets_prazo ON tickets (prazo ASC);
    CREATE INDEX IF NOT EXISTS idx_clientes_vencimento ON clientes (proximoVencimento ASC);
    CREATE INDEX IF NOT EXISTS idx_cobrancas_status ON cobrancas (status, referencia DESC);
    CREATE INDEX IF NOT EXISTS idx_cobrancas_cliente ON cobrancas (clienteId, referencia DESC);
    CREATE INDEX IF NOT EXISTS idx_logs_createdAt ON automacao_logs (createdAt DESC);
  `);
}

function ensureSeedLog() {
  const count = db.prepare('SELECT COUNT(*) AS total FROM automacao_logs').get().total;
  if (!count) {
    insertLog('info', 'sistema', 'Painel inicializado com suporte a cobranca Pix e WhatsApp.', {
      version: '3.0.0',
      node: process.version,
    });
  }
}

async function handleApiRoute(req, res, url) {
  const { pathname, searchParams } = url;

  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      mode: 'shared',
      diagnostics: getDiagnostics(),
      serverTime: new Date().toISOString(),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/bootstrap') {
    sendJson(res, 200, getBootstrapPayload());
    return;
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    openEventStream(req, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/webhooks/whatsapp') {
    await handleWhatsAppVerification(req, res, searchParams);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/webhooks/whatsapp') {
    const payload = await readJsonBody(req);
    insertLog('info', 'whatsapp-webhook', 'Evento recebido do WhatsApp.', payload);
    sendJson(res, 200, { ok: true });
    broadcastRefresh({ entity: 'logs', action: 'created' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/webhooks/mercado-pago') {
    const payload = await readJsonBody(req);
    await handleMercadoPagoWebhook(req, res, url, payload);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/pontos') {
    const payload = await readJsonBody(req);
    const ponto = normalizePontoPayload(payload);

    db.prepare(`
      INSERT INTO pontos (id, nome, cargo, tipo, observacao, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(ponto.id, ponto.nome, ponto.cargo, ponto.tipo, ponto.observacao, ponto.timestamp);

    sendJson(res, 201, ponto);
    broadcastRefresh({ entity: 'pontos', action: 'created' });
    return;
  }

  const pontoMatch = pathname.match(/^\/api\/pontos\/([^/]+)$/);
  if (req.method === 'DELETE' && pontoMatch) {
    const id = decodeURIComponent(pontoMatch[1]);
    const result = db.prepare('DELETE FROM pontos WHERE id = ?').run(id);

    if (!result.changes) {
      throw new AppError(404, 'Registro de ponto nao encontrado.');
    }

    sendNoContent(res);
    broadcastRefresh({ entity: 'pontos', action: 'deleted' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tickets') {
    const payload = await readJsonBody(req);
    const ticket = normalizeTicketPayload(payload);

    db.prepare(`
      INSERT INTO tickets (id, clienteNome, whatsapp, streaming, analista, problema, solucao, prazo, status, createdAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      ticket.id,
      ticket.clienteNome,
      ticket.whatsapp,
      ticket.streaming,
      ticket.analista,
      ticket.problema,
      ticket.solucao,
      ticket.prazo,
      ticket.status,
      ticket.createdAt,
    );

    sendJson(res, 201, ticket);
    broadcastRefresh({ entity: 'tickets', action: 'created' });
    return;
  }

  const ticketDeleteMatch = pathname.match(/^\/api\/tickets\/([^/]+)$/);
  if (req.method === 'DELETE' && ticketDeleteMatch) {
    const id = decodeURIComponent(ticketDeleteMatch[1]);
    const result = db.prepare('DELETE FROM tickets WHERE id = ?').run(id);

    if (!result.changes) {
      throw new AppError(404, 'Atendimento nao encontrado.');
    }

    sendNoContent(res);
    broadcastRefresh({ entity: 'tickets', action: 'deleted' });
    return;
  }

  const cycleStatusMatch = pathname.match(/^\/api\/tickets\/([^/]+)\/cycle-status$/);
  if (req.method === 'POST' && cycleStatusMatch) {
    const id = decodeURIComponent(cycleStatusMatch[1]);
    const current = db.prepare('SELECT status FROM tickets WHERE id = ?').get(id);

    if (!current) {
      throw new AppError(404, 'Atendimento nao encontrado.');
    }

    const nextStatus = getNextStatus(current.status);
    db.prepare('UPDATE tickets SET status = ? WHERE id = ?').run(nextStatus, id);

    sendJson(res, 200, { id, status: nextStatus });
    broadcastRefresh({ entity: 'tickets', action: 'status-updated' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/clientes') {
    const payload = await readJsonBody(req);
    const cliente = normalizeClientePayload(payload);

    db.prepare(`
      INSERT INTO clientes (
        id, nome, whatsapp, email, cpf, streaming, valor, proximoVencimento,
        recorrenciaMeses, ativo, automacaoAtiva, observacao, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cliente.id,
      cliente.nome,
      cliente.whatsapp,
      cliente.email,
      cliente.cpf,
      cliente.streaming,
      cliente.valor,
      cliente.proximoVencimento,
      cliente.recorrenciaMeses,
      cliente.ativo ? 1 : 0,
      cliente.automacaoAtiva ? 1 : 0,
      cliente.observacao,
      cliente.createdAt,
      cliente.updatedAt,
    );

    insertLog('info', 'clientes', `Cliente ${cliente.nome} cadastrado para renovacao.`, {
      clienteId: cliente.id,
      vencimento: cliente.proximoVencimento,
      valor: cliente.valor,
    });

    sendJson(res, 201, cliente);
    broadcastRefresh({ entity: 'clientes', action: 'created' });
    return;
  }

  const clienteMatch = pathname.match(/^\/api\/clientes\/([^/]+)$/);
  if (req.method === 'PUT' && clienteMatch) {
    const id = decodeURIComponent(clienteMatch[1]);
    const existing = getClienteById(id);
    if (!existing) {
      throw new AppError(404, 'Cliente nao encontrado.');
    }

    const payload = await readJsonBody(req);
    const cliente = normalizeClientePayload(payload, { preserveMeta: true, existing });

    db.prepare(`
      UPDATE clientes
      SET nome = ?, whatsapp = ?, email = ?, cpf = ?, streaming = ?, valor = ?,
          proximoVencimento = ?, recorrenciaMeses = ?, ativo = ?, automacaoAtiva = ?,
          observacao = ?, updatedAt = ?
      WHERE id = ?
    `).run(
      cliente.nome,
      cliente.whatsapp,
      cliente.email,
      cliente.cpf,
      cliente.streaming,
      cliente.valor,
      cliente.proximoVencimento,
      cliente.recorrenciaMeses,
      cliente.ativo ? 1 : 0,
      cliente.automacaoAtiva ? 1 : 0,
      cliente.observacao,
      cliente.updatedAt,
      id,
    );

    insertLog('info', 'clientes', `Cliente ${cliente.nome} atualizado.`, {
      clienteId: id,
      vencimento: cliente.proximoVencimento,
      valor: cliente.valor,
    });

    sendJson(res, 200, getClienteById(id));
    broadcastRefresh({ entity: 'clientes', action: 'updated' });
    return;
  }

  if (req.method === 'DELETE' && clienteMatch) {
    const id = decodeURIComponent(clienteMatch[1]);
    const cliente = getClienteById(id);
    if (!cliente) {
      throw new AppError(404, 'Cliente nao encontrado.');
    }

    withTransaction(() => {
      db.prepare('DELETE FROM cobrancas WHERE clienteId = ?').run(id);
      db.prepare('DELETE FROM clientes WHERE id = ?').run(id);
    });

    insertLog('info', 'clientes', `Cliente ${cliente.nome} removido.`, { clienteId: id });
    sendNoContent(res);
    broadcastRefresh({ entity: 'clientes', action: 'deleted' });
    return;
  }

  const chargeCreateMatch = pathname.match(/^\/api\/clientes\/([^/]+)\/cobrancas$/);
  if (req.method === 'POST' && chargeCreateMatch) {
    const id = decodeURIComponent(chargeCreateMatch[1]);
    const cliente = getClienteById(id);
    if (!cliente) {
      throw new AppError(404, 'Cliente nao encontrado.');
    }

    const payload = await readJsonBody(req);
    const forceNew = Boolean(payload.forceNew);
    const charge = await createOrReuseChargeForClient(cliente, {
      referenceDate: payload.referencia || cliente.proximoVencimento,
      forceNew,
      origin: 'manual',
    });

    sendJson(res, 201, charge);
    broadcastRefresh({ entity: 'cobrancas', action: forceNew ? 'recreated' : 'created' });
    return;
  }

  const cobrarAgoraMatch = pathname.match(/^\/api\/clientes\/([^/]+)\/cobrar-agora$/);
  if (req.method === 'POST' && cobrarAgoraMatch) {
    const id = decodeURIComponent(cobrarAgoraMatch[1]);
    const cliente = getClienteById(id);
    if (!cliente) {
      throw new AppError(404, 'Cliente nao encontrado.');
    }

    const charge = await createOrReuseChargeForClient(cliente, {
      referenceDate: cliente.proximoVencimento,
      forceNew: false,
      origin: 'manual',
    });

    let whatsappResult = null;
    try {
      whatsappResult = await sendChargeToWhatsApp(charge.id, { forceResend: false, origin: 'manual' });
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      whatsappResult = { ok: false, message: error.message };
    }

    sendJson(res, 200, {
      charge: getCobrancaById(charge.id),
      whatsapp: whatsappResult,
    });
    broadcastRefresh({ entity: 'cobrancas', action: 'charge-and-send' });
    return;
  }

  const chargeMatch = pathname.match(/^\/api\/cobrancas\/([^/]+)$/);
  if (req.method === 'DELETE' && chargeMatch) {
    const id = decodeURIComponent(chargeMatch[1]);
    const charge = getCobrancaById(id);
    if (!charge) {
      throw new AppError(404, 'Cobranca nao encontrada.');
    }

    db.prepare('DELETE FROM cobrancas WHERE id = ?').run(id);
    insertLog('info', 'cobrancas', `Cobranca removida para ${charge.clienteNome}.`, { chargeId: id });
    sendNoContent(res);
    broadcastRefresh({ entity: 'cobrancas', action: 'deleted' });
    return;
  }

  const chargeWhatsappMatch = pathname.match(/^\/api\/cobrancas\/([^/]+)\/whatsapp$/);
  if (req.method === 'POST' && chargeWhatsappMatch) {
    const id = decodeURIComponent(chargeWhatsappMatch[1]);
    const payload = await readJsonBody(req);
    const result = await sendChargeToWhatsApp(id, {
      forceResend: Boolean(payload.forceResend),
      origin: 'manual',
    });

    sendJson(res, 200, result);
    broadcastRefresh({ entity: 'cobrancas', action: 'whatsapp-sent' });
    return;
  }

  const chargeSyncMatch = pathname.match(/^\/api\/cobrancas\/([^/]+)\/sync-status$/);
  if (req.method === 'POST' && chargeSyncMatch) {
    const id = decodeURIComponent(chargeSyncMatch[1]);
    const charge = await syncChargeStatus(id, 'manual-sync');
    sendJson(res, 200, charge);
    broadcastRefresh({ entity: 'cobrancas', action: 'status-synced' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/automacao/run') {
    const summary = await runAutomationCycle({ reason: 'manual' });
    sendJson(res, 200, summary);
    broadcastRefresh({ entity: 'all', action: 'automation-run' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/demo') {
    withTransaction(() => {
      clearAllData();
      const demo = buildDemoPayload();
      insertPontos(demo.pontos, true);
      insertTickets(demo.tickets, true);
      insertClientes(demo.clientes, true);
      insertCobrancas(demo.cobrancas, true);
    });

    insertLog('info', 'demo', 'Base de demonstracao carregada.', {});
    sendJson(res, 200, getBootstrapPayload());
    broadcastRefresh({ entity: 'all', action: 'demo-loaded' });
    return;
  }

  if (req.method === 'DELETE' && pathname === '/api/reset') {
    clearAllData();
    insertLog('info', 'reset', 'Todos os dados foram apagados.', {});
    sendNoContent(res);
    broadcastRefresh({ entity: 'all', action: 'reset' });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/import') {
    const payload = await readJsonBody(req);
    const pontos = Array.isArray(payload.pontos) ? payload.pontos : [];
    const tickets = Array.isArray(payload.tickets) ? payload.tickets : [];
    const clientes = Array.isArray(payload.clientes) ? payload.clientes : [];
    const cobrancas = Array.isArray(payload.cobrancas) ? payload.cobrancas : [];

    withTransaction(() => {
      insertPontos(pontos, true);
      insertTickets(tickets, true);
      insertClientes(clientes, true);
      insertCobrancas(cobrancas, true);
    });

    insertLog('info', 'import', 'Dados importados para o banco central.', {
      pontos: pontos.length,
      tickets: tickets.length,
      clientes: clientes.length,
      cobrancas: cobrancas.length,
    });

    sendJson(res, 200, getBootstrapPayload());
    broadcastRefresh({ entity: 'all', action: 'imported' });
    return;
  }

  throw new AppError(404, 'Rota da API nao encontrada.');
}

function getBootstrapPayload() {
  return {
    pontos: listPontos(),
    tickets: listTickets(),
    clientes: listClientes(),
    cobrancas: listCobrancas(),
    logs: listLogs(120),
    diagnostics: getDiagnostics(),
    serverTime: new Date().toISOString(),
  };
}

function getDiagnostics() {
  const mercadoPagoConfigured = Boolean(CONFIG.mercadoPago.accessToken);
  const whatsappConfigured = Boolean(
    CONFIG.whatsapp.accessToken &&
    CONFIG.whatsapp.phoneNumberId &&
    CONFIG.whatsapp.templateName
  );

  return {
    mercadoPago: {
      configured: mercadoPagoConfigured,
      webhookSecretConfigured: Boolean(CONFIG.mercadoPago.webhookSecret),
      publicBaseUrlConfigured: Boolean(CONFIG.publicBaseUrl),
    },
    whatsapp: {
      configured: whatsappConfigured,
      verifyTokenConfigured: Boolean(CONFIG.whatsapp.verifyToken),
      phoneNumberIdConfigured: Boolean(CONFIG.whatsapp.phoneNumberId),
      templateConfigured: Boolean(CONFIG.whatsapp.templateName),
      confirmationTemplateConfigured: Boolean(CONFIG.whatsapp.confirmationTemplateName),
    },
    automation: {
      enabled: CONFIG.autoBillingEnabled,
      intervalMinutes: CONFIG.autoBillingIntervalMinutes,
      ready: CONFIG.autoBillingEnabled && mercadoPagoConfigured && whatsappConfigured,
    },
    hints: buildHints(mercadoPagoConfigured, whatsappConfigured),
  };
}

function buildHints(mercadoPagoConfigured, whatsappConfigured) {
  const hints = [];
  if (!mercadoPagoConfigured) {
    hints.push('Defina MERCADO_PAGO_ACCESS_TOKEN para gerar Pix automatico.');
  }
  if (!CONFIG.publicBaseUrl) {
    hints.push('Defina PUBLIC_BASE_URL para receber webhooks fora da rede local.');
  }
  if (!whatsappConfigured) {
    hints.push('Defina WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID e WHATSAPP_TEMPLATE_NAME para envio automatico no WhatsApp.');
  }
  if (!CONFIG.whatsapp.verifyToken) {
    hints.push('Defina WHATSAPP_VERIFY_TOKEN para validar o webhook do WhatsApp na Meta.');
  }
  if (!hints.length) {
    hints.push('Integracoes principais configuradas. O painel ja pode gerar Pix e enviar a cobranca pelo WhatsApp.');
  }
  return hints;
}

function listPontos() {
  return db.prepare(`
    SELECT id, nome, cargo, tipo, observacao, timestamp
    FROM pontos
    ORDER BY timestamp DESC
  `).all();
}

function listTickets() {
  return db.prepare(`
    SELECT id, clienteNome, whatsapp, streaming, analista, problema, solucao, prazo, status, createdAt
    FROM tickets
    ORDER BY createdAt DESC
  `).all();
}

function listClientes() {
  return db.prepare(`
    SELECT
      id,
      nome,
      whatsapp,
      email,
      cpf,
      streaming,
      valor,
      proximoVencimento,
      recorrenciaMeses,
      ativo,
      automacaoAtiva,
      observacao,
      createdAt,
      updatedAt
    FROM clientes
    ORDER BY proximoVencimento ASC, nome COLLATE NOCASE ASC
  `).all().map(mapClienteRow);
}

function listCobrancas(limit = 300) {
  return db.prepare(`
    SELECT
      c.id,
      c.clienteId,
      c.referencia,
      c.valor,
      c.status,
      c.mercadoPagoPaymentId,
      c.mercadoPagoStatus,
      c.mercadoPagoStatusDetail,
      c.externalReference,
      c.pixQrCode,
      c.pixQrCodeBase64,
      c.pixTicketUrl,
      c.mensagemWhatsapp,
      c.envioStatus,
      c.enviadoWhatsappEm,
      c.ultimoErro,
      c.paidAt,
      c.createdAt,
      c.updatedAt,
      cl.nome AS clienteNome,
      cl.whatsapp AS clienteWhatsapp,
      cl.email AS clienteEmail,
      cl.streaming AS clienteStreaming,
      cl.proximoVencimento AS clienteProximoVencimento
    FROM cobrancas c
    INNER JOIN clientes cl ON cl.id = c.clienteId
    ORDER BY c.createdAt DESC
    LIMIT ?
  `).all(limit).map(enrichChargeRow);
}

function listLogs(limit = 60) {
  return db.prepare(`
    SELECT id, nivel, origem, mensagem, detalhes, createdAt
    FROM automacao_logs
    ORDER BY createdAt DESC
    LIMIT ?
  `).all(limit).map((row) => ({
    ...row,
    detalhes: safeJsonParse(row.detalhes, row.detalhes),
  }));
}

function getClienteById(id) {
  const row = db.prepare(`
    SELECT
      id,
      nome,
      whatsapp,
      email,
      cpf,
      streaming,
      valor,
      proximoVencimento,
      recorrenciaMeses,
      ativo,
      automacaoAtiva,
      observacao,
      createdAt,
      updatedAt
    FROM clientes
    WHERE id = ?
  `).get(id);
  return row ? mapClienteRow(row) : null;
}

function getCobrancaById(id) {
  const row = db.prepare(`
    SELECT
      c.id,
      c.clienteId,
      c.referencia,
      c.valor,
      c.status,
      c.mercadoPagoPaymentId,
      c.mercadoPagoStatus,
      c.mercadoPagoStatusDetail,
      c.externalReference,
      c.pixQrCode,
      c.pixQrCodeBase64,
      c.pixTicketUrl,
      c.mensagemWhatsapp,
      c.envioStatus,
      c.enviadoWhatsappEm,
      c.ultimoErro,
      c.paidAt,
      c.createdAt,
      c.updatedAt,
      cl.nome AS clienteNome,
      cl.whatsapp AS clienteWhatsapp,
      cl.email AS clienteEmail,
      cl.streaming AS clienteStreaming,
      cl.proximoVencimento AS clienteProximoVencimento
    FROM cobrancas c
    INNER JOIN clientes cl ON cl.id = c.clienteId
    WHERE c.id = ?
  `).get(id);
  return row ? enrichChargeRow(row) : null;
}

function getCobrancaByClientAndReference(clienteId, referencia) {
  const row = db.prepare(`
    SELECT
      c.id,
      c.clienteId,
      c.referencia,
      c.valor,
      c.status,
      c.mercadoPagoPaymentId,
      c.mercadoPagoStatus,
      c.mercadoPagoStatusDetail,
      c.externalReference,
      c.pixQrCode,
      c.pixQrCodeBase64,
      c.pixTicketUrl,
      c.mensagemWhatsapp,
      c.envioStatus,
      c.enviadoWhatsappEm,
      c.ultimoErro,
      c.paidAt,
      c.createdAt,
      c.updatedAt,
      cl.nome AS clienteNome,
      cl.whatsapp AS clienteWhatsapp,
      cl.email AS clienteEmail,
      cl.streaming AS clienteStreaming,
      cl.proximoVencimento AS clienteProximoVencimento
    FROM cobrancas c
    INNER JOIN clientes cl ON cl.id = c.clienteId
    WHERE c.clienteId = ? AND c.referencia = ?
  `).get(clienteId, referencia);
  return row ? enrichChargeRow(row) : null;
}

function getCobrancaByPaymentId(paymentId) {
  const row = db.prepare(`
    SELECT
      c.id,
      c.clienteId,
      c.referencia,
      c.valor,
      c.status,
      c.mercadoPagoPaymentId,
      c.mercadoPagoStatus,
      c.mercadoPagoStatusDetail,
      c.externalReference,
      c.pixQrCode,
      c.pixQrCodeBase64,
      c.pixTicketUrl,
      c.mensagemWhatsapp,
      c.envioStatus,
      c.enviadoWhatsappEm,
      c.ultimoErro,
      c.paidAt,
      c.createdAt,
      c.updatedAt,
      cl.nome AS clienteNome,
      cl.whatsapp AS clienteWhatsapp,
      cl.email AS clienteEmail,
      cl.streaming AS clienteStreaming,
      cl.proximoVencimento AS clienteProximoVencimento
    FROM cobrancas c
    INNER JOIN clientes cl ON cl.id = c.clienteId
    WHERE c.mercadoPagoPaymentId = ?
  `).get(String(paymentId));
  return row ? enrichChargeRow(row) : null;
}

function getCobrancaByExternalReference(externalReference) {
  const row = db.prepare(`
    SELECT
      c.id,
      c.clienteId,
      c.referencia,
      c.valor,
      c.status,
      c.mercadoPagoPaymentId,
      c.mercadoPagoStatus,
      c.mercadoPagoStatusDetail,
      c.externalReference,
      c.pixQrCode,
      c.pixQrCodeBase64,
      c.pixTicketUrl,
      c.mensagemWhatsapp,
      c.envioStatus,
      c.enviadoWhatsappEm,
      c.ultimoErro,
      c.paidAt,
      c.createdAt,
      c.updatedAt,
      cl.nome AS clienteNome,
      cl.whatsapp AS clienteWhatsapp,
      cl.email AS clienteEmail,
      cl.streaming AS clienteStreaming,
      cl.proximoVencimento AS clienteProximoVencimento
    FROM cobrancas c
    INNER JOIN clientes cl ON cl.id = c.clienteId
    WHERE c.externalReference = ?
  `).get(externalReference);
  return row ? enrichChargeRow(row) : null;
}

function mapClienteRow(row) {
  return {
    ...row,
    ativo: Boolean(row.ativo),
    automacaoAtiva: Boolean(row.automacaoAtiva),
    valor: Number(row.valor),
    recorrenciaMeses: Number(row.recorrenciaMeses),
  };
}

function enrichChargeRow(row) {
  const charge = {
    ...row,
    valor: Number(row.valor),
    manualWhatsappUrl: buildManualWhatsAppUrl(row.clienteWhatsapp, buildChargeTextMessage({
      nome: row.clienteNome,
      streaming: row.clienteStreaming,
    }, {
      referencia: row.referencia,
      valor: Number(row.valor),
      pixQrCode: row.pixQrCode,
      pixTicketUrl: row.pixTicketUrl,
    })),
  };
  return charge;
}

function insertPontos(pontos, preserveMeta = false) {
  const statement = db.prepare(`
    INSERT OR REPLACE INTO pontos (id, nome, cargo, tipo, observacao, timestamp)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  for (const rawItem of pontos) {
    const ponto = normalizePontoPayload(rawItem, { preserveMeta });
    statement.run(ponto.id, ponto.nome, ponto.cargo, ponto.tipo, ponto.observacao, ponto.timestamp);
  }
}

function insertTickets(tickets, preserveMeta = false) {
  const statement = db.prepare(`
    INSERT OR REPLACE INTO tickets (id, clienteNome, whatsapp, streaming, analista, problema, solucao, prazo, status, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const rawItem of tickets) {
    const ticket = normalizeTicketPayload(rawItem, { preserveMeta });
    statement.run(
      ticket.id,
      ticket.clienteNome,
      ticket.whatsapp,
      ticket.streaming,
      ticket.analista,
      ticket.problema,
      ticket.solucao,
      ticket.prazo,
      ticket.status,
      ticket.createdAt,
    );
  }
}

function insertClientes(clientes, preserveMeta = false) {
  const statement = db.prepare(`
    INSERT OR REPLACE INTO clientes (
      id, nome, whatsapp, email, cpf, streaming, valor, proximoVencimento,
      recorrenciaMeses, ativo, automacaoAtiva, observacao, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const rawItem of clientes) {
    const cliente = normalizeClientePayload(rawItem, { preserveMeta });
    statement.run(
      cliente.id,
      cliente.nome,
      cliente.whatsapp,
      cliente.email,
      cliente.cpf,
      cliente.streaming,
      cliente.valor,
      cliente.proximoVencimento,
      cliente.recorrenciaMeses,
      cliente.ativo ? 1 : 0,
      cliente.automacaoAtiva ? 1 : 0,
      cliente.observacao,
      cliente.createdAt,
      cliente.updatedAt,
    );
  }
}

function insertCobrancas(cobrancas, preserveMeta = false) {
  const statement = db.prepare(`
    INSERT OR REPLACE INTO cobrancas (
      id, clienteId, referencia, valor, status, mercadoPagoPaymentId, mercadoPagoStatus,
      mercadoPagoStatusDetail, externalReference, pixQrCode, pixQrCodeBase64, pixTicketUrl,
      mensagemWhatsapp, envioStatus, enviadoWhatsappEm, ultimoErro, paidAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const rawItem of cobrancas) {
    const charge = normalizeChargePayload(rawItem, { preserveMeta });
    statement.run(
      charge.id,
      charge.clienteId,
      charge.referencia,
      charge.valor,
      charge.status,
      charge.mercadoPagoPaymentId,
      charge.mercadoPagoStatus,
      charge.mercadoPagoStatusDetail,
      charge.externalReference,
      charge.pixQrCode,
      charge.pixQrCodeBase64,
      charge.pixTicketUrl,
      charge.mensagemWhatsapp,
      charge.envioStatus,
      charge.enviadoWhatsappEm,
      charge.ultimoErro,
      charge.paidAt,
      charge.createdAt,
      charge.updatedAt,
    );
  }
}

function clearAllData() {
  db.exec('DELETE FROM pontos; DELETE FROM tickets; DELETE FROM cobrancas; DELETE FROM clientes; DELETE FROM automacao_logs;');
}

function buildDemoPayload() {
  const clientAId = crypto.randomUUID();
  const clientBId = crypto.randomUUID();
  const paidChargeId = crypto.randomUUID();
  const pendingChargeId = crypto.randomUUID();
  const now = new Date().toISOString();

  return {
    pontos: [
      {
        id: crypto.randomUUID(),
        nome: 'Maria Oliveira',
        cargo: 'Analista de Suporte',
        tipo: 'entrada',
        observacao: 'Inicio do turno da manha',
        timestamp: todayAt(8, 5),
      },
      {
        id: crypto.randomUUID(),
        nome: 'Carlos Souza',
        cargo: 'Supervisor de Operacoes',
        tipo: 'entrada',
        observacao: 'Abertura da operacao',
        timestamp: todayAt(7, 50),
      },
    ],
    tickets: [
      {
        id: crypto.randomUUID(),
        clienteNome: 'Joao Pereira',
        whatsapp: '(11) 99876-5512',
        streaming: 'Netflix',
        analista: 'Maria Oliveira',
        problema: 'Erro de login em duas telas simultaneas.',
        solucao: 'Revisao do dispositivo principal e redefinicao de senha.',
        prazo: todayOffset(1),
        status: 'Em andamento',
        createdAt: now,
      },
      {
        id: crypto.randomUUID(),
        clienteNome: 'Fernanda Lima',
        whatsapp: '(21) 99777-8831',
        streaming: 'Disney+',
        analista: 'Carlos Souza',
        problema: 'Cobranca duplicada.',
        solucao: 'Ajuste cadastral e retorno financeiro.',
        prazo: todayOffset(0),
        status: 'Pendente',
        createdAt: todayAt(9, 30),
      },
    ],
    clientes: [
      {
        id: clientAId,
        nome: 'Marcos Lima',
        whatsapp: '5511999123456',
        email: 'marcos@example.com',
        cpf: '12345678909',
        streaming: 'Netflix Premium',
        valor: 49.9,
        proximoVencimento: todayOffset(0),
        recorrenciaMeses: 1,
        ativo: true,
        automacaoAtiva: true,
        observacao: 'Cliente prefere receber logo cedo.',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: clientBId,
        nome: 'Paula Santos',
        whatsapp: '5521999765432',
        email: 'paula@example.com',
        cpf: '98765432100',
        streaming: 'Disney+ Anual',
        valor: 35.0,
        proximoVencimento: todayOffset(-1),
        recorrenciaMeses: 1,
        ativo: true,
        automacaoAtiva: true,
        observacao: 'Renovacao em atraso.',
        createdAt: now,
        updatedAt: now,
      },
    ],
    cobrancas: [
      {
        id: paidChargeId,
        clienteId: clientAId,
        referencia: todayOffset(-30),
        valor: 49.9,
        status: 'approved',
        mercadoPagoPaymentId: '1234567890',
        mercadoPagoStatus: 'approved',
        mercadoPagoStatusDetail: 'accredited',
        externalReference: `streamcare:${clientAId}:${todayOffset(-30)}`,
        pixQrCode: '00020126580014BR.GOV.BCB.PIX0136demo-pix-pago-123520400005303986540549.905802BR5920STREAMCARE DEMO6009SAO PAULO62140510PAGO123456304A1B2',
        pixQrCodeBase64: '',
        pixTicketUrl: 'https://www.mercadopago.com.br/payments/demo-paid',
        mensagemWhatsapp: 'Pagamento aprovado em demonstracao.',
        envioStatus: 'enviado',
        enviadoWhatsappEm: todayAt(10, 15),
        ultimoErro: '',
        paidAt: todayAt(10, 17),
        createdAt: todayAt(10, 0),
        updatedAt: todayAt(10, 17),
      },
      {
        id: pendingChargeId,
        clienteId: clientBId,
        referencia: todayOffset(0),
        valor: 35.0,
        status: 'pending',
        mercadoPagoPaymentId: '9988776655',
        mercadoPagoStatus: 'pending',
        mercadoPagoStatusDetail: 'pending_waiting_transfer',
        externalReference: `streamcare:${clientBId}:${todayOffset(0)}`,
        pixQrCode: '00020126580014BR.GOV.BCB.PIX0136demo-pix-pendente-456520400005303986540535.005802BR5920STREAMCARE DEMO6009SAO PAULO62140510PEND4567896304C3D4',
        pixQrCodeBase64: '',
        pixTicketUrl: 'https://www.mercadopago.com.br/payments/demo-pending',
        mensagemWhatsapp: 'Ola Paula, sua renovacao esta disponivel. Pix: demo-pix-pendente-456',
        envioStatus: 'enviado',
        enviadoWhatsappEm: todayAt(9, 15),
        ultimoErro: '',
        paidAt: '',
        createdAt: todayAt(9, 0),
        updatedAt: todayAt(9, 15),
      },
    ],
  };
}

function normalizePontoPayload(payload, options = {}) {
  const preserveMeta = Boolean(options.preserveMeta);
  return {
    id: preserveMeta ? normalizeOptionalId(payload.id) : crypto.randomUUID(),
    nome: requiredText(payload.nome, 'Nome do funcionario'),
    cargo: requiredText(payload.cargo, 'Cargo do funcionario'),
    tipo: normalizeTipo(payload.tipo),
    observacao: optionalText(payload.observacao),
    timestamp: preserveMeta ? normalizeTimestamp(payload.timestamp) : new Date().toISOString(),
  };
}

function normalizeTicketPayload(payload, options = {}) {
  const preserveMeta = Boolean(options.preserveMeta);
  return {
    id: preserveMeta ? normalizeOptionalId(payload.id) : crypto.randomUUID(),
    clienteNome: requiredText(payload.clienteNome, 'Nome do cliente'),
    whatsapp: requiredText(payload.whatsapp, 'WhatsApp do cliente'),
    streaming: requiredText(payload.streaming, 'Streaming'),
    analista: requiredText(payload.analista, 'Analista responsavel'),
    problema: requiredText(payload.problema, 'Problema'),
    solucao: requiredText(payload.solucao, 'Solucao'),
    prazo: normalizeDateOnly(payload.prazo),
    status: normalizeStatus(payload.status),
    createdAt: preserveMeta ? normalizeTimestamp(payload.createdAt) : new Date().toISOString(),
  };
}

function normalizeClientePayload(payload, options = {}) {
  const preserveMeta = Boolean(options.preserveMeta);
  const existing = options.existing || null;
  const nome = requiredText(payload.nome, 'Nome do cliente');
  const now = new Date().toISOString();

  return {
    id: preserveMeta ? requiredText(existing?.id || payload.id, 'ID do cliente') : crypto.randomUUID(),
    nome,
    whatsapp: requiredText(payload.whatsapp, 'WhatsApp do cliente'),
    email: normalizeEmail(payload.email),
    cpf: normalizeCpf(payload.cpf),
    streaming: requiredText(payload.streaming, 'Produto ou streaming'),
    valor: normalizeMoney(payload.valor, 'Valor da renovacao'),
    proximoVencimento: normalizeDateOnly(payload.proximoVencimento),
    recorrenciaMeses: normalizePositiveInteger(payload.recorrenciaMeses, 'Recorrencia em meses', 1),
    ativo: normalizeBoolean(payload.ativo, true),
    automacaoAtiva: normalizeBoolean(payload.automacaoAtiva, true),
    observacao: optionalText(payload.observacao),
    createdAt: preserveMeta ? normalizeTimestamp(existing?.createdAt || payload.createdAt || now) : now,
    updatedAt: now,
  };
}

function normalizeChargePayload(payload, options = {}) {
  const preserveMeta = Boolean(options.preserveMeta);
  const now = new Date().toISOString();
  return {
    id: preserveMeta ? normalizeOptionalId(payload.id) : crypto.randomUUID(),
    clienteId: requiredText(payload.clienteId, 'Cliente da cobranca'),
    referencia: normalizeDateOnly(payload.referencia),
    valor: normalizeMoney(payload.valor, 'Valor da cobranca'),
    status: optionalText(payload.status) || 'pending',
    mercadoPagoPaymentId: optionalText(payload.mercadoPagoPaymentId),
    mercadoPagoStatus: optionalText(payload.mercadoPagoStatus),
    mercadoPagoStatusDetail: optionalText(payload.mercadoPagoStatusDetail),
    externalReference: optionalText(payload.externalReference),
    pixQrCode: optionalText(payload.pixQrCode),
    pixQrCodeBase64: optionalText(payload.pixQrCodeBase64),
    pixTicketUrl: optionalText(payload.pixTicketUrl),
    mensagemWhatsapp: optionalText(payload.mensagemWhatsapp),
    envioStatus: optionalText(payload.envioStatus) || 'nao_enviado',
    enviadoWhatsappEm: preserveMeta ? optionalText(payload.enviadoWhatsappEm) : '',
    ultimoErro: optionalText(payload.ultimoErro),
    paidAt: preserveMeta ? optionalText(payload.paidAt) : '',
    createdAt: preserveMeta ? normalizeTimestamp(payload.createdAt || now) : now,
    updatedAt: preserveMeta ? normalizeTimestamp(payload.updatedAt || now) : now,
  };
}

function requiredText(value, fieldLabel) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(400, `${fieldLabel} e obrigatorio.`);
  }
  return value.trim();
}

function optionalText(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim();
}

function normalizeTipo(value) {
  if (value === 'entrada' || value === 'saida') {
    return value;
  }
  throw new AppError(400, 'Tipo de ponto invalido.');
}

function normalizeStatus(value) {
  const allowed = new Set(['Pendente', 'Em andamento', 'Concluido']);
  const normalized = value === 'Concluído' ? 'Concluido' : value;
  if (allowed.has(normalized)) {
    return normalized;
  }
  throw new AppError(400, 'Status invalido.');
}

function normalizeOptionalId(value) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  return crypto.randomUUID();
}

function normalizeTimestamp(value) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.valueOf())) {
      return parsed.toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizeDateOnly(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(400, 'Data obrigatoria.');
  }

  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.valueOf())) {
    throw new AppError(400, 'Data invalida.');
  }

  return parsed.toISOString().slice(0, 10);
}

function normalizeMoney(value, fieldLabel) {
  const number = typeof value === 'number' ? value : Number(String(value).replace(',', '.'));
  if (!Number.isFinite(number) || number <= 0) {
    throw new AppError(400, `${fieldLabel} precisa ser maior que zero.`);
  }
  return Number(number.toFixed(2));
}

function normalizePositiveInteger(value, fieldLabel, fallback = 1) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new AppError(400, `${fieldLabel} deve ser um numero inteiro positivo.`);
  }
  return number;
}

function normalizeBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (['true', '1', 'sim', 'yes', 'on'].includes(lowered)) return true;
    if (['false', '0', 'nao', 'não', 'no', 'off'].includes(lowered)) return false;
  }
  return fallback;
}

function normalizeEmail(value) {
  const email = requiredText(value, 'Email do cliente').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new AppError(400, 'Email invalido.');
  }
  return email;
}

function normalizeCpf(value) {
  const digits = String(value || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.length !== 11) {
    throw new AppError(400, 'CPF deve conter 11 digitos.');
  }
  return digits;
}

function getNextStatus(currentStatus) {
  if (currentStatus === 'Pendente') return 'Em andamento';
  if (currentStatus === 'Em andamento') return 'Concluido';
  return 'Pendente';
}

function withTransaction(work) {
  db.exec('BEGIN;');
  try {
    const result = work();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    db.exec('ROLLBACK;');
    throw error;
  }
}

function openEventStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const id = crypto.randomUUID();
  const heartbeat = setInterval(() => {
    writeSseEvent(res, 'heartbeat', { at: new Date().toISOString() });
  }, 25000);

  sseClients.set(id, { res, heartbeat });
  writeSseEvent(res, 'connected', { clientId: id, at: new Date().toISOString() });

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(id);
    res.end();
  });
}

function broadcastRefresh(payload) {
  for (const client of sseClients.values()) {
    writeSseEvent(client.res, 'refresh', {
      ...payload,
      at: new Date().toISOString(),
    });
  }
}

function writeSseEvent(res, eventName, payload) {
  res.write(`event: ${eventName}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function scheduleAutomation() {
  if (automationTimer) {
    clearInterval(automationTimer);
  }

  if (!CONFIG.autoBillingEnabled) {
    return;
  }

  setTimeout(() => {
    runAutomationCycle({ reason: 'startup' }).catch((error) => {
      console.error('Falha ao rodar automacao no startup:', error);
    });
  }, 2000);

  automationTimer = setInterval(() => {
    runAutomationCycle({ reason: 'interval' }).catch((error) => {
      console.error('Falha ao rodar automacao intervalar:', error);
    });
  }, CONFIG.autoBillingIntervalMinutes * 60 * 1000);
}

async function runAutomationCycle({ reason = 'interval' } = {}) {
  if (automationRunning) {
    return {
      ok: false,
      skipped: true,
      message: 'A automacao ja esta em execucao.',
    };
  }

  automationRunning = true;

  const summary = {
    ok: true,
    reason,
    checked: 0,
    created: 0,
    sent: 0,
    synced: 0,
    errors: 0,
    ranAt: new Date().toISOString(),
  };

  try {
    const today = todayDateString();
    const dueClients = db.prepare(`
      SELECT
        id,
        nome,
        whatsapp,
        email,
        cpf,
        streaming,
        valor,
        proximoVencimento,
        recorrenciaMeses,
        ativo,
        automacaoAtiva,
        observacao,
        createdAt,
        updatedAt
      FROM clientes
      WHERE ativo = 1 AND automacaoAtiva = 1 AND proximoVencimento <= ?
      ORDER BY proximoVencimento ASC, nome COLLATE NOCASE ASC
    `).all(today).map(mapClienteRow);

    summary.checked = dueClients.length;

    for (const cliente of dueClients) {
      try {
        let charge = getCobrancaByClientAndReference(cliente.id, cliente.proximoVencimento);

        if (!charge) {
          charge = await createOrReuseChargeForClient(cliente, {
            referenceDate: cliente.proximoVencimento,
            forceNew: false,
            origin: 'automation',
          });
          summary.created += 1;
        }

        if (isChargePending(charge) && charge.mercadoPagoPaymentId) {
          charge = await syncChargeStatus(charge.id, 'automation-sync', { failSilently: true });
          summary.synced += 1;
        }

        if (isChargePending(charge) && charge.envioStatus !== 'enviado') {
          const sent = await sendChargeToWhatsApp(charge.id, {
            forceResend: false,
            origin: 'automation',
            failSilently: true,
          });
          if (sent?.ok) {
            summary.sent += 1;
          }
        }
      } catch (error) {
        summary.errors += 1;
        insertLog('error', 'automation', `Falha ao processar ${cliente.nome}.`, {
          clienteId: cliente.id,
          error: error.message,
        });
      }
    }

    insertLog('info', 'automation', 'Ciclo de automacao executado.', summary);
    return summary;
  } finally {
    automationRunning = false;
  }
}

async function createOrReuseChargeForClient(cliente, options = {}) {
  const referenceDate = normalizeDateOnly(options.referenceDate || cliente.proximoVencimento);
  const forceNew = Boolean(options.forceNew);
  const origin = options.origin || 'manual';

  let existing = getCobrancaByClientAndReference(cliente.id, referenceDate);
  if (existing && !forceNew && !isChargeReissuable(existing)) {
    return existing;
  }

  assertMercadoPagoConfigured();

  const externalReference = `streamcare:${cliente.id}:${referenceDate}`;
  const nameParts = cliente.nome.trim().split(/\s+/);
  const firstName = nameParts.shift() || 'Cliente';
  const lastName = nameParts.join(' ') || 'StreamCare';
  const body = {
    transaction_amount: Number(cliente.valor.toFixed(2)),
    description: `Renovacao ${cliente.streaming} - ${cliente.nome}`,
    payment_method_id: 'pix',
    date_of_expiration: buildMercadoPagoExpiration(referenceDate),
    external_reference: externalReference,
    payer: {
      email: cliente.email,
      first_name: firstName,
      last_name: lastName,
    },
    metadata: {
      source: 'streamcare-control',
      cliente_id: cliente.id,
      referencia: referenceDate,
    },
  };

  if (cliente.cpf) {
    body.payer.identification = {
      type: 'CPF',
      number: cliente.cpf,
    };
  }

  if (CONFIG.publicBaseUrl) {
    body.notification_url = `${CONFIG.publicBaseUrl}/api/webhooks/mercado-pago`;
  }

  if (CONFIG.mercadoPago.statementDescriptor) {
    body.statement_descriptor = CONFIG.mercadoPago.statementDescriptor;
  }

  const payment = await mercadopagoRequest('/v1/payments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify(body),
  });

  const point = payment.point_of_interaction?.transaction_data || {};
  const status = String(payment.status || 'pending');
  const statusDetail = String(payment.status_detail || '');
  const paymentId = String(payment.id || '');
  const now = new Date().toISOString();
  const chargeId = existing?.id || crypto.randomUUID();

  db.prepare(`
    INSERT OR REPLACE INTO cobrancas (
      id, clienteId, referencia, valor, status, mercadoPagoPaymentId, mercadoPagoStatus,
      mercadoPagoStatusDetail, externalReference, pixQrCode, pixQrCodeBase64, pixTicketUrl,
      mensagemWhatsapp, envioStatus, enviadoWhatsappEm, ultimoErro, paidAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    chargeId,
    cliente.id,
    referenceDate,
    Number(cliente.valor.toFixed(2)),
    status,
    paymentId,
    status,
    statusDetail,
    externalReference,
    String(point.qr_code || ''),
    String(point.qr_code_base64 || ''),
    String(point.ticket_url || ''),
    existing?.mensagemWhatsapp || '',
    existing?.envioStatus && !forceNew ? existing.envioStatus : 'nao_enviado',
    forceNew ? '' : (existing?.enviadoWhatsappEm || ''),
    '',
    status === 'approved' ? now : (existing?.paidAt || ''),
    existing?.createdAt || now,
    now,
  );

  const charge = getCobrancaById(chargeId);
  insertLog('info', 'cobrancas', `Pix ${forceNew ? 'regerado' : 'gerado'} para ${cliente.nome}.`, {
    clienteId: cliente.id,
    chargeId,
    referencia: referenceDate,
    status,
    origin,
  });

  if (status === 'approved') {
    await handleApprovedCharge(charge, payment, 'payment-created-approved');
  }

  return getCobrancaById(chargeId);
}

async function syncChargeStatus(chargeId, origin = 'manual-sync', options = {}) {
  const failSilently = Boolean(options.failSilently);
  const charge = getCobrancaById(chargeId);
  if (!charge) {
    throw new AppError(404, 'Cobranca nao encontrada.');
  }
  if (!charge.mercadoPagoPaymentId) {
    throw new AppError(400, 'Esta cobranca ainda nao possui pagamento vinculado no Mercado Pago.');
  }

  assertMercadoPagoConfigured();

  try {
    const payment = await mercadopagoRequest(`/v1/payments/${encodeURIComponent(charge.mercadoPagoPaymentId)}`, {
      method: 'GET',
    });

    const updated = upsertChargeFromMercadoPagoPayment(payment, charge.id);

    insertLog('info', 'cobrancas', `Status da cobranca sincronizado para ${updated.clienteNome}.`, {
      chargeId: updated.id,
      status: updated.status,
      origin,
    });

    if (updated.status === 'approved') {
      await handleApprovedCharge(updated, payment, origin);
      return getCobrancaById(updated.id);
    }

    return updated;
  } catch (error) {
    if (failSilently) {
      return charge;
    }
    throw error;
  }
}

function upsertChargeFromMercadoPagoPayment(payment, existingChargeId = '') {
  const paymentId = String(payment.id || '');
  const existing = existingChargeId
    ? getCobrancaById(existingChargeId)
    : getCobrancaByPaymentId(paymentId) || getCobrancaByExternalReference(String(payment.external_reference || ''));

  if (!existing) {
    throw new AppError(404, 'Nao foi encontrada cobranca correspondente para o pagamento retornado.');
  }

  const point = payment.point_of_interaction?.transaction_data || {};
  const status = String(payment.status || existing.status || 'pending');
  const statusDetail = String(payment.status_detail || '');
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE cobrancas
    SET status = ?, mercadoPagoPaymentId = ?, mercadoPagoStatus = ?, mercadoPagoStatusDetail = ?,
        externalReference = ?, pixQrCode = ?, pixQrCodeBase64 = ?, pixTicketUrl = ?,
        ultimoErro = ?, paidAt = ?, updatedAt = ?
    WHERE id = ?
  `).run(
    status,
    paymentId,
    status,
    statusDetail,
    String(payment.external_reference || existing.externalReference || ''),
    String(point.qr_code || existing.pixQrCode || ''),
    String(point.qr_code_base64 || existing.pixQrCodeBase64 || ''),
    String(point.ticket_url || existing.pixTicketUrl || ''),
    status === 'rejected' ? statusDetail || 'Pagamento rejeitado.' : '',
    status === 'approved' ? normalizeTimestamp(payment.date_approved || now) : existing.paidAt || '',
    now,
    existing.id,
  );

  return getCobrancaById(existing.id);
}

async function sendChargeToWhatsApp(chargeId, options = {}) {
  const forceResend = Boolean(options.forceResend);
  const origin = options.origin || 'manual';
  const failSilently = Boolean(options.failSilently);
  const charge = getCobrancaById(chargeId);

  if (!charge) {
    throw new AppError(404, 'Cobranca nao encontrada.');
  }

  if (!forceResend && charge.envioStatus === 'enviado') {
    return {
      ok: true,
      reused: true,
      message: 'Mensagem ja havia sido enviada para esta cobranca.',
      charge,
    };
  }

  if (!isChargePending(charge)) {
    throw new AppError(400, 'So e possivel enviar WhatsApp para cobrancas pendentes.');
  }

  assertWhatsAppConfigured();

  const to = normalizePhoneForWhatsApp(charge.clienteWhatsapp);
  const textMessage = buildChargeTextMessage({
    nome: charge.clienteNome,
    streaming: charge.clienteStreaming,
  }, charge);

  const payload = {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: CONFIG.whatsapp.templateName,
      language: {
        code: CONFIG.whatsapp.templateLanguage,
      },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: truncateTemplateParam(charge.clienteNome, 60) },
            { type: 'text', text: truncateTemplateParam(charge.clienteStreaming, 60) },
            { type: 'text', text: truncateTemplateParam(formatDateOnly(charge.referencia), 30) },
            { type: 'text', text: truncateTemplateParam(formatCurrency(charge.valor), 30) },
            { type: 'text', text: truncateTemplateParam(charge.pixQrCode || charge.pixTicketUrl || 'Pix nao disponivel', 1024) },
          ],
        },
      ],
    },
  };

  try {
    const result = await whatsappRequest(`/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    db.prepare(`
      UPDATE cobrancas
      SET mensagemWhatsapp = ?, envioStatus = 'enviado', enviadoWhatsappEm = ?, ultimoErro = '', updatedAt = ?
      WHERE id = ?
    `).run(textMessage, new Date().toISOString(), new Date().toISOString(), charge.id);

    const updated = getCobrancaById(charge.id);
    insertLog('info', 'whatsapp', `Mensagem enviada para ${updated.clienteNome}.`, {
      chargeId: updated.id,
      recipient: to,
      origin,
      providerMessageId: result.messages?.[0]?.id || '',
    });

    return {
      ok: true,
      charge: updated,
      provider: result,
    };
  } catch (error) {
    db.prepare(`
      UPDATE cobrancas
      SET envioStatus = 'erro_envio', ultimoErro = ?, updatedAt = ?
      WHERE id = ?
    `).run(error.message, new Date().toISOString(), charge.id);

    insertLog('error', 'whatsapp', `Falha ao enviar mensagem para ${charge.clienteNome}.`, {
      chargeId: charge.id,
      origin,
      error: error.message,
    });

    if (failSilently) {
      return {
        ok: false,
        charge: getCobrancaById(charge.id),
        message: error.message,
      };
    }
    throw error;
  }
}

async function handleApprovedCharge(charge, payment, origin = 'webhook') {
  const cliente = getClienteById(charge.clienteId);
  if (!cliente) {
    return;
  }

  const nextDue = addMonthsToDateOnly(charge.referencia, cliente.recorrenciaMeses);
  const shouldAdvance = cliente.proximoVencimento <= charge.referencia;

  if (shouldAdvance) {
    db.prepare(`
      UPDATE clientes
      SET proximoVencimento = ?, updatedAt = ?
      WHERE id = ?
    `).run(nextDue, new Date().toISOString(), cliente.id);
  }

  insertLog('info', 'pagamentos', `Pagamento aprovado para ${cliente.nome}.`, {
    chargeId: charge.id,
    clienteId: cliente.id,
    referencia: charge.referencia,
    origin,
    paymentId: String(payment.id || charge.mercadoPagoPaymentId || ''),
    advancedTo: shouldAdvance ? nextDue : cliente.proximoVencimento,
  });

  if (CONFIG.whatsapp.confirmationTemplateName) {
    try {
      await sendConfirmationWhatsApp(cliente, charge);
    } catch (error) {
      insertLog('error', 'whatsapp', `Falha ao enviar confirmacao para ${cliente.nome}.`, {
        clienteId: cliente.id,
        chargeId: charge.id,
        error: error.message,
      });
    }
  }
}

async function sendConfirmationWhatsApp(cliente, charge) {
  assertWhatsAppConfigured({ requireConfirmationTemplate: true });

  const payload = {
    messaging_product: 'whatsapp',
    to: normalizePhoneForWhatsApp(cliente.whatsapp),
    type: 'template',
    template: {
      name: CONFIG.whatsapp.confirmationTemplateName,
      language: {
        code: CONFIG.whatsapp.templateLanguage,
      },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: truncateTemplateParam(cliente.nome, 60) },
            { type: 'text', text: truncateTemplateParam(cliente.streaming, 60) },
            { type: 'text', text: truncateTemplateParam(formatCurrency(charge.valor), 30) },
            { type: 'text', text: truncateTemplateParam(formatDateOnly(charge.referencia), 30) },
          ],
        },
      ],
    },
  };

  await whatsappRequest('/messages', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

async function handleMercadoPagoWebhook(req, res, url, payload) {
  const queryId = url.searchParams.get('data.id') || url.searchParams.get('id') || '';
  const paymentId = queryId || String(payload?.data?.id || '');

  if (!paymentId) {
    insertLog('info', 'mercado-pago-webhook', 'Webhook recebido sem payment id.', {
      query: Object.fromEntries(url.searchParams.entries()),
      payload,
    });
    sendJson(res, 200, { ok: true, ignored: true });
    return;
  }

  if (CONFIG.mercadoPago.webhookSecret) {
    const valid = verifyMercadoPagoSignature(req.headers, url, CONFIG.mercadoPago.webhookSecret);
    if (!valid) {
      insertLog('error', 'mercado-pago-webhook', 'Assinatura invalida no webhook do Mercado Pago.', {
        paymentId,
        headers: {
          xSignature: req.headers['x-signature'] || '',
          xRequestId: req.headers['x-request-id'] || '',
        },
      });
      sendJson(res, 401, { error: 'Assinatura invalida.' });
      return;
    }
  }

  try {
    assertMercadoPagoConfigured();
    const payment = await mercadopagoRequest(`/v1/payments/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
    });
    const charge = upsertChargeFromMercadoPagoPayment(payment);

    if (charge.status === 'approved') {
      await handleApprovedCharge(charge, payment, 'mercado-pago-webhook');
    }

    insertLog('info', 'mercado-pago-webhook', `Webhook processado para pagamento ${paymentId}.`, {
      paymentId,
      chargeId: charge.id,
      status: charge.status,
    });

    sendJson(res, 200, { ok: true });
    broadcastRefresh({ entity: 'cobrancas', action: 'webhook-updated' });
  } catch (error) {
    insertLog('error', 'mercado-pago-webhook', 'Falha ao processar webhook do Mercado Pago.', {
      paymentId,
      error: error.message,
      payload,
    });
    throw error;
  }
}

function verifyMercadoPagoSignature(headers, url, secret) {
  const xSignature = String(headers['x-signature'] || '');
  const xRequestId = String(headers['x-request-id'] || '');
  if (!xSignature) return false;

  let ts = '';
  let v1 = '';

  for (const part of xSignature.split(',')) {
    const [rawKey, rawValue] = part.split('=', 2);
    const key = String(rawKey || '').trim();
    const value = String(rawValue || '').trim();
    if (key === 'ts') ts = value;
    if (key === 'v1') v1 = value;
  }

  const dataId = String(url.searchParams.get('data.id') || '').trim();
  const manifestParts = [];
  if (dataId) manifestParts.push(`id:${dataId.toLowerCase()};`);
  if (xRequestId) manifestParts.push(`request-id:${xRequestId};`);
  if (ts) manifestParts.push(`ts:${ts};`);
  const manifest = manifestParts.join('');

  if (!manifest || !v1) return false;

  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  if (expected.length !== v1.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
}

async function handleWhatsAppVerification(req, res, searchParams) {
  const mode = searchParams.get('hub.mode') || '';
  const token = searchParams.get('hub.verify_token') || '';
  const challenge = searchParams.get('hub.challenge') || '';

  if (!CONFIG.whatsapp.verifyToken) {
    throw new AppError(400, 'WHATSAPP_VERIFY_TOKEN nao configurado no servidor.');
  }

  if (mode === 'subscribe' && token === CONFIG.whatsapp.verifyToken) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(challenge);
    return;
  }

  throw new AppError(403, 'Falha ao validar webhook do WhatsApp.');
}

function assertMercadoPagoConfigured() {
  if (!CONFIG.mercadoPago.accessToken) {
    throw new AppError(400, 'Configure MERCADO_PAGO_ACCESS_TOKEN antes de gerar cobrancas Pix.');
  }
}

function assertWhatsAppConfigured(options = {}) {
  const requireConfirmationTemplate = Boolean(options.requireConfirmationTemplate);
  if (!CONFIG.whatsapp.accessToken || !CONFIG.whatsapp.phoneNumberId || !CONFIG.whatsapp.templateName) {
    throw new AppError(400, 'Configure WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID e WHATSAPP_TEMPLATE_NAME antes de enviar cobrancas automaticas.');
  }
  if (requireConfirmationTemplate && !CONFIG.whatsapp.confirmationTemplateName) {
    throw new AppError(400, 'Configure WHATSAPP_CONFIRMATION_TEMPLATE_NAME para enviar confirmacoes.');
  }
}

async function mercadopagoRequest(endpoint, options = {}) {
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${CONFIG.mercadoPago.accessToken}`,
    ...(options.headers || {}),
  };

  return await httpJson(`${CONFIG.mercadoPago.apiBase}${endpoint}`, {
    ...options,
    headers,
  });
}

async function whatsappRequest(endpoint, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${CONFIG.whatsapp.accessToken}`,
    ...(options.headers || {}),
  };

  const url = `https://graph.facebook.com/${CONFIG.whatsapp.graphVersion}/${CONFIG.whatsapp.phoneNumberId}${endpoint}`;
  return await httpJson(url, {
    ...options,
    headers,
  });
}

async function httpJson(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await response.text();
    const payload = text ? safeJsonParse(text, null) : null;

    if (!response.ok) {
      const message = payload?.message || payload?.error || payload?.cause?.[0]?.description || response.statusText || 'Falha na requisicao externa.';
      throw new AppError(502, `${message}`);
    }

    return payload;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new AppError(504, 'Tempo limite excedido na comunicacao com a integracao externa.');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function isChargePending(charge) {
  return new Set(['pending', 'in_process']).has(String(charge.status || '').toLowerCase());
}

function isChargeReissuable(charge) {
  return new Set(['cancelled', 'rejected', 'expired', 'error']).has(String(charge.status || '').toLowerCase());
}

function buildMercadoPagoExpiration(dateOnly) {
  return `${dateOnly}T23:59:59.000-03:00`;
}

function buildChargeTextMessage(cliente, charge) {
  const lines = [
    `Ola ${cliente.nome}, sua renovacao de ${cliente.streaming} venceu em ${formatDateOnly(charge.referencia)}.`,
    `Valor: ${formatCurrency(charge.valor)}`,
  ];

  if (charge.pixQrCode) {
    lines.push('Pix copia e cola:');
    lines.push(charge.pixQrCode);
  }

  if (charge.pixTicketUrl) {
    lines.push(`Link do Pix: ${charge.pixTicketUrl}`);
  }

  lines.push('Assim que o pagamento for confirmado, a renovacao sera atualizada.');
  return lines.join('\n');
}

function buildManualWhatsAppUrl(phone, message) {
  const normalized = normalizePhoneForWhatsApp(phone, { allowFallback: true });
  if (!normalized) return '';
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
}

function normalizePhoneForWhatsApp(phone, options = {}) {
  const allowFallback = Boolean(options.allowFallback);
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits && allowFallback) return '';
  if (!digits) {
    throw new AppError(400, 'WhatsApp do cliente invalido.');
  }
  if (digits.length < 10 || digits.length > 15) {
    throw new AppError(400, 'WhatsApp deve ter entre 10 e 15 digitos em formato internacional.');
  }
  return digits;
}

function truncateTemplateParam(value, maxLength) {
  const stringValue = String(value || '').trim();
  if (stringValue.length <= maxLength) return stringValue;
  return `${stringValue.slice(0, maxLength - 1)}…`;
}

function addMonthsToDateOnly(dateOnly, months) {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const zeroBasedTargetMonth = (month - 1) + months;
  const targetYear = year + Math.floor(zeroBasedTargetMonth / 12);
  const targetMonth = ((zeroBasedTargetMonth % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const safeDay = Math.min(day, lastDay);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(safeDay).padStart(2, '0')}`;
}

function todayDateString() {
  return new Date().toISOString().slice(0, 10);
}

function formatCurrency(value) {
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(Number(value || 0));
}

function formatDateOnly(value) {
  if (!value) return '';
  const [year, month, day] = String(value).split('-');
  if (!year || !month || !day) return value;
  return `${day}/${month}/${year}`;
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) continue;

    const key = line.slice(0, separatorIndex).trim();
    let value = line.slice(separatorIndex + 1).trim();

    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function normalizeBaseUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

function insertLog(nivel, origem, mensagem, detalhes = {}) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO automacao_logs (id, nivel, origem, mensagem, detalhes, createdAt)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    crypto.randomUUID(),
    nivel,
    origem,
    mensagem,
    JSON.stringify(detalhes),
    now,
  );

  db.prepare(`
    DELETE FROM automacao_logs
    WHERE id IN (
      SELECT id FROM automacao_logs
      ORDER BY createdAt DESC
      LIMIT -1 OFFSET 500
    )
  `).run();
}

async function serveStaticFile(res, pathname) {
  const requestedPath = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(path.join(PUBLIC_DIR, requestedPath));

  if (!safePath.startsWith(PUBLIC_DIR)) {
    throw new AppError(403, 'Acesso negado.');
  }

  let stats;
  try {
    stats = await fsp.stat(safePath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new AppError(404, 'Arquivo nao encontrado.');
    }
    throw error;
  }

  if (stats.isDirectory()) {
    throw new AppError(404, 'Arquivo nao encontrado.');
  }

  const ext = path.extname(safePath).toLowerCase();
  const contentType = getContentType(ext);
  const fileBuffer = await fsp.readFile(safePath);

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': fileBuffer.length,
  });
  res.end(fileBuffer);
}

function getContentType(ext) {
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
  };

  return map[ext] || 'application/octet-stream';
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Accept');
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendNoContent(res) {
  res.writeHead(204);
  res.end();
}

function handleError(res, error) {
  const statusCode = error instanceof AppError ? error.statusCode : 500;
  const message = error instanceof AppError ? error.message : 'Erro interno no servidor.';

  if (!(error instanceof AppError)) {
    console.error(error);
  }

  if (res.headersSent) {
    res.end();
    return;
  }

  sendJson(res, statusCode, { error: message });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';

    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1024 * 1024 * 2) {
        reject(new AppError(413, 'Corpo da requisicao muito grande.'));
        req.destroy();
      }
    });

    req.on('end', () => {
      if (!body) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(new AppError(400, 'JSON invalido.'));
      }
    });

    req.on('error', (error) => {
      reject(error);
    });
  });
}

function safeJsonParse(value, fallback) {
  try {
    return JSON.parse(value);
  } catch (error) {
    return fallback;
  }
}

function todayAt(hours, minutes) {
  const date = new Date();
  date.setHours(hours, minutes, 0, 0);
  return date.toISOString();
}

function todayOffset(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
}

class AppError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
  }
}
