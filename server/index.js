import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWhiteboardServer } from './createServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const HISTORY_FILE = process.env.HISTORY_FILE !== undefined
  ? (process.env.HISTORY_FILE || null)
  : path.resolve(__dirname, '../data/history.json');

const { server, store, close } = createWhiteboardServer({
  historyFile: HISTORY_FILE
});

server.listen(PORT, HOST, () => {
  console.log(`Pizarra colaborativa escuchando en http://localhost:${PORT}`);
  console.log(`Board ID: ${store.getBoardId()} | Operaciones en historial: ${store.getLatestSeq()}`);
});

async function shutdown(signal) {
  console.log(`\nRecibido ${signal}, guardando historial y cerrando servidor...`);
  await close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
