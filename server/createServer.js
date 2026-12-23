import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { HistoryStore } from './historyStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

/**
 * Creates the HTTP + WebSocket collaborative whiteboard server.
 * @param {{ historyFile?: string | null, publicDir?: string }} options
 */
export function createWhiteboardServer({
  historyFile = null,
  publicDir = DEFAULT_PUBLIC_DIR
} = {}) {
  const store = new HistoryStore({ filePath: historyFile });
  /** @type {Map<WebSocket, { clientId: string | null, name: string, color: string, cursor: object | null, isAlive: boolean }>} */
  const sessions = new Map();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (reqUrl.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          boardId: store.getBoardId(),
          latestSeq: store.getLatestSeq(),
          connectedClients: getUniquePeers().length
        })
      );
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const relativePath = reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname.replace(/^\/+/, '');
    const safePath = path.resolve(publicDir, relativePath);

    if (!safePath.startsWith(publicDir + path.sep) && safePath !== path.join(publicDir, 'index.html')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(safePath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(safePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      fs.createReadStream(safePath).pipe(res);
    });
  });

  const wss = new WebSocketServer({ server });

  function sendJson(ws, payload) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcast(payload, excludeWs = null) {
    const encoded = JSON.stringify(payload);
    for (const [clientWs, session] of sessions.entries()) {
      if (clientWs !== excludeWs && session.clientId && clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(encoded);
      }
    }
  }

  function getUniquePeers(excludeClientId = null) {
    const byId = new Map();
    for (const session of sessions.values()) {
      if (!session.clientId || session.clientId === excludeClientId) continue;
      byId.set(session.clientId, {
        clientId: session.clientId,
        name: session.name,
        color: session.color,
        cursor: session.cursor
      });
    }
    return Array.from(byId.values());
  }

  wss.on('connection', (ws) => {
    const session = {
      clientId: null,
      name: 'Invitado',
      color: '#2563eb',
      cursor: null,
      isAlive: true
    };
    sessions.set(ws, session);

    ws.on('pong', () => {
      session.isAlive = true;
    });

    ws.on('message', (rawData) => {
      let msg;
      try {
        msg = JSON.parse(rawData.toString());
      } catch {
        sendJson(ws, { type: 'error', message: 'JSON inválido' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') {
        return;
      }

      switch (msg.type) {
        case 'hello': {
          const clientId = typeof msg.clientId === 'string' && msg.clientId.trim()
            ? msg.clientId.trim().slice(0, 64)
            : null;
          if (!clientId) {
            sendJson(ws, { type: 'error', message: 'hello requiere clientId' });
            return;
          }

          session.clientId = clientId;
          if (typeof msg.name === 'string' && msg.name.trim()) {
            session.name = msg.name.trim().slice(0, 32);
          }
          if (typeof msg.color === 'string' && msg.color.trim()) {
            session.color = msg.color.trim().slice(0, 24);
          }

          sendJson(ws, {
            type: 'welcome',
            clientId: session.clientId,
            boardId: store.getBoardId(),
            latestSeq: store.getLatestSeq(),
            peers: getUniquePeers(session.clientId)
          });

          broadcast(
            {
              type: 'peer_joined',
              peer: {
                clientId: session.clientId,
                name: session.name,
                color: session.color
              }
            },
            ws
          );
          break;
        }

        case 'sync_request': {
          if (!session.clientId) {
            sendJson(ws, { type: 'error', message: 'Debe enviar hello antes de sync_request' });
            return;
          }
          const sinceSeq = Number.isInteger(msg.sinceSeq) && msg.sinceSeq >= 0 ? msg.sinceSeq : 0;
          const missingOps = store.getOpsSince(sinceSeq);
          sendJson(ws, {
            type: 'sync_response',
            sinceSeq,
            latestSeq: store.getLatestSeq(),
            ops: missingOps
          });
          break;
        }

        case 'op': {
          if (!session.clientId) {
            sendJson(ws, { type: 'error', message: 'Debe enviar hello antes de emitir operaciones' });
            return;
          }
          if (!msg.op || typeof msg.op !== 'object') {
            sendJson(ws, { type: 'error', message: 'Mensaje op requiere objeto op' });
            return;
          }
          if (msg.op.clientId && msg.op.clientId !== session.clientId) {
            sendJson(ws, { type: 'error', message: 'El clientId de la operación no coincide con la sesión' });
            return;
          }

          try {
            const { op: savedOp, duplicate } = store.appendOp({
              ...msg.op,
              clientId: session.clientId
            });

            if (duplicate) {
              // Confirm assigned seq to the re-sending client without duplicating broadcasts
              sendJson(ws, { type: 'op', op: savedOp });
            } else {
              // Broadcast committed operation (with global seq) to everyone including sender
              broadcast({ type: 'op', op: savedOp });
            }
          } catch (err) {
            sendJson(ws, {
              type: 'error',
              code: 'INVALID_OP',
              clientSeq: msg.op.clientSeq,
              message: err.message
            });
          }
          break;
        }

        case 'cursor': {
          if (!session.clientId) return;
          const visible = Boolean(msg.visible);
          const x = Number.isFinite(msg.x) ? Math.round(msg.x * 100) / 100 : 0;
          const y = Number.isFinite(msg.y) ? Math.round(msg.y * 100) / 100 : 0;

          session.cursor = visible ? { x, y, visible: true } : null;

          broadcast(
            {
              type: 'cursor',
              clientId: session.clientId,
              name: session.name,
              color: session.color,
              x,
              y,
              visible
            },
            ws
          );
          break;
        }

        case 'preview': {
          if (!session.clientId) return;
          broadcast(
            {
              type: 'preview',
              clientId: session.clientId,
              element: msg.element || null
            },
            ws
          );
          break;
        }

        case 'profile': {
          if (!session.clientId) return;
          if (typeof msg.name === 'string' && msg.name.trim()) {
            session.name = msg.name.trim().slice(0, 32);
          }
          if (typeof msg.color === 'string' && msg.color.trim()) {
            session.color = msg.color.trim().slice(0, 24);
          }

          broadcast(
            {
              type: 'peer_updated',
              peer: {
                clientId: session.clientId,
                name: session.name,
                color: session.color
              }
            },
            ws
          );
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      const closedClientId = session.clientId;
      sessions.delete(ws);

      if (closedClientId) {
        let stillConnected = false;
        for (const other of sessions.values()) {
          if (other.clientId === closedClientId) {
            stillConnected = true;
            break;
          }
        }
        if (!stillConnected) {
          broadcast({ type: 'peer_left', clientId: closedClientId });
        }
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const [ws, session] of sessions.entries()) {
      if (!session.isAlive) {
        ws.terminate();
        continue;
      }
      session.isAlive = false;
      ws.ping();
    }
  }, 30000);
  if (heartbeatInterval.unref) {
    heartbeatInterval.unref();
  }

  async function close() {
    clearInterval(heartbeatInterval);
    store.flushToDisk();
    for (const ws of sessions.keys()) {
      ws.terminate();
    }
    await new Promise((resolve) => wss.close(resolve));
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  return { server, wss, store, close };
}
