const state = {
  pontos: [],
  tickets: [],
  clientes: [],
  cobrancas: [],
  logs: [],
  diagnostics: null,
  serverTime: null,
  clientSortAsc: true,
};

const els = {};
let eventSource = null;
let refreshDebounce = null;
let toastTimer = null;

const currencyFormatter = new Intl.NumberFormat('pt-BR', {
  style: 'currency',
  currency: 'BRL',
});

document.addEventListener('DOMContentLoaded', () => {
  cacheElements();
  bindEvents();
  seedFormDefaults();
  loadBootstrap();
  startEventStream();
});

function cacheElements() {
  els.statusChips = document.getElementById('statusChips');
  els.statsGrid = document.getElementById('statsGrid');
  els.diagnosticsList = document.getElementById('diagnosticsList');
  els.clientList = document.getElementById('clientList');
  els.chargeList = document.getElementById('chargeList');
  els.ticketList = document.getElementById('ticketList');
  els.pontoList = document.getElementById('pontoList');
  els.logList = document.getElementById('logList');
  els.toast = document.getElementById('toast');
  els.clientForm = document.getElementById('clientForm');
  els.clientCancelBtn = document.getElementById('clientCancelBtn');
  els.pontoForm = document.getElementById('pontoForm');
  els.ticketForm = document.getElementById('ticketForm');
  els.refreshBtn = document.getElementById('refreshBtn');
  els.runAutomationBtn = document.getElementById('runAutomationBtn');
  els.loadDemoBtn = document.getElementById('loadDemoBtn');
  els.resetBtn = document.getElementById('resetBtn');
  els.exportClientsBtn = document.getElementById('exportClientsBtn');
  els.exportChargesBtn = document.getElementById('exportChargesBtn');
  els.exportTicketsBtn = document.getElementById('exportTicketsBtn');
  els.exportPontosBtn = document.getElementById('exportPontosBtn');
  els.sortClientsBtn = document.getElementById('sortClientsBtn');
}

function bindEvents() {
  els.refreshBtn.addEventListener('click', () => loadBootstrap(true));
  els.runAutomationBtn.addEventListener('click', async () => {
    await withBusy(els.runAutomationBtn, async () => {
      const result = await api('/api/automacao/run', { method: 'POST' });
      showToast(`Automação executada: ${result.created} Pix gerado(s), ${result.sent} WhatsApp enviado(s).`, 'success');
      await loadBootstrap(true);
    });
  });

  els.loadDemoBtn.addEventListener('click', async () => {
    if (!window.confirm('Carregar a base demo? Isso substitui os dados atuais.')) return;
    await withBusy(els.loadDemoBtn, async () => {
      await api('/api/demo', { method: 'POST' });
      showToast('Carga demo aplicada.', 'success');
      await loadBootstrap(true);
    });
  });

  els.resetBtn.addEventListener('click', async () => {
    if (!window.confirm('Tem certeza que deseja apagar todos os dados?')) return;
    await withBusy(els.resetBtn, async () => {
      await api('/api/reset', { method: 'DELETE' });
      showToast('Base limpa com sucesso.', 'success');
      resetClientForm();
      seedFormDefaults();
      await loadBootstrap(true);
    });
  });

  els.clientForm.addEventListener('submit', handleClientSubmit);
  els.clientCancelBtn.addEventListener('click', resetClientForm);
  els.pontoForm.addEventListener('submit', handlePontoSubmit);
  els.ticketForm.addEventListener('submit', handleTicketSubmit);

  els.exportClientsBtn.addEventListener('click', () => exportClients());
  els.exportChargesBtn.addEventListener('click', () => exportCharges());
  els.exportTicketsBtn.addEventListener('click', () => exportTickets());
  els.exportPontosBtn.addEventListener('click', () => exportPontos());
  els.sortClientsBtn.addEventListener('click', () => {
    state.clientSortAsc = !state.clientSortAsc;
    renderClients();
    showToast(`Clientes ordenados por vencimento ${state.clientSortAsc ? 'crescente' : 'decrescente'}.`);
  });

  document.body.addEventListener('click', handleDelegatedClick);
}

function seedFormDefaults() {
  const today = todayIso();
  if (!els.clientForm.proximoVencimento.value) {
    els.clientForm.proximoVencimento.value = today;
  }
  if (!els.ticketForm.prazo.value) {
    els.ticketForm.prazo.value = today;
  }
}

