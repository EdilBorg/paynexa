const { toOperationResponse } = require('../domain/operationContracts');
const { TRANSITIONS } = require('../domain/transactionStates');
const { decryptOperationalData } = require('../security/operationalDataCrypto');

const STATUSES = new Set(Object.keys(TRANSITIONS));
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function queryError(message) { return Object.assign(new Error(message), { statusCode: 400 }); }

function dateBoundary(value, endOfDay = false) {
  if (value === undefined || value === '') return null;
  const date = new Date(`${value}${value.length === 10 ? (endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : ''}`);
  if (Number.isNaN(date.getTime())) throw queryError('Data de consulta inválida.');
  return date.toISOString();
}

function validateOperationQuery(input = {}) {
  const status = input.status ? String(input.status).toUpperCase() : undefined;
  if (status && !STATUSES.has(status)) throw queryError('Estado de consulta inválido.');
  const limit = input.limit === undefined ? DEFAULT_LIMIT : Number(input.limit);
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw queryError('O limite deve estar entre 1 e 100.');
  if (!Number.isInteger(offset) || offset < 0) throw queryError('O offset deve ser um inteiro não negativo.');
  const q = input.q === undefined ? undefined : String(input.q).trim();
  if (q && q.length > 120) throw queryError('A pesquisa excede o limite permitido.');
  const sort = input.sort || 'created_at';
  const order = String(input.order || 'desc').toLowerCase();
  if (!['created_at', 'updated_at'].includes(sort)) throw queryError('Ordenação inválida.');
  if (!['asc', 'desc'].includes(order)) throw queryError('Direção de ordenação inválida.');
  const from = dateBoundary(input.from);
  const to = dateBoundary(input.to, true);
  if (from && to && from > to) throw queryError('O período de consulta é inválido.');
  return { status, q: q || undefined, from, to, limit, offset, sort, order };
}

function rawValue(record, field) { return record[field] ?? record[field.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())]; }
function safeResult(value, depth = 0) {
  if (depth > 5 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => safeResult(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, item]) => [key, safeResult(item, depth + 1)]));
}
function safeOperation(record) { const response = toOperationResponse(record); return { ...response, result: safeResult(response.result) }; }
function safeHistoryEvent(event) {
  const output = { event_type: event.event_type ?? event.eventType };
  for (const [key, value] of [['from_status', event.from_status ?? event.fromStatus], ['to_status', event.to_status ?? event.toStatus], ['reason_code', event.reason_code ?? event.reasonCode], ['created_at', event.created_at ?? event.createdAt]]) if (value !== undefined) output[key] = value;
  return output;
}
function safeAttempt(attempt) {
  const output = { attempt_number: attempt.attempt_number ?? attempt.attemptNumber, outcome: attempt.outcome };
  for (const [key, value] of [['failure_class', attempt.failure_class ?? attempt.failureClass], ['reason_code', attempt.reason_code ?? attempt.reasonCode], ['started_at', attempt.started_at ?? attempt.startedAt], ['completed_at', attempt.completed_at ?? attempt.completedAt]]) if (value !== undefined) output[key] = value;
  return output;
}
function matches(record, filters) {
  const created = new Date(rawValue(record, 'created_at')).getTime();
  const query = filters.q?.toLowerCase();
  if (filters.status && rawValue(record, 'status') !== filters.status) return false;
  if (query && !String(rawValue(record, 'reference') || '').toLowerCase().includes(query) && !String(rawValue(record, 'id') || '').toLowerCase().includes(query)) return false;
  if (filters.from && created < Date.parse(filters.from)) return false;
  if (filters.to && created > Date.parse(filters.to)) return false;
  return true;
}
function sortRecords(records, filters) {
  return records.sort((left, right) => {
    const a = new Date(rawValue(left, filters.sort)).getTime(); const b = new Date(rawValue(right, filters.sort)).getTime();
    return (filters.order === 'asc' ? a - b : b - a) || String(rawValue(left, 'id')).localeCompare(String(rawValue(right, 'id')));
  });
}
function calculateSummary(records, filters = {}) {
  const counts = { total: records.length, pending: 0, processing: 0, completed: 0, failed: 0, cancelled: 0 };
  let volume = 0; const periods = new Map();
  for (const record of records) {
    const status = String(rawValue(record, 'status') || '').toLowerCase();
    if (Object.hasOwn(counts, status)) counts[status] += 1;
    const amount = Number(rawValue(record, 'amount')) || 0; volume += amount;
    const period = rawValue(record, 'created_at') ? new Date(rawValue(record, 'created_at')).toISOString().slice(0, 10) : 'unknown';
    const item = periods.get(period) || { period, total: 0, volume: 0 }; item.total += 1; item.volume += amount; periods.set(period, item);
  }
  return { ...counts, volume: Number(volume.toFixed(2)), successRate: counts.total ? Number(((counts.completed / counts.total) * 100).toFixed(2)) : 0, byPeriod: [...periods.values()].sort((a, b) => a.period.localeCompare(b.period)).map((item) => ({ ...item, volume: Number(item.volume.toFixed(2)) })), period: { from: filters.from || null, to: filters.to || null } };
}

