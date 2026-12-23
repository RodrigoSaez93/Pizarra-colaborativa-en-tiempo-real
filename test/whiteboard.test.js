import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createWhiteboardServer } from '../server/createServer.js';
import { BoardState } from '../public/js/state.js';

function createTestClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const queue = [];
  const waiters = [];

  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString());
    const idx = waiters.findIndex((w) => w.predicate(parsed));
    if (idx !== -1) {
      const [waiter] = waiters.splice(idx, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(parsed);
    } else {
      queue.push(parsed);
    }
  });

  function waitFor(predicate, timeoutMs = 3000) {
    const bufferedIdx = queue.findIndex(predicate);
    if (bufferedIdx !== -1) {
      return Promise.resolve(queue.splice(bufferedIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.resolve === resolve);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(`Timeout esperando mensaje WS. Cola actual: ${JSON.stringify(queue)}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, timer });
    });
  }

  function send(payload) {
    ws.send(JSON.stringify(payload));
  }

  async function open() {
    if (ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
  }

  async function close() {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      ws.once('close', resolve);
      ws.close();
    });
  }

  return { ws, send, waitFor, open, close, queue };
}

async function startTestServer(options = {}) {
  const instance = createWhiteboardServer(options);
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const { port } = instance.server.address();
  return { ...instance, port };
}

test('HTTP sirve el frontend, módulos JS y /api/health', async () => {
  const srv = await startTestServer();
  try {
    const paths = [
      '/',
      '/styles.css',
      '/js/app.js',
      '/js/state.js',
      '/js/socket.js',
      '/js/canvas.js',
      '/js/utils.js'
    ];
    for (const p of paths) {
      const res = await fetch(`http://127.0.0.1:${srv.port}${p}`);
      assert.equal(res.status, 200, `Falló carga de ${p}`);
    }

    const healthRes = await fetch(`http://127.0.0.1:${srv.port}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.latestSeq, 0);
  } finally {
    await srv.close();
  }
});

test('Retransmite operaciones (mano alzada, rectángulo, flecha, texto) con clientId y secuencia', async () => {
  const srv = await startTestServer();
  try {
    const alice = createTestClient(srv.port);
    const bob = createTestClient(srv.port);
    await Promise.all([alice.open(), bob.open()]);

    const stateA = new BoardState('c_alice');
    const stateB = new BoardState('c_bob');

    alice.send({ type: 'hello', clientId: 'c_alice', name: 'Alice', color: '#dc2626' });
    await alice.waitFor((m) => m.type === 'welcome');

    bob.send({ type: 'hello', clientId: 'c_bob', name: 'Bob', color: '#2563eb' });
    await bob.waitFor((m) => m.type === 'welcome');

    // 1. Mano alzada (Alice)
    const op1 = stateA.createDrawOp({
      type: 'freehand',
      color: '#1e293b',
      strokeWidth: 4,
      points: [[10, 10], [20, 25], [35, 40]]
    });
    assert.equal(op1.clientId, 'c_alice');
    assert.equal(op1.clientSeq, 1);
    alice.send({ type: 'op', op: op1 });

    // 2. Rectángulo (Bob)
    const op2 = stateB.createDrawOp({
      type: 'rect',
      color: '#ef4444',
      strokeWidth: 2,
      x: 50,
      y: 60,
      w: 120,
      h: 80
    });
    assert.equal(op2.clientId, 'c_bob');
    assert.equal(op2.clientSeq, 1);
    bob.send({ type: 'op', op: op2 });

    // 3. Flecha (Alice)
    const op3 = stateA.createDrawOp({
      type: 'arrow',
      color: '#22c55e',
      strokeWidth: 4,
      x1: 0,
      y1: 0,
      x2: 100,
      y2: 100
    });
    assert.equal(op3.clientSeq, 2);
    alice.send({ type: 'op', op: op3 });

    // 4. Texto (Bob)
    const op4 = stateB.createDrawOp({
      type: 'text',
      color: '#3b82f6',
      x: 200,
      y: 150,
      text: 'Arquitectura lista',
      fontSize: 22
    });
    assert.equal(op4.clientSeq, 2);
    bob.send({ type: 'op', op: op4 });

    for (let expectedSeq = 1; expectedSeq <= 4; expectedSeq++) {
      const msgA = await alice.waitFor((m) => m.type === 'op' && m.op.seq === expectedSeq);
      const msgB = await bob.waitFor((m) => m.type === 'op' && m.op.seq === expectedSeq);
      stateA.applyServerOp(msgA.op);
      stateB.applyServerOp(msgB.op);
    }

    assert.equal(stateA.lastSeq, 4);
    assert.equal(stateB.lastSeq, 4);
    assert.equal(stateA.pendingOps.length, 0);
    assert.equal(stateB.pendingOps.length, 0);

    const visibleA = stateA.getVisibleElements();
    const visibleB = stateB.getVisibleElements();
    assert.equal(visibleA.length, 4);
    // Ambos clientes convergen exactamente al mismo orden global asignado por el servidor
    assert.deepEqual(visibleA, visibleB);
    assert.deepEqual(
      new Set(visibleA.map((e) => e.type)),
      new Set(['freehand', 'rect', 'arrow', 'text'])
    );

    await Promise.all([alice.close(), bob.close()]);
  } finally {
    await srv.close();
  }
});

test('Reconexión incremental: cliente pide únicamente las operaciones que le faltan y deduplica envíos', async () => {
  const srv = await startTestServer();
  try {
    const alice = createTestClient(srv.port);
    let bob = createTestClient(srv.port);
    await Promise.all([alice.open(), bob.open()]);

    const stateA = new BoardState('c_alice');
    const stateB = new BoardState('c_bob');

    alice.send({ type: 'hello', clientId: 'c_alice', name: 'Alice', color: '#dc2626' });
    await alice.waitFor((m) => m.type === 'welcome');

    bob.send({ type: 'hello', clientId: 'c_bob', name: 'Bob', color: '#2563eb' });
    await bob.waitFor((m) => m.type === 'welcome');

    // Alice y Bob dibujan op seq 1 y seq 2 conectados
    alice.send({
      type: 'op',
      op: stateA.createDrawOp({ type: 'rect', x: 10, y: 10, w: 50, h: 50 })
    });
    bob.send({
      type: 'op',
      op: stateB.createDrawOp({ type: 'arrow', x1: 0, y1: 0, x2: 40, y2: 40 })
    });

    for (let s = 1; s <= 2; s++) {
      stateA.applyServerOp((await alice.waitFor((m) => m.type === 'op' && m.op.seq === s)).op);
      stateB.applyServerOp((await bob.waitFor((m) => m.type === 'op' && m.op.seq === s)).op);
    }

    assert.equal(stateB.lastSeq, 2);

    // Bob pierde la conexión en seq = 2
    await bob.close();

    // Mientras Bob está desconectado, Alice envía 3 nuevas operaciones (seq 3, 4, 5)
    for (let i = 0; i < 3; i++) {
      const op = stateA.createDrawOp({
        type: 'text',
        x: 100 + i * 20,
        y: 100,
        text: `Nota offline ${i + 1}`,
        fontSize: 18
      });
      alice.send({ type: 'op', op });
      const committed = await alice.waitFor((m) => m.type === 'op' && m.op.seq === 3 + i);
      stateA.applyServerOp(committed.op);
    }
    assert.equal(stateA.lastSeq, 5);

    // Además, Bob dibuja un trazo local mientras está desconectado (queda pendiente en stateB)
    const offlineBobOp = stateB.createDrawOp({
      type: 'freehand',
      points: [[5, 5], [15, 15]]
    });
    assert.equal(stateB.pendingOps.length, 1);

    // Bob se reconecta y pide SOLO las operaciones que le faltan desde sinceSeq: 2
    bob = createTestClient(srv.port);
    await bob.open();
    bob.send({ type: 'hello', clientId: 'c_bob', name: 'Bob', color: '#2563eb' });
    const welcome = await bob.waitFor((m) => m.type === 'welcome');
    assert.equal(welcome.latestSeq, 5);

    bob.send({ type: 'sync_request', sinceSeq: stateB.lastSeq });
    const syncRes = await bob.waitFor((m) => m.type === 'sync_response');

    // Verifica que solo llegaron las operaciones 3, 4 y 5 (no la 1 ni la 2)
    assert.equal(syncRes.sinceSeq, 2);
    assert.equal(syncRes.ops.length, 3);
    assert.deepEqual(
      syncRes.ops.map((o) => o.seq),
      [3, 4, 5]
    );

    stateB.applySyncOps(syncRes.ops);
    assert.equal(stateB.lastSeq, 5);

    // Bob envía su operación pendiente creada offline (y probamos reenviarla duplicada)
    bob.send({ type: 'op', op: offlineBobOp });
    bob.send({ type: 'op', op: offlineBobOp }); // duplicado intencional

    const committed6A = await alice.waitFor((m) => m.type === 'op' && m.op.seq === 6);
    const committed6B = await bob.waitFor((m) => m.type === 'op' && m.op.seq === 6);
    stateA.applyServerOp(committed6A.op);
    stateB.applyServerOp(committed6B.op);

    // La operación duplicada no debe incrementar el historial a 7
    assert.equal(srv.store.getLatestSeq(), 6);
    assert.equal(stateB.pendingOps.length, 0);
    assert.deepEqual(stateA.getVisibleElements(), stateB.getVisibleElements());
    assert.equal(stateB.getVisibleElements().length, 6);

    await Promise.all([alice.close(), bob.close()]);
  } finally {
    await srv.close();
  }
});

test('Cursores remotos transmiten posición, nombre, color y desconexión', async () => {
  const srv = await startTestServer();
  try {
    const alice = createTestClient(srv.port);
    const bob = createTestClient(srv.port);
    await Promise.all([alice.open(), bob.open()]);

    alice.send({ type: 'hello', clientId: 'c_alice', name: 'Alice', color: '#dc2626' });
    await alice.waitFor((m) => m.type === 'welcome');

    bob.send({ type: 'hello', clientId: 'c_bob', name: 'Bob', color: '#16a34a' });
    const bobWelcome = await bob.waitFor((m) => m.type === 'welcome');
    assert.equal(bobWelcome.peers.length, 1);
    assert.equal(bobWelcome.peers[0].name, 'Alice');
    assert.equal(bobWelcome.peers[0].color, '#dc2626');

    await alice.waitFor((m) => m.type === 'peer_joined' && m.peer.clientId === 'c_bob');

    // Alice mueve el cursor
    alice.send({ type: 'cursor', x: 312.4, y: 189.7, visible: true });
    const cursorOnBob = await bob.waitFor((m) => m.type === 'cursor');
    assert.equal(cursorOnBob.clientId, 'c_alice');
    assert.equal(cursorOnBob.name, 'Alice');
    assert.equal(cursorOnBob.color, '#dc2626');
    assert.equal(cursorOnBob.x, 312.4);
    assert.equal(cursorOnBob.y, 189.7);
    assert.equal(cursorOnBob.visible, true);

    // Alice actualiza su nombre y color
    alice.send({ type: 'profile', name: 'Alicia', color: '#9333ea' });
    const updated = await bob.waitFor((m) => m.type === 'peer_updated');
    assert.equal(updated.peer.name, 'Alicia');
    assert.equal(updated.peer.color, '#9333ea');

    // Alice se desconecta -> Bob recibe peer_left
    await alice.close();
    const left = await bob.waitFor((m) => m.type === 'peer_left');
    assert.equal(left.clientId, 'c_alice');

    await bob.close();
  } finally {
    await srv.close();
  }
});

test('Undo/Redo local solo deshace y rehace operaciones propias sin afectar a otros clientes', async () => {
  const srv = await startTestServer();
  try {
    const alice = createTestClient(srv.port);
    const bob = createTestClient(srv.port);
    await Promise.all([alice.open(), bob.open()]);

    const stateA = new BoardState('c_alice');
    const stateB = new BoardState('c_bob');

    alice.send({ type: 'hello', clientId: 'c_alice', name: 'Alice', color: '#dc2626' });
    await alice.waitFor((m) => m.type === 'welcome');
    bob.send({ type: 'hello', clientId: 'c_bob', name: 'Bob', color: '#2563eb' });
    await bob.waitFor((m) => m.type === 'welcome');

    // 1. Alice dibuja A:1
    const opA1 = stateA.createDrawOp({ type: 'rect', x: 10, y: 10, w: 30, h: 30 });
    alice.send({ type: 'op', op: opA1 });
    stateA.applyServerOp((await alice.waitFor((m) => m.type === 'op' && m.op.seq === 1)).op);
    stateB.applyServerOp((await bob.waitFor((m) => m.type === 'op' && m.op.seq === 1)).op);

    // 2. Bob dibuja B:1 DESPUÉS de Alice
    const opB1 = stateB.createDrawOp({ type: 'arrow', x1: 0, y1: 0, x2: 80, y2: 80 });
    bob.send({ type: 'op', op: opB1 });
    stateA.applyServerOp((await alice.waitFor((m) => m.type === 'op' && m.op.seq === 2)).op);
    stateB.applyServerOp((await bob.waitFor((m) => m.type === 'op' && m.op.seq === 2)).op);

    // 3. Alice hace Undo -> debe deshacer A:1, dejando B:1 intacto
    const undoA = stateA.createUndoOp();
    assert.ok(undoA);
    assert.equal(undoA.targetId, 'c_alice:1');
    alice.send({ type: 'op', op: undoA });

    stateA.applyServerOp((await alice.waitFor((m) => m.type === 'op' && m.op.seq === 3)).op);
    stateB.applyServerOp((await bob.waitFor((m) => m.type === 'op' && m.op.seq === 3)).op);

    assert.deepEqual(
      stateA.getVisibleElements().map((e) => e.id),
      ['c_bob:1']
    );
    assert.deepEqual(
      stateB.getVisibleElements().map((e) => e.id),
      ['c_bob:1']
    );

    // Alice ya no tiene nada propio para deshacer (no puede deshacer c_bob:1)
    assert.equal(stateA.canUndo(), false);
    assert.equal(stateA.createUndoOp(), null);

    // Si un cliente malicioso intenta enviar un undo apuntando a un elemento ajeno, el servidor lo rechaza
    alice.send({
      type: 'op',
      op: { clientId: 'c_alice', clientSeq: 99, kind: 'undo', targetId: 'c_bob:1' }
    });
    const errMsg = await alice.waitFor((m) => m.type === 'error');
    assert.equal(errMsg.code, 'INVALID_OP');
    assert.equal(srv.store.getLatestSeq(), 3);

    // 4. Alice hace Redo -> A:1 vuelve a aparecer manteniendo su orden original [c_alice:1, c_bob:1]
    const redoA = stateA.createRedoOp();
    assert.ok(redoA);
    assert.equal(redoA.targetId, 'c_alice:1');
    alice.send({ type: 'op', op: redoA });

    stateA.applyServerOp((await alice.waitFor((m) => m.type === 'op' && m.op.seq === 4)).op);
    stateB.applyServerOp((await bob.waitFor((m) => m.type === 'op' && m.op.seq === 4)).op);

    assert.deepEqual(
      stateA.getVisibleElements().map((e) => e.id),
      ['c_alice:1', 'c_bob:1']
    );
    assert.deepEqual(stateA.getVisibleElements(), stateB.getVisibleElements());

    await Promise.all([alice.close(), bob.close()]);
  } finally {
    await srv.close();
  }
});

test('Persistencia del historial en disco sobrevive reinicios del servidor', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pizarra-test-'));
  const historyFile = path.join(tmpDir, 'history.json');

  const srv1 = await startTestServer({ historyFile });
  const boardId1 = srv1.store.getBoardId();
  const client = createTestClient(srv1.port);
  await client.open();
  client.send({ type: 'hello', clientId: 'c_1', name: 'Uno', color: '#2563eb' });
  await client.waitFor((m) => m.type === 'welcome');

  const state1 = new BoardState('c_1');
  client.send({
    type: 'op',
    op: state1.createDrawOp({ type: 'text', x: 10, y: 20, text: 'Persistente', fontSize: 20 })
  });
  await client.waitFor((m) => m.type === 'op' && m.op.seq === 1);
  await client.close();
  await srv1.close();

  // Arrancamos nueva instancia leyendo el mismo archivo
  const srv2 = await startTestServer({ historyFile });
  try {
    assert.equal(srv2.store.getBoardId(), boardId1);
    assert.equal(srv2.store.getLatestSeq(), 1);
    const ops = srv2.store.getOpsSince(0);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].element.text, 'Persistente');
  } finally {
    await srv2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