async function loadBootstrap(showFeedback = false) {
  try {
    const payload = await api('/api/bootstrap');
    state.pontos = payload.pontos || [];
    state.tickets = (payload.tickets || []).map(normalizeTicket);
    state.clientes = payload.clientes || [];
    state.cobrancas = payload.cobrancas || [];
    state.logs = payload.logs || [];
    state.diagnostics = payload.diagnostics || null;
    state.serverTime = payload.serverTime || new Date().toISOString();
    renderAll();
    if (showFeedback) {
      showToast('Painel atualizado.', 'success');
    }
  } catch (error) {
    showToast(error.message || 'Falha ao carregar os dados.', 'error');
  }
}

function startEventStream() {
  if (eventSource) {
    eventSource.close();
  }

  eventSource = new EventSource('/api/events');
  eventSource.addEventListener('refresh', () => {
    clearTimeout(refreshDebounce);
    refreshDebounce = setTimeout(() => loadBootstrap(false), 250);
  });

  eventSource.onerror = () => {
    clearTimeout(refreshDebounce);
    refreshDebounce = setTimeout(() => startEventStream(), 1500);
  };
}

function renderAll() {
  renderStatusChips();
  renderStats();
  renderDiagnostics();
  renderClients();
  renderCharges();
  renderTickets();
  renderPontos();
  renderLogs();
}

function renderStatusChips() {
  if (!state.diagnostics) return;
  const chips = [
    makeChip(`Mercado Pago ${state.diagnostics.mercadoPago.configured ? 'configurado' : 'pendente'}`, state.diagnostics.mercadoPago.configured ? 'success' : 'warning'),
    makeChip(`WhatsApp ${state.diagnostics.whatsapp.configured ? 'configurado' : 'pendente'}`, state.diagnostics.whatsapp.configured ? 'success' : 'warning'),
    makeChip(`Automação ${state.diagnostics.automation.enabled ? 'ativa' : 'desligada'}`, state.diagnostics.automation.enabled ? 'info' : 'warning'),
    makeChip(`Servidor ${formatDateTime(state.serverTime)}`, 'info'),
  ];
  els.statusChips.innerHTML = chips.join('');
}

function renderStats() {
  const today = state.serverTime ? state.serverTime.slice(0, 10) : todayIso();
  const activeClients = state.clientes.filter((client) => client.ativo).length;
  const dueToday = state.clientes.filter((client) => compareDateOnly(client.proximoVencimento, today) === 0).length;
  const overdue = state.clientes.filter((client) => compareDateOnly(client.proximoVencimento, today) < 0 && client.ativo).length;
  const pendingCharges = state.cobrancas.filter((charge) => isChargePending(charge.status)).length;
  const approvedThisMonth = state.cobrancas.filter((charge) => String(charge.paidAt || '').slice(0, 7) === today.slice(0, 7)).length;
  const openTickets = state.tickets.filter((ticket) => ticket.status !== 'Concluido').length;
  const pontosHoje = state.pontos.filter((ponto) => String(ponto.timestamp || '').slice(0, 10) === today).length;

  const cards = [
    { title: 'Clientes ativos', value: activeClients, copy: 'Base que pode entrar no ciclo de renovação.' },
    { title: 'Vencem hoje', value: dueToday, copy: 'Clientes com renovação exatamente na data atual.' },
    { title: 'Em atraso', value: overdue, copy: 'Clientes ativos com vencimento anterior a hoje.' },
    { title: 'Cobranças pendentes', value: pendingCharges, copy: 'Pix ainda aguardando pagamento ou confirmação.' },
    { title: 'Pagos no mês', value: approvedThisMonth, copy: 'Cobranças que já foram aprovadas neste mês.' },
    { title: 'Atendimentos abertos', value: openTickets, copy: 'Tickets ainda em andamento ou pendentes.' },
    { title: 'Pontos de hoje', value: pontosHoje, copy: 'Registros de entrada e saída do dia atual.' },
  ];

  els.statsGrid.innerHTML = cards
    .map(
      (card) => `
        <article class="stat-card">
          <h3>${escapeHtml(card.title)}</h3>
          <strong>${escapeHtml(String(card.value))}</strong>
          <p>${escapeHtml(card.copy)}</p>
        </article>
      `,
    )
    .join('');
}

