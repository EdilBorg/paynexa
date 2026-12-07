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

test('frontend never references temporary operational fields', () => {
  assert.doesNotMatch(`${html}\n${app}`, /['"](?:N|S|O1|O2)['"]/);
});

test('frontend keeps API-provided device values out of HTML injection sinks', () => {
  assert.doesNotMatch(app, /innerHTML/);
  assert.match(app, /sidebar.*is-open|classList\.toggle\('is-open'\)/s);
});
