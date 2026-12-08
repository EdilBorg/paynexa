const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../../frontend/public');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'css/styles.css'), 'utf8');

test('frontend exposes the product areas and operational states', () => {
  for (const marker of ['dashboard-view', 'operations-view', 'devices-view', 'admin-view', 'settings-view', 'sidebar-nav', 'loading-state', 'empty-state', 'error-state']) {
    assert.match(`${html}\n${app}\n${css}`, new RegExp(marker));
  }
});

test('dashboard and management views use real API contracts', () => {
  for (const endpoint of ['/api/dashboard/admin', '/api/dashboard/operations', '/api/transactions/history', '/api/devices', '/api/users']) {
    assert.match(app, new RegExp(endpoint.replaceAll('/', '\\/')));
  }
  for (const label of ['Hoje', 'Ontem', 'Total acumulado', 'Concluídas', 'Com falha']) assert.match(html, new RegExp(label));
});

test('public product copy does not expose historical merchant terminology', () => {
  assert.doesNotMatch(`${html}\n${app}\n${css}`, /comerciante|comerciantes/i);
});

test('frontend apresenta dados operacionais apenas no detalhe da operação', () => {
  for (const marker of ['operational-data-panel', 'Eliminar dados operacionais', '/operational-data', "['N', data.N]"]) assert.match(app, new RegExp(marker.replaceAll('/', '\\/')));
  const dashboardRenderer = app.match(/function renderSummary[\s\S]*?function renderRecent/)?.[0] || '';
  assert.doesNotMatch(dashboardRenderer, /operationalData|\bN\b|\bS\b|\bO1\b|\bO2\b/);
});

test('frontend keeps API-provided device values out of HTML injection sinks', () => {
  assert.doesNotMatch(app, /innerHTML/);
  assert.match(app, /sidebar.*is-open|classList\.toggle\('is-open'\)/s);
});

test('settings exposes API key management without embedding secrets', () => {
  for (const endpoint of ['/api/users/me/api-key']) assert.match(app, new RegExp(endpoint.replaceAll('/', '\\/')));
  for (const marker of ['api-key-settings', 'Gerar API key', 'Revogar credencial', 'Copiar chave', 'apiKey']) assert.match(app, new RegExp(marker));
  assert.doesNotMatch(html, /api[_-]?key|pnx_live_/i);
});

test('settings does not expose removed e-Mola configuration', () => {
  assert.doesNotMatch(`${html}\n${app}\n${css}`, /emola-number-form|emola-number|emola-save|\+258|87XXXXXXX/);
  assert.doesNotMatch(`${html}\n${app}\n${css}`, /emola-dashboard-notice|Configure o seu número e-Mola|Configurar agora/);
  assert.doesNotMatch(app, /\/api\/users\/me\/settings/);
});