function renderDiagnostics() {
  if (!state.diagnostics) return;
  const sections = [
    {
      title: 'Mercado Pago',
      tone: state.diagnostics.mercadoPago.configured ? 'success' : 'warning',
      bullets: [
        `Access token: ${state.diagnostics.mercadoPago.configured ? 'ok' : 'não configurado'}`,
        `Webhook secret: ${state.diagnostics.mercadoPago.webhookSecretConfigured ? 'ok' : 'opcional, ainda não configurado'}`,
        `PUBLIC_BASE_URL: ${state.diagnostics.mercadoPago.publicBaseUrlConfigured ? 'ok' : 'pendente'}`,
      ],
    },
    {
      title: 'WhatsApp Cloud API',
      tone: state.diagnostics.whatsapp.configured ? 'success' : 'warning',
      bullets: [
        `Access token + phone number id: ${state.diagnostics.whatsapp.phoneNumberIdConfigured && state.diagnostics.whatsapp.configured ? 'ok' : 'pendente'}`,
        `Template principal: ${state.diagnostics.whatsapp.templateConfigured ? 'ok' : 'pendente'}`,
        `Verify token do webhook: ${state.diagnostics.whatsapp.verifyTokenConfigured ? 'ok' : 'pendente'}`,
        `Template de confirmação: ${state.diagnostics.whatsapp.confirmationTemplateConfigured ? 'configurado' : 'opcional'}`,
      ],
    },
    {
      title: 'Automação',
      tone: state.diagnostics.automation.ready ? 'success' : 'info',
      bullets: [
        `Ativada: ${state.diagnostics.automation.enabled ? 'sim' : 'não'}`,
        `Intervalo: ${state.diagnostics.automation.intervalMinutes} minuto(s)`,
        `Pronta para gerar Pix + WhatsApp: ${state.diagnostics.automation.ready ? 'sim' : 'ainda não'}`,
      ],
    },
  ];

  els.diagnosticsList.innerHTML = sections
    .map(
      (section) => `
        <div class="diagnostic-item">
          <div class="card-header">
            <h3>${escapeHtml(section.title)}</h3>
            ${makeBadge(section.tone, section.tone === 'success' ? 'OK' : section.tone === 'warning' ? 'Ajustar' : 'Parcial')}
          </div>
          <ul>
            ${section.bullets.map((bullet) => `<li>${escapeHtml(bullet)}</li>`).join('')}
          </ul>
        </div>
      `,
    )
    .join('');

  if (state.diagnostics.hints?.length) {
    els.diagnosticsList.insertAdjacentHTML(
      'beforeend',
      `
        <div class="diagnostic-item">
          <div class="card-header">
            <h3>Próximos passos</h3>
            ${makeBadge('info', 'Checklist')}
          </div>
          <ul>
            ${state.diagnostics.hints.map((hint) => `<li>${escapeHtml(hint)}</li>`).join('')}
          </ul>
        </div>
      `,
    );
  }
}

