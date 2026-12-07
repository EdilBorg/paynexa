const app = require('./app');
const { port } = require('./config/env');

const server = app.listen(port, () => {
  console.log(`Paynexa backend disponível em http://localhost:${port}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