function createOperationQueries({ transactionRepository, historyRepository }) {
  async function getOwned(user, operationId) {
    return transactionRepository.findForUser(operationId, user);
  }

  return {
    async listOperations(user, filters = {}) { return (await this.searchOperations(user, filters)).rows; },
    async searchOperations(user, input = {}) {
      const filters = validateOperationQuery(input);
      let result;
      if (typeof transactionRepository.searchForUser === 'function') result = await transactionRepository.searchForUser(user, filters);
      else {
        const records = await transactionRepository.listForUser(user, {});
        const filtered = sortRecords(records.filter((record) => matches(record, filters)), filters);
        result = { rows: filtered.slice(filters.offset, filters.offset + filters.limit), total: filtered.length };
      }
      const rows = result.rows || [];
      const total = Number(result.total ?? rows.length);
      return { rows: rows.map(safeOperation), total, pagination: { limit: filters.limit, offset: filters.offset, hasNext: filters.offset + rows.length < total } };
    },
    async dashboard(user, input = {}) {
      const filters = validateOperationQuery({ ...input, limit: MAX_LIMIT, offset: 0 });
      if (typeof transactionRepository.summaryForUser === 'function') return transactionRepository.summaryForUser(user, filters);
      const records = await transactionRepository.listForUser(user, {});
      return calculateSummary(sortRecords(records.filter((record) => matches(record, filters)), filters), filters);
    },
    async getOperation(user, operationId) { return getOwned(user, operationId); },
    async getOperationDetails(user, operationId) {
      const operation = await getOwned(user, operationId);
      if (!operation) throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
      let operationalData = null;
      let operationalDataDeletedAt = null;
      if (user.role !== 'ADMIN' && typeof transactionRepository.findOperationalDataForOwner === 'function') {
        const stored = await transactionRepository.findOperationalDataForOwner(operationId, user);
        operationalDataDeletedAt = stored?.operational_data_deleted_at ?? null;
        if (stored?.operational_data_encrypted) operationalData = decryptOperationalData(stored.operational_data_encrypted);
      }
      return { transaction: { ...safeOperation(operation), operationalData, operationalDataDeletedAt }, history: (await historyRepository.listForOperation(operationId)).map(safeHistoryEvent), attempts: (await historyRepository.listAttempts(operationId)).map(safeAttempt) };
    },
    async getOperationalData(user, operationId) {
      const operation = await getOwned(user, operationId);
      if (!operation || user.role === 'ADMIN') throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
      const stored = typeof transactionRepository.findOperationalDataForOwner === 'function' ? await transactionRepository.findOperationalDataForOwner(operationId, user) : null;
      return { operationId, operationalData: stored?.operational_data_encrypted ? decryptOperationalData(stored.operational_data_encrypted) : null, deletedAt: stored?.operational_data_deleted_at ?? null };
    },
    async deleteOperationalData(user, operationId) {
      const operation = await getOwned(user, operationId);
      if (!operation || user.role === 'ADMIN') throw Object.assign(new Error('Operação não encontrada.'), { statusCode: 404 });
      const deleted = typeof transactionRepository.deleteOperationalDataForOwner === 'function'
        ? await transactionRepository.deleteOperationalDataForOwner(operationId, user)
        : null;
      return { operationId, deleted: Boolean(deleted), operationalData: null, deletedAt: deleted?.operational_data_deleted_at ?? null };
    },
    async listHistory(user, operationId) {
      if (!await getOwned(user, operationId)) return [];
      return (await historyRepository.listForOperation(operationId)).map(safeHistoryEvent);
    },
    async listAttempts(user, operationId) {
      if (!await getOwned(user, operationId)) return [];
      return (await historyRepository.listAttempts(operationId)).map(safeAttempt);
    },
    async summarize(user, filters = {}) {
      if (typeof transactionRepository.summarizeForUser === 'function' && Object.keys(filters).length === 0) return transactionRepository.summarizeForUser(user, filters);
      return this.dashboard(user, filters);
    }
  };
}

module.exports = { createOperationQueries, validateOperationQuery, calculateSummary };