function renderClients() {
  const chargesByClient = new Map();
  for (const charge of state.cobrancas) {
    if (!chargesByClient.has(charge.clienteId)) {
      chargesByClient.set(charge.clienteId, charge);
    }
  }

  const sortedClients = [...state.clientes].sort((a, b) => {
    const base = compareDateOnly(a.proximoVencimento, b.proximoVencimento);
    return state.clientSortAsc ? base : base * -1;
  });

  if (!sortedClients.length) {
    els.clientList.innerHTML = `<div class="empty-state">Nenhum cliente cadastrado ainda.</div>`;
    return;
  }

  els.clientList.innerHTML = sortedClients
    .map((client) => {
      const latestCharge = chargesByClient.get(client.id);
      const dueState = getDueState(client.proximoVencimento);
      const dueLabel = dueState === 'overdue' ? 'Em atraso' : dueState === 'today' ? 'Vence hoje' : 'Agendado';
      const dueTone = dueState === 'overdue' ? 'danger' : dueState === 'today' ? 'warning' : 'info';
      const latestChargeBadge = latestCharge
        ? makeBadge(statusTone(latestCharge.status), `Pix ${humanizeChargeStatus(latestCharge.status)}`)
        : makeBadge('info', 'Sem Pix gerado');

      return `
        <article class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">${escapeHtml(client.nome)}</h3>
              <p class="card-subtitle">${escapeHtml(client.streaming)}</p>
              <div class="meta-row">
                ${makeBadge(client.ativo ? 'success' : 'warning', client.ativo ? 'Ativo' : 'Inativo')}
                ${makeBadge(client.automacaoAtiva ? 'info' : 'warning', client.automacaoAtiva ? 'Automação ligada' : 'Automação desligada')}
                ${makeBadge(dueTone, dueLabel)}
                ${latestChargeBadge}
              </div>
            </div>
            <div>
              <strong>${formatCurrency(client.valor)}</strong>
            </div>
          </div>
          <div class="card-meta">
            <span><strong>Próximo vencimento:</strong> ${formatDateOnly(client.proximoVencimento)}</span>
            <span><strong>WhatsApp:</strong> ${escapeHtml(client.whatsapp)}</span>
            <span><strong>Email:</strong> ${escapeHtml(client.email)}</span>
            <span><strong>Recorrência:</strong> a cada ${escapeHtml(String(client.recorrenciaMeses))} mês(es)</span>
            ${client.observacao ? `<span><strong>Observação:</strong> ${escapeHtml(client.observacao)}</span>` : ''}
          </div>
          <div class="card-actions">
            <button type="button" class="small" data-action="charge-client" data-id="${escapeHtml(client.id)}">Cobrar agora</button>
            <button type="button" class="ghost small" data-action="generate-charge" data-id="${escapeHtml(client.id)}">Gerar Pix</button>
            <button type="button" class="ghost small" data-action="edit-client" data-id="${escapeHtml(client.id)}">Editar</button>
            <button type="button" class="ghost small danger" data-action="delete-client" data-id="${escapeHtml(client.id)}">Excluir</button>
            ${latestCharge?.manualWhatsappUrl ? `<a class="ticket-link" href="${latestCharge.manualWhatsappUrl}" target="_blank" rel="noreferrer">Abrir WhatsApp manual</a>` : ''}
          </div>
        </article>
      `;
    })
    .join('');
}

function renderCharges() {
  if (!state.cobrancas.length) {
    els.chargeList.innerHTML = `<div class="empty-state">Nenhuma cobrança gerada ainda.</div>`;
    return;
  }

  els.chargeList.innerHTML = state.cobrancas
    .map((charge) => {
      const statusBadge = makeBadge(statusTone(charge.status), humanizeChargeStatus(charge.status));
      const sendBadge = makeBadge(charge.envioStatus === 'enviado' ? 'success' : charge.envioStatus === 'erro_envio' ? 'danger' : 'info', humanizeSendStatus(charge.envioStatus));
      const qrImage = charge.pixQrCodeBase64
        ? `<div class="qr-preview"><img alt="QR Code Pix" src="data:image/png;base64,${charge.pixQrCodeBase64}" /></div>`
        : '';

      return `
        <article class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">${escapeHtml(charge.clienteNome)}</h3>
              <p class="card-subtitle">${escapeHtml(charge.clienteStreaming)}</p>
              <div class="meta-row">
                ${statusBadge}
                ${sendBadge}
                ${makeBadge(getDueToneFromCharge(charge), `Ref. ${formatDateOnly(charge.referencia)}`)}
              </div>
            </div>
            <div>
              <strong>${formatCurrency(charge.valor)}</strong>
            </div>
          </div>
          <div class="card-meta">
            <span><strong>Payment ID:</strong> ${escapeHtml(charge.mercadoPagoPaymentId || '—')}</span>
            <span><strong>Status do Mercado Pago:</strong> ${escapeHtml(charge.mercadoPagoStatus || charge.status || '—')}</span>
            ${charge.mercadoPagoStatusDetail ? `<span><strong>Detalhe:</strong> ${escapeHtml(charge.mercadoPagoStatusDetail)}</span>` : ''}
            <span><strong>Última atualização:</strong> ${formatDateTime(charge.updatedAt)}</span>
            ${charge.enviadoWhatsappEm ? `<span><strong>WhatsApp enviado em:</strong> ${formatDateTime(charge.enviadoWhatsappEm)}</span>` : ''}
            ${charge.paidAt ? `<span><strong>Pago em:</strong> ${formatDateTime(charge.paidAt)}</span>` : ''}
            ${charge.ultimoErro ? `<span><strong>Último erro:</strong> ${escapeHtml(charge.ultimoErro)}</span>` : ''}
          </div>
          ${charge.pixQrCode ? `
            <div class="code-block">
              <label>
                <span>Pix copia e cola</span>
                <textarea readonly>${escapeHtml(charge.pixQrCode)}</textarea>
              </label>
            </div>
          ` : ''}
          ${qrImage}
          <div class="card-actions">
            <button type="button" class="small" data-action="send-charge" data-id="${escapeHtml(charge.id)}">Enviar WhatsApp</button>
            <button type="button" class="ghost small" data-action="sync-charge" data-id="${escapeHtml(charge.id)}">Atualizar status</button>
            <button type="button" class="ghost small" data-action="copy-pix" data-id="${escapeHtml(charge.id)}">Copiar Pix</button>
            <button type="button" class="ghost small" data-action="regenerate-charge" data-id="${escapeHtml(charge.id)}" data-client-id="${escapeHtml(charge.clienteId)}">Regerar Pix</button>
            <button type="button" class="ghost small danger" data-action="delete-charge" data-id="${escapeHtml(charge.id)}">Excluir</button>
            ${charge.pixTicketUrl ? `<a class="ticket-link" href="${charge.pixTicketUrl}" target="_blank" rel="noreferrer">Abrir link do Pix</a>` : ''}
            ${charge.manualWhatsappUrl ? `<a class="ticket-link" href="${charge.manualWhatsappUrl}" target="_blank" rel="noreferrer">Abrir WhatsApp manual</a>` : ''}
          </div>
        </article>
      `;
    })
    .join('');
}

