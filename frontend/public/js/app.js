(() => {
  const authView = document.querySelector('#auth-view');
  const accountView = document.querySelector('#account-view');
  const dashboardView = document.querySelector('#dashboard-view');
  const loginForm = document.querySelector('#login-form');
  const registerForm = document.querySelector('#register-form');
  const notice = document.querySelector('#notice');
  const csrfMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  let csrfToken = null;
  let historyOffset = 0;
  let historyTotal = 0;
  const pageSize = 10;

  function showNotice(message, type = 'info', target = notice) { target.hidden = !message; target.className = `notice notice-${type}`; target.textContent = message || ''; }
  async function api(path, options = {}) {
    const method = options.method || 'GET';
    const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) };
    if (csrfMethods.has(method) && !options.public && !headers['x-csrf-token']) {
      if (!csrfToken) { const csrfResponse = await fetch('/api/auth/csrf', { credentials: 'same-origin' }); if (!csrfResponse.ok) throw new Error('Não foi possível preparar a proteção da sessão.'); csrfToken = (await csrfResponse.json()).csrfToken; }
      headers['x-csrf-token'] = csrfToken;
    }
    const response = await fetch(path, { ...options, method, headers, credentials: 'same-origin' });
    const body = response.status === 204 ? null : await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Não foi possível concluir a operação.');
    return body;
  }
  function renderAccount(user) {
    document.querySelector('#account-name').textContent = user.name; document.querySelector('#account-email').textContent = user.email; document.querySelector('#account-role').textContent = user.role === 'ADMIN' ? 'Administrador' : 'Comerciante';
    const status = { PENDING: ['Conta pendente', 'A sua conta aguarda ativação administrativa.'], ACTIVE: ['Conta ativa', 'Pode utilizar as operações disponíveis para o seu perfil.'], SUSPENDED: ['Conta suspensa', 'O acesso operacional está temporariamente bloqueado.'] }[user.status] || ['Estado desconhecido', 'Consulte o suporte.'];
    const statusElement = document.querySelector('#account-status'); statusElement.className = `account-status status-${user.status.toLowerCase()}`; statusElement.replaceChildren(Object.assign(document.createElement('strong'), { textContent: status[0] }), Object.assign(document.createElement('span'), { textContent: status[1] }));
    authView.hidden = true; accountView.hidden = false; dashboardView.hidden = !(user.status === 'ACTIVE');
    if (user.status === 'ACTIVE') loadDashboard(user);
  }
  function showAuth() { csrfToken = null; authView.hidden = false; accountView.hidden = true; dashboardView.hidden = true; }
  function formatMoney(value, currency = 'MZN') { return `${Number(value || 0).toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`; }
  function formatDate(value) { return value ? new Date(value).toLocaleString('pt-PT', { dateStyle: 'short', timeStyle: 'short' }) : '—'; }
  function renderSummary(summary) {
    const cards = [['Total', summary.total], ['Pendentes', summary.pending], ['Em processamento', summary.processing], ['Concluídas', summary.completed], ['Com falha', summary.failed], ['Volume total', formatMoney(summary.volume)], ['Taxa de sucesso', `${summary.successRate || 0}%`]];
    document.querySelector('#indicator-grid').replaceChildren(...cards.map(([label, value]) => { const article = document.createElement('article'); article.className = 'indicator-card'; article.append(Object.assign(document.createElement('span'), { className: 'muted-label', textContent: label }), Object.assign(document.createElement('strong'), { textContent: value })); return article; }));
    document.querySelector('#dashboard-period').textContent = summary.period?.from ? `${summary.period.from.slice(0, 10)} — ${summary.period.to.slice(0, 10)}` : 'Todos os períodos';
    const chart = document.querySelector('#trend-chart'); chart.replaceChildren(); const points = summary.byPeriod || []; const max = Math.max(...points.map((point) => point.volume), 1);
    if (!points.length) chart.append(Object.assign(document.createElement('p'), { className: 'empty-state', textContent: 'Ainda não existem dados para apresentar.' }));
    points.forEach((point) => { const item = document.createElement('div'); item.className = 'trend-point'; const bar = document.createElement('span'); bar.style.height = `${Math.max((point.volume / max) * 100, 4)}%`; bar.title = formatMoney(point.volume); item.append(bar, Object.assign(document.createElement('small'), { textContent: point.period.slice(5) })); chart.append(item); });
  }
  function renderRecent(transactions) {
    const list = document.querySelector('#recent-operations'); list.replaceChildren(); if (!transactions.length) { list.append(Object.assign(document.createElement('p'), { className: 'empty-state', textContent: 'Sem atividade recente.' })); return; }
    transactions.slice(0, 5).forEach((item) => { const row = document.createElement('button'); row.type = 'button'; row.className = 'recent-row'; row.dataset.operationId = item.id; row.append(Object.assign(document.createElement('span'), { textContent: item.reference }), Object.assign(document.createElement('small'), { textContent: `${item.status} · ${formatMoney(item.amount, item.currency)}` })); list.append(row); });
  }
  function renderHistory(result) {
    historyTotal = result.total; const table = document.querySelector('#history-table'); table.replaceChildren(); if (!result.transactions.length) { const row = document.createElement('tr'); const cell = Object.assign(document.createElement('td'), { colSpan: 6, className: 'empty-state', textContent: 'Nenhuma operação encontrada.' }); row.append(cell); table.append(row); } else result.transactions.forEach((item) => { const row = document.createElement('tr'); [item.id, item.reference, formatMoney(item.amount, item.currency), item.status, formatDate(item.createdAt)].forEach((value) => row.append(Object.assign(document.createElement('td'), { textContent: value }))); const button = Object.assign(document.createElement('button'), { className: 'text-button', textContent: 'Ver detalhe', type: 'button' }); button.dataset.operationId = item.id; const actionCell = document.createElement('td'); actionCell.append(button); row.append(actionCell); table.append(row); });
    const page = Math.floor(historyOffset / pageSize) + 1; document.querySelector('#history-page').textContent = `${page} / ${Math.max(Math.ceil(historyTotal / pageSize), 1)}`; document.querySelector('#history-prev').disabled = historyOffset === 0; document.querySelector('#history-next').disabled = historyOffset + pageSize >= historyTotal;
  }
  async function loadHistory() { const params = new URLSearchParams(new FormData(document.querySelector('#history-filters'))); params.set('limit', pageSize); params.set('offset', historyOffset); const result = await api(`/api/transactions/history?${params}`); renderHistory(result); }
  async function showDetails(id) { const details = await api(`/api/transactions/${encodeURIComponent(id)}`); const content = document.querySelector('#details-content'); content.replaceChildren(); const fields = [['Identificador', details.transaction.id], ['Referência', details.transaction.reference], ['Valor', formatMoney(details.transaction.amount, details.transaction.currency)], ['Estado', details.transaction.status], ['Atualizada', formatDate(details.transaction.updatedAt)]]; const dl = document.createElement('dl'); dl.className = 'detail-list'; fields.forEach(([label, value]) => dl.append(Object.assign(document.createElement('dt'), { textContent: label }), Object.assign(document.createElement('dd'), { textContent: value }))); content.append(dl, Object.assign(document.createElement('h4'), { textContent: 'Eventos' })); const events = details.history.length ? details.history.map((event) => `${event.event_type} · ${formatDate(event.created_at)}`).join('\n') : 'Sem eventos registados.'; content.append(Object.assign(document.createElement('p'), { className: 'detail-events', textContent: events })); content.append(Object.assign(document.createElement('h4'), { textContent: 'Tentativas' })); const attempts = details.attempts.length ? details.attempts.map((attempt) => [ `Tentativa ${attempt.attempt_number}`, attempt.outcome, attempt.failure_class, attempt.reason_code, attempt.started_at ? `Início: ${formatDate(attempt.started_at)}` : '', attempt.completed_at ? `Conclusão: ${formatDate(attempt.completed_at)}` : '' ].filter(Boolean).join(' · ')).join('\n') : 'Sem tentativas registadas.'; content.append(Object.assign(document.createElement('p'), { className: 'detail-events', textContent: attempts })); document.querySelector('#operation-details').hidden = false; }
  async function loadDashboard(user) { document.querySelector('#dashboard-scope').textContent = user.role === 'ADMIN' ? 'ADMINISTRAÇÃO' : 'OPERAÇÕES'; document.querySelector('#dashboard-title').textContent = user.role === 'ADMIN' ? 'Visão geral da plataforma' : 'Visão operacional'; try { const endpoint = user.role === 'ADMIN' ? '/api/dashboard/admin' : '/api/dashboard/operations'; const dashboard = await api(endpoint); renderSummary(dashboard.summary); const recent = await api('/api/transactions/history?limit=5'); renderRecent(recent.transactions); await loadHistory(); } catch (error) { showNotice(error.message, 'error', document.querySelector('#dashboard-notice')); } }
  document.querySelectorAll('[data-mode]').forEach((tab) => tab.addEventListener('click', () => { const register = tab.dataset.mode === 'register'; document.querySelectorAll('[data-mode]').forEach((item) => { item.classList.toggle('is-active', item === tab); item.setAttribute('aria-selected', String(item === tab)); }); loginForm.hidden = register; registerForm.hidden = !register; document.querySelector('#auth-title').textContent = register ? 'Criar conta de comerciante' : 'Entrar na conta'; showNotice(''); }));
  loginForm.addEventListener('submit', async (event) => { event.preventDefault(); try { const { user } = await api('/api/auth/login', { method: 'POST', public: true, body: JSON.stringify(Object.fromEntries(new FormData(loginForm))) }); showNotice('Sessão iniciada.', 'success'); renderAccount(user); } catch (error) { showNotice(error.message, 'error'); } });
  registerForm.addEventListener('submit', async (event) => { event.preventDefault(); try { const { user } = await api('/api/auth/register', { method: 'POST', public: true, body: JSON.stringify(Object.fromEntries(new FormData(registerForm))) }); showNotice(`Conta criada para ${user.email}. Inicie sessão para consultar o estado.`, 'success'); document.querySelector('[data-mode="login"]').click(); document.querySelector('#login-email').value = user.email; } catch (error) { showNotice(error.message, 'error'); } });
  async function logout() { try { await api('/api/auth/logout', { method: 'POST' }); showAuth(); showNotice('Sessão terminada.', 'success'); } catch (error) { showNotice(error.message, 'error'); } }
  document.querySelector('#logout-button').addEventListener('click', logout); document.querySelector('#dashboard-logout-button').addEventListener('click', logout); document.querySelector('#history-filters').addEventListener('submit', async (event) => { event.preventDefault(); historyOffset = 0; try { await loadHistory(); } catch (error) { showNotice(error.message, 'error', document.querySelector('#dashboard-notice')); } }); document.querySelector('#history-prev').addEventListener('click', () => { historyOffset = Math.max(0, historyOffset - pageSize); loadHistory(); }); document.querySelector('#history-next').addEventListener('click', () => { historyOffset += pageSize; loadHistory(); }); document.querySelector('#close-details').addEventListener('click', () => { document.querySelector('#operation-details').hidden = true; }); document.addEventListener('click', (event) => { const button = event.target.closest('[data-operation-id]'); if (button) showDetails(button.dataset.operationId).catch((error) => showNotice(error.message, 'error', document.querySelector('#dashboard-notice'))); });
  async function loadSession() { try { const { user } = await api('/api/auth/me'); renderAccount(user); } catch { showAuth(); } }
  loadSession();
})();
