const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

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

test('settings exposes the e-Mola configuration flow without financial credentials', () => {
  for (const marker of ['emola-number-form', 'emola-number', 'emola-save', '+258', '87XXXXXXX']) assert.match(`${html}\n${app}`, new RegExp(marker.replace('+', '\\+')));
  assert.match(app, /\/api\/users\/me\/settings/);
  assert.doesNotMatch(`${html}\n${app}`, /\bPIN\b|\bOTP\b|código de aprovação|approval_code/i);
});

test('normal accounts hide devices and the dashboard warning follows e-Mola settings', () => {
  assert.match(app, /role.*ADMIN.*devices|devices.*role.*ADMIN/s);
  for (const marker of ['emola-dashboard-notice', 'Configure o seu número e-Mola', 'Configurar agora', 'DELETE']) assert.match(app, new RegExp(marker));
});

test('settings exposes API key management without embedding secrets', () => {
  for (const endpoint of ['/api/users/me/api-key']) assert.match(app, new RegExp(endpoint.replaceAll('/', '\\/')));
  for (const marker of ['api-key-settings', 'Gerar API key', 'Revogar credencial', 'Copiar chave', 'apiKey']) assert.match(app, new RegExp(marker));
  assert.doesNotMatch(html, /api[_-]?key|pnx_live_/i);
});