function renderTickets() {
  if (!state.tickets.length) {
    els.ticketList.innerHTML = `<div class="empty-state">Nenhum atendimento registrado.</div>`;
    return;
  }

  els.ticketList.innerHTML = state.tickets
    .map(
      (ticket) => `
        <article class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">${escapeHtml(ticket.clienteNome)}</h3>
              <p class="card-subtitle">${escapeHtml(ticket.streaming)} • ${escapeHtml(ticket.analista)}</p>
            </div>
            <div>${makeBadge(ticketStatusTone(ticket.status), humanizeTicketStatus(ticket.status))}</div>
          </div>
          <div class="card-meta">
            <span><strong>WhatsApp:</strong> ${escapeHtml(ticket.whatsapp)}</span>
            <span><strong>Prazo:</strong> ${formatDateOnly(ticket.prazo)}</span>
            <span><strong>Criado em:</strong> ${formatDateTime(ticket.createdAt)}</span>
            <span><strong>Problema:</strong> ${escapeHtml(ticket.problema)}</span>
            <span><strong>Solução:</strong> ${escapeHtml(ticket.solucao)}</span>
          </div>
          <div class="card-actions">
            <button type="button" class="small" data-action="cycle-ticket" data-id="${escapeHtml(ticket.id)}">Avançar status</button>
            <button type="button" class="ghost small danger" data-action="delete-ticket" data-id="${escapeHtml(ticket.id)}">Excluir</button>
          </div>
        </article>
      `,
    )
    .join('');
}

function renderPontos() {
  if (!state.pontos.length) {
    els.pontoList.innerHTML = `<div class="empty-state">Nenhum ponto registrado.</div>`;
    return;
  }

  els.pontoList.innerHTML = state.pontos
    .map(
      (ponto) => `
        <article class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">${escapeHtml(ponto.nome)}</h3>
              <p class="card-subtitle">${escapeHtml(ponto.cargo)}</p>
            </div>
            <div>${makeBadge(ponto.tipo === 'entrada' ? 'success' : 'warning', ponto.tipo === 'entrada' ? 'Entrada' : 'Saída')}</div>
          </div>
          <div class="card-meta">
            <span><strong>Registrado em:</strong> ${formatDateTime(ponto.timestamp)}</span>
            ${ponto.observacao ? `<span><strong>Observação:</strong> ${escapeHtml(ponto.observacao)}</span>` : ''}
          </div>
          <div class="card-actions">
            <button type="button" class="ghost small danger" data-action="delete-ponto" data-id="${escapeHtml(ponto.id)}">Excluir</button>
          </div>
        </article>
      `,
    )
    .join('');
}

