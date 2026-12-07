function errorHandler(error, _request, response, _next) {
  if (error.code === '23505') return response.status(409).json({ error: 'Já existe um registo com esses dados.' });
  if (error.code === '23503') return response.status(400).json({ error: 'Referência relacionada inválida.' });
  if (error.statusCode) return response.status(error.statusCode).json({ error: error.message });
  console.error('Erro interno:', error.message);
  return response.status(500).json({ error: 'Erro interno do servidor.' });
}

module.exports = errorHandler;
