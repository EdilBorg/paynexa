const TRANSITIONS = Object.freeze({
  PENDING: new Set(['PROCESSING', 'CANCELLED']),
  PROCESSING: new Set(['COMPLETED', 'FAILED', 'CANCELLED']),
  COMPLETED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set()
});

function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.has(to));
}

function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    const error = new Error(`Transição de estado ${from} para ${to} não permitida.`);
    error.statusCode = 400;
    throw error;
  }
}

module.exports = { TRANSITIONS, canTransition, assertTransition };