function renderLogs() {
  if (!state.logs.length) {
    els.logList.innerHTML = `<div class="empty-state">Sem logs por enquanto.</div>`;
    return;
  }

  els.logList.innerHTML = state.logs
    .map((log) => {
      const details = typeof log.detalhes === 'object' ? JSON.stringify(log.detalhes, null, 2) : String(log.detalhes || '');
      return `
        <article class="log-card">
          <div class="card-header">
            <div>
              <h3 class="card-title">${escapeHtml(log.mensagem)}</h3>
              <p class="card-subtitle">${escapeHtml(log.origem)} • ${formatDateTime(log.createdAt)}</p>
            </div>
            <div>${makeBadge(log.nivel === 'error' ? 'danger' : 'info', log.nivel === 'error' ? 'Erro' : 'Info')}</div>
          </div>
          ${details && details !== '{}' ? `<pre class="copy">${escapeHtml(details)}</pre>` : ''}
        </article>
      `;
    })
    .join('');
}

async function handleClientSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    nome: form.nome.value.trim(),
    whatsapp: form.whatsapp.value.trim(),
    email: form.email.value.trim(),
    cpf: form.cpf.value.trim(),
    streaming: form.streaming.value.trim(),
    valor: Number(form.valor.value),
    proximoVencimento: form.proximoVencimento.value,
    recorrenciaMeses: Number(form.recorrenciaMeses.value || 1),
    ativo: form.ativo.checked,
    automacaoAtiva: form.automacaoAtiva.checked,
    observacao: form.observacao.value.trim(),
  };

  const id = form.id.value.trim();
  const method = id ? 'PUT' : 'POST';
  const url = id ? `/api/clientes/${encodeURIComponent(id)}` : '/api/clientes';

  await withBusy(form.querySelector('button[type="submit"]'), async () => {
    await api(url, { method, body: payload });
    showToast(id ? 'Cliente atualizado.' : 'Cliente cadastrado.', 'success');
    resetClientForm();
    seedFormDefaults();
    await loadBootstrap(false);
  });
}

async function handlePontoSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    nome: form.nome.value.trim(),
    cargo: form.cargo.value.trim(),
    tipo: form.tipo.value,
    observacao: form.observacao.value.trim(),
  };

  await withBusy(form.querySelector('button[type="submit"]'), async () => {
    await api('/api/pontos', { method: 'POST', body: payload });
    form.reset();
    showToast('Ponto salvo.', 'success');
    await loadBootstrap(false);
  });
}

async function handleTicketSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    clienteNome: form.clienteNome.value.trim(),
    whatsapp: form.whatsapp.value.trim(),
    streaming: form.streaming.value.trim(),
    analista: form.analista.value.trim(),
    problema: form.problema.value.trim(),
    solucao: form.solucao.value.trim(),
    prazo: form.prazo.value,
    status: form.status.value,
  };

  await withBusy(form.querySelector('button[type="submit"]'), async () => {
    await api('/api/tickets', { method: 'POST', body: payload });
    form.reset();
    seedFormDefaults();
    showToast('Atendimento salvo.', 'success');
    await loadBootstrap(false);
  });
}