test('API Key generate handler does not unconditionally re-enable button in finally', () => {
  const generateHandler = app.match(/generate\.addEventListener\('click',\s*async\s*\(\)\s*=>\s*\{[\s\S]*?\}\);/)[0];
  assert.doesNotMatch(generateHandler, /finally\s*\{[\s\S]*?generate\.disabled\s*=\s*false/);
});

test('renderApiKeyState controls both generate and revoke disabled state', () => {
  assert.match(app, /renderApiKeyState[\s\S]*?generate\.disabled\s*=/);
  assert.match(app, /renderApiKeyState[\s\S]*?revoke\.disabled\s*=/);
});

test('login handler has loginInFlight guard', () => {
  assert.match(app, /let loginInFlight\s*=\s*false/);
  assert.match(app, /if\s*\(loginInFlight\)\s*return/);
  assert.match(app, /loginInFlight\s*=\s*true/);
  assert.match(app, /loginInFlight\s*=\s*false/);
});

test('register handler has registerInFlight guard', () => {
  assert.match(app, /let registerInFlight\s*=\s*false/);
  assert.match(app, /if\s*\(registerInFlight\)\s*return/);
  assert.match(app, /registerInFlight\s*=\s*true/);
  assert.match(app, /registerInFlight\s*=\s*false/);
});

test('login handler disables button and shows loading text', () => {
  assert.match(app, /submitButton\.disabled\s*=\s*true/);
  assert.match(app, /submitButton\.textContent\s*=\s*['"]A entrar/);
  assert.match(app, /submitButton\.disabled\s*=\s*false/);
  assert.match(app, /submitButton\.textContent\s*=\s*originalText/);
});

test('register handler disables button and shows loading text', () => {
  assert.match(app, /submitButton\.disabled\s*=\s*true/);
  assert.match(app, /submitButton\.textContent\s*=\s*['"]A criar conta/);
  assert.match(app, /submitButton\.disabled\s*=\s*false/);
  assert.match(app, /submitButton\.textContent\s*=\s*originalText/);
});

test('clipboard handler validates secret before copy', () => {
  assert.match(app, /const text\s*=\s*secretValue\.textContent/);
  assert.match(app, /if\s*\(!text\)\s*\{/);
  assert.match(app, /if\s*\(!navigator\.clipboard\?\.\s*writeText\)\s*\{/);
});

test('clipboard handler uses try/catch for writeText', () => {
  assert.match(app, /try\s*\{[\s\S]*?await navigator\.clipboard\.writeText\(text\)/);
  assert.match(app, /catch\s*\(error\)\s*\{/);
  assert.match(app, /finally\s*\{/);
});

test('generate handler on error re-queries key state via renderApiKeyState', () => {
  assert.match(app, /catch\s*\(error\)\s*\{[\s\S]*?renderApiKeyState\(\(await api\('\/api\/users\/me\/api-key'\)\)\.apiKey\)/);
});

test('revoke handler on error restores revoke.disabled = false', () => {
  assert.match(app, /revoke\.addEventListener\('click'[\s\S]*?catch\s*\(error\)\s*\{[\s\S]*?revoke\.disabled\s*=\s*false/);
});

test('renderApiKeyState handles three states: configured, REVOKED, none', () => {
  assert.match(app, /if\s*\(apiKey\.configured\)\s*\{/);
  assert.match(app, /else\s+if\s*\(apiKey\.status\s*===\s*['"]REVOKED['"]\)\s*\{/);
  assert.match(app, /else\s*\{/);
});

test('generate button text changes when key is configured', () => {
  assert.match(app, /generate\.textContent\s*=\s*['"]Gerar nova chave \(requer revogação\)['"]/);
});

test('revoke button enabled when key configured, disabled otherwise', () => {
  assert.match(app, /revoke\.disabled\s*=\s*false/);
  assert.match(app, /revoke\.disabled\s*=\s*true/);
});

test('global [hidden] rule overrides display:flex/grid in CSS', () => {
  assert.match(css, /\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/);
});

test('loading-state element starts hidden in HTML', () => {
  assert.match(html, /id="loading-state"[^>]*hidden/);
});

test('setLoading only toggles hidden on loading-state, no global barrier during dashboard', () => {
  const loadDashboardFn = app.match(/async function loadDashboard[\s\S]*?^  \}/m)?.[0] || '';
  assert.doesNotMatch(loadDashboardFn, /setLoading\(true\)/);
  assert.doesNotMatch(loadDashboardFn, /setLoading\(false\)/);
});

test('loadDashboard loads summary, recent, and integrations independently', () => {
  const loadDashboardFn = app.match(/async function loadDashboard[\s\S]*?^  \}/m)?.[0] || '';
  assert.match(loadDashboardFn, /await api\(endpoint\)/);
  assert.match(loadDashboardFn, /await api\('\/api\/transactions\/history/);
  assert.match(loadDashboardFn, /await api\('\/api\/dashboard\/integrations/);
  assert.match(loadDashboardFn, /renderSummary/);
  assert.match(loadDashboardFn, /renderRecent/);
  assert.match(loadDashboardFn, /renderIntegrationDashboard/);
});

test('loadDashboard handles errors per block without blocking others', () => {
  const loadDashboardFn = app.match(/async function loadDashboard[\s\S]*?^  \}/m)?.[0] || '';
  assert.match(loadDashboardFn, /catch\s*\(error\)\s*\{[\s\S]*?summaryEl\.textContent/);
  assert.match(loadDashboardFn, /catch\s*\(error\)\s*\{[\s\S]*?recentEl\.replaceChildren/);
});

test('loadHistory, loadDevices, loadAdmin do not use global setLoading', () => {
  for (const fnName of ['loadHistory', 'loadDevices', 'loadAdmin', 'showDetails']) {
    const fn = app.match(new RegExp(`async function ${fnName}[\\s\\S]*?^  \\}`, 'm'))?.[0] || '';
    assert.doesNotMatch(fn, /setLoading\(true\)/);
    assert.doesNotMatch(fn, /setLoading\(false\)/);
  }
});

test('renderIntegrationDashboard uses replaceChildren to prevent duplicates', () => {
  const fn = app.match(/function renderIntegrationDashboard\(result\) \{[\s\S]*?panel\.replaceChildren\(\);/)[0];
  assert.ok(fn.includes('panel.replaceChildren();'));
  assert.match(fn, /id\s*=\s*['"]integration-dashboard-panel['"]/);
});

test('dashboard data sources clearly separated: traditional vs integration', () => {
  assert.match(html, /eyebrow.*REGISTO OPERACIONAL|REGISTO OPERACIONAL.*eyebrow/);
  assert.match(app, /API \u00b7 OPERA\u00c7\u00d5ES/);
  assert.match(app, /Operações integradas/);
  assert.match(html, /REGISTO OPERACIONAL/);
});

test('navigation between views does not use global loading barrier', () => {
  const selectViewFn = app.match(/function selectView[\s\S]*?^  \}/m)?.[0] || '';
  assert.doesNotMatch(selectViewFn, /setLoading/);
});

test('login, register, session, permissions unchanged', () => {
  assert.match(app, /loginInFlight/);
  assert.match(app, /registerInFlight/);
  assert.match(app, /loadSession/);
  assert.match(app, /renderAccountState/);
  assert.match(app, /showAuth/);
  assert.match(app, /showApp/);
});

test('dashboard metrics show placeholders, not zeros, when data fails', () => {
  const loadDashboardFn = app.match(/async function loadDashboard[\s\S]*?^  \}/m)?.[0] || '';
  assert.doesNotMatch(loadDashboardFn, /metric-total.*=.*0/);
  assert.doesNotMatch(loadDashboardFn, /metric-completed.*=.*0/);
  assert.doesNotMatch(loadDashboardFn, /metric-failed.*=.*0/);
});

test('no Promise.all making all blocks dependent on single request', () => {
  assert.doesNotMatch(app, /Promise\.all\(/);
});