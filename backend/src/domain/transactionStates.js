const TRANSITIONS = Object.freeze({
  PENDING: new Set(['PROCESSING', 'CANCELLED']),
  PROCESSING: new Set(['COMPLETED', 'FAILED', 'CANCELLED']),
  COMPLETED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set()
});

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const FAILURE_CLASSES = Object.freeze({ TRANSIENT: 'TRANSIENT', DEFINITIVE: 'DEFINITIVE' });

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

function classifyFailure(error = {}) {
  if (error.failureClass === FAILURE_CLASSES.TRANSIENT) return FAILURE_CLASSES.TRANSIENT;
  if (error.failureClass === FAILURE_CLASSES.DEFINITIVE) return FAILURE_CLASSES.DEFINITIVE;
  throw new Error('A falha deve ser classificada como transitória ou definitiva.');
}

function canRetry(attemptNumber, maxAttempts, failureClass) {
  return classifyFailure({ failureClass }) === FAILURE_CLASSES.TRANSIENT
    && Number.isInteger(attemptNumber)
    && Number.isInteger(maxAttempts)
    && attemptNumber >= 1
    && maxAttempts >= 1
    && attemptNumber < maxAttempts;
}

module.exports = { TRANSITIONS, TERMINAL_STATES, FAILURE_CLASSES, canTransition, assertTransition, classifyFailure, canRetry };