async function handleDelegatedClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;

  const { action, id, clientId } = button.dataset;

  try {
    if (action === 'edit-client') {
      const client = state.clientes.find((item) => item.id === id);
      if (!client) return;
      fillClientForm(client);
      showToast(`Editando ${client.nome}.`);
      return;
    }

    if (action === 'delete-client') {
      const client = state.clientes.find((item) => item.id === id);
      if (!client || !window.confirm(`Excluir ${client.nome}?`)) return;
      await withBusy(button, async () => {
        await api(`/api/clientes/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Cliente excluído.', 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'generate-charge') {
      await withBusy(button, async () => {
        const result = await api(`/api/clientes/${encodeURIComponent(id)}/cobrancas`, { method: 'POST' });
        showToast(`Pix disponível para ${result.clienteNome || 'o cliente'}.`, 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'charge-client') {
      await withBusy(button, async () => {
        const result = await api(`/api/clientes/${encodeURIComponent(id)}/cobrar-agora`, { method: 'POST' });
        const whatsappMessage = result.whatsapp?.ok ? ' e enviado ao WhatsApp.' : '. Pix gerado; WhatsApp não enviado.';
        showToast(`Cobrança processada${whatsappMessage}`, result.whatsapp?.ok ? 'success' : 'error');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'send-charge') {
      await withBusy(button, async () => {
        await api(`/api/cobrancas/${encodeURIComponent(id)}/whatsapp`, { method: 'POST', body: { forceResend: true } });
        showToast('Mensagem enviada no WhatsApp.', 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'sync-charge') {
      await withBusy(button, async () => {
        const result = await api(`/api/cobrancas/${encodeURIComponent(id)}/sync-status`, { method: 'POST' });
        showToast(`Status atualizado: ${humanizeChargeStatus(result.status)}.`, 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'copy-pix') {
      const charge = state.cobrancas.find((item) => item.id === id);
      if (!charge?.pixQrCode) {
        showToast('Este Pix não possui código para copiar.', 'error');
        return;
      }
      await navigator.clipboard.writeText(charge.pixQrCode);
      showToast('Pix copiado para a área de transferência.', 'success');
      return;
    }

    if (action === 'regenerate-charge') {
      if (!window.confirm('Regerar o Pix desta referência? O pagamento anterior será substituído no painel.')) return;
      await withBusy(button, async () => {
        await api(`/api/clientes/${encodeURIComponent(clientId)}/cobrancas`, {
          method: 'POST',
          body: { forceNew: true, referencia: state.cobrancas.find((item) => item.id === id)?.referencia },
        });
        showToast('Pix regerado.', 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'delete-charge') {
      if (!window.confirm('Excluir esta cobrança do painel?')) return;
      await withBusy(button, async () => {
        await api(`/api/cobrancas/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Cobrança excluída.', 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'cycle-ticket') {
      await withBusy(button, async () => {
        await api(`/api/tickets/${encodeURIComponent(id)}/cycle-status`, { method: 'POST' });
        showToast('Status do atendimento atualizado.', 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'delete-ticket') {
      if (!window.confirm('Excluir este atendimento?')) return;
      await withBusy(button, async () => {
        await api(`/api/tickets/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Atendimento excluído.', 'success');
        await loadBootstrap(false);
      });
      return;
    }

    if (action === 'delete-ponto') {
      if (!window.confirm('Excluir este ponto?')) return;
      await withBusy(button, async () => {
        await api(`/api/pontos/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast('Ponto excluído.', 'success');
        await loadBootstrap(false);
      });
    }
  } catch (error) {
    showToast(error.message || 'Falha ao executar a ação.', 'error');
  }
}

function fillClientForm(client) {
  els.clientForm.id.value = client.id;
  els.clientForm.nome.value = client.nome;
  els.clientForm.whatsapp.value = client.whatsapp;
  els.clientForm.email.value = client.email;
  els.clientForm.cpf.value = client.cpf || '';
  els.clientForm.streaming.value = client.streaming;
  els.clientForm.valor.value = client.valor;
  els.clientForm.proximoVencimento.value = client.proximoVencimento;
  els.clientForm.recorrenciaMeses.value = client.recorrenciaMeses;
  els.clientForm.ativo.checked = Boolean(client.ativo);
  els.clientForm.automacaoAtiva.checked = Boolean(client.automacaoAtiva);
  els.clientForm.observacao.value = client.observacao || '';
  els.clientForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function resetClientForm() {
  els.clientForm.reset();
  els.clientForm.id.value = '';
  els.clientForm.ativo.checked = true;
  els.clientForm.automacaoAtiva.checked = true;
  seedFormDefaults();
}

async function api(url, options = {}) {
  const config = {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
    },
  };

  if (options.body !== undefined) {
    config.body = JSON.stringify(options.body);
  }

  const response = await fetch(url, config);
  if (response.status === 204) return null;

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || 'Falha na requisição.');
  }
  return payload;
}

async function withBusy(button, work) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Processando...';
  try {
    return await work();
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

function exportClients() {
  exportCsv('clientes.csv', state.clientes.map((client) => ({
    nome: client.nome,
    whatsapp: client.whatsapp,
    email: client.email,
    cpf: client.cpf,
    streaming: client.streaming,
    valor: client.valor,
    proximoVencimento: client.proximoVencimento,
    recorrenciaMeses: client.recorrenciaMeses,
    ativo: client.ativo,
    automacaoAtiva: client.automacaoAtiva,
    observacao: client.observacao,
  })));
}

function exportCharges() {
  exportCsv('cobrancas.csv', state.cobrancas.map((charge) => ({
    cliente: charge.clienteNome,
    streaming: charge.clienteStreaming,
    referencia: charge.referencia,
    valor: charge.valor,
    status: charge.status,
    mercadoPagoStatus: charge.mercadoPagoStatus,
    paymentId: charge.mercadoPagoPaymentId,
    envioStatus: charge.envioStatus,
    enviadoWhatsappEm: charge.enviadoWhatsappEm,
    paidAt: charge.paidAt,
    ultimoErro: charge.ultimoErro,
  })));
}

function exportTickets() {
  exportCsv('tickets.csv', state.tickets.map((ticket) => ({
    clienteNome: ticket.clienteNome,
    whatsapp: ticket.whatsapp,
    streaming: ticket.streaming,
    analista: ticket.analista,
    prazo: ticket.prazo,
    status: ticket.status,
    problema: ticket.problema,
    solucao: ticket.solucao,
    createdAt: ticket.createdAt,
  })));
}

function exportPontos() {
  exportCsv('pontos.csv', state.pontos.map((ponto) => ({
    nome: ponto.nome,
    cargo: ponto.cargo,
    tipo: ponto.tipo,
    observacao: ponto.observacao,
    timestamp: ponto.timestamp,
  })));
}

function exportCsv(filename, rows) {
  if (!rows.length) {
    showToast('Não há dados para exportar.', 'error');
    return;
  }

  const headers = Object.keys(rows[0]);
  const escapeCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const content = [headers.join(';')]
    .concat(rows.map((row) => headers.map((header) => escapeCell(row[header])).join(';')))
    .join('\n');

  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
  showToast(`Exportação ${filename} pronta.`, 'success');
}

function showToast(message, tone = 'info') {
  clearTimeout(toastTimer);
  els.toast.textContent = message;
  els.toast.className = `toast show ${tone === 'error' ? 'error' : tone === 'success' ? 'success' : ''}`.trim();
  toastTimer = setTimeout(() => {
    els.toast.className = 'toast';
  }, 3200);
}

function makeChip(label, tone) {
  return `<span class="status-chip ${tone}">${escapeHtml(label)}</span>`;
}

function makeBadge(tone, label) {
  return `<span class="badge ${tone}">${escapeHtml(label)}</span>`;
}

function formatCurrency(value) {
  return currencyFormatter.format(Number(value || 0));
}

function formatDateOnly(value) {
  if (!value) return '—';
  const [year, month, day] = String(value).split('-');
  if (!year || !month || !day) return value;
  return `${day}/${month}/${year}`;
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return value;
  return date.toLocaleString('pt-BR');
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function compareDateOnly(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function getDueState(dateOnly) {
  const today = state.serverTime ? state.serverTime.slice(0, 10) : todayIso();
  const comparison = compareDateOnly(dateOnly, today);
  if (comparison < 0) return 'overdue';
  if (comparison === 0) return 'today';
  return 'future';
}

function isChargePending(status) {
  return ['pending', 'in_process'].includes(String(status || '').toLowerCase());
}

function statusTone(status) {
  const normalized = String(status || '').toLowerCase();
  if (normalized === 'approved') return 'success';
  if (normalized === 'pending' || normalized === 'in_process') return 'warning';
  if (normalized === 'cancelled' || normalized === 'rejected' || normalized === 'expired' || normalized === 'error') return 'danger';
  return 'info';
}

function humanizeChargeStatus(status) {
  const normalized = String(status || '').toLowerCase();
  const map = {
    pending: 'Pendente',
    in_process: 'Em processo',
    approved: 'Aprovado',
    cancelled: 'Cancelado',
    rejected: 'Rejeitado',
    expired: 'Expirado',
    error: 'Erro',
  };
  return map[normalized] || status || '—';
}

function humanizeSendStatus(status) {
  const map = {
    nao_enviado: 'Não enviado',
    enviado: 'Enviado',
    erro_envio: 'Erro no envio',
  };
  return map[status] || status || '—';
}

function getDueToneFromCharge(charge) {
  const stateValue = getDueState(charge.referencia);
  if (stateValue === 'overdue') return 'danger';
  if (stateValue === 'today') return 'warning';
  return 'info';
}

function ticketStatusTone(status) {
  if (status === 'Concluido') return 'success';
  if (status === 'Em andamento') return 'warning';
  return 'info';
}

function humanizeTicketStatus(status) {
  return status === 'Concluido' ? 'Concluído' : status;
}

function normalizeTicket(ticket) {
  return {
    ...ticket,
    status: ticket.status === 'Concluído' ? 'Concluido' : ticket.status,
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
