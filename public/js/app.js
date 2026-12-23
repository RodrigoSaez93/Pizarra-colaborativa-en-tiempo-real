import { STROKE_PALETTE, loadOrCreateIdentity, saveIdentity } from './utils.js';
import { BoardState } from './state.js';
import { WhiteboardSocket } from './socket.js';
import { WhiteboardCanvas } from './canvas.js';

const identity = loadOrCreateIdentity();
const state = new BoardState(identity.clientId);

// DOM elements
const canvasEl = document.getElementById('board-canvas');
const containerEl = document.getElementById('canvas-container');
const textEditorEl = document.getElementById('inline-text-editor');

const statusBadgeEl = document.getElementById('status-badge');
const statusTextEl = document.getElementById('status-text');
const seqCounterEl = document.getElementById('seq-counter');
const btnToggleOffline = document.getElementById('btn-toggle-offline');

const toolButtonsEl = document.getElementById('tool-buttons');
const colorSwatchesEl = document.getElementById('color-swatches');
const widthButtonsEl = document.getElementById('width-buttons');
const btnUndo = document.getElementById('btn-undo');
const btnRedo = document.getElementById('btn-redo');

const peersListEl = document.getElementById('peers-list');
const userColorInput = document.getElementById('user-color-input');
const userNameInput = document.getElementById('user-name-input');

const btnZoomOut = document.getElementById('btn-zoom-out');
const btnZoomReset = document.getElementById('btn-zoom-reset');
const btnZoomIn = document.getElementById('btn-zoom-in');
const syncToastEl = document.getElementById('sync-toast');

let toastTimer = null;
function showToast(text, durationMs = 3200) {
  syncToastEl.textContent = text;
  syncToastEl.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    syncToastEl.classList.remove('visible');
  }, durationMs);
}

// Initialize Canvas
const boardCanvas = new WhiteboardCanvas({
  canvas: canvasEl,
  container: containerEl,
  textEditor: textEditorEl,
  state,
  onCommitElement: (elementProps) => {
    const op = state.createDrawOp(elementProps);
    socket.sendOp(op);
  },
  onCursorMove: (x, y, visible) => {
    socket.sendCursor(x, y, visible);
  },
  onPreviewChange: (elementProps) => {
    socket.sendPreview(elementProps);
  },
  onViewportChange: (zoom) => {
    btnZoomReset.textContent = `${Math.round(zoom * 100)}%`;
  }
});

// Initialize Socket
const socket = new WhiteboardSocket({
  state,
  identity,
  onStatusChange: (status, detail) => {
    statusBadgeEl.dataset.status = status;
    if (status === 'online') {
      statusTextEl.textContent = 'En línea';
    } else if (status === 'syncing') {
      statusTextEl.textContent = 'Sincronizando...';
    } else if (status === 'offline') {
      statusTextEl.textContent = detail || 'Sin conexión';
    } else {
      statusTextEl.textContent = detail || 'Conectando...';
    }
  },
  onPeersChange: (peers) => {
    boardCanvas.setRemotePeers(peers);
    renderPeerChips(peers);
  },
  onPreviewsChange: (previews) => {
    boardCanvas.setRemotePreviews(previews);
  },
  onSyncInfo: ({ sinceSeq, received, latestSeq, isReconnect }) => {
    if (isReconnect) {
      if (received > 0) {
        showToast(`Reconectado: sincronizadas ${received} operaciones faltantes (desde seq #${sinceSeq} → #${latestSeq})`);
      } else {
        showToast(`Reconectado: historial al día (seq #${latestSeq})`);
      }
    } else if (received > 0) {
      showToast(`Historial cargado: ${received} operaciones (seq #${latestSeq})`);
    }
  }
});

// Build color swatches
let activeColor = STROKE_PALETTE[0];
boardCanvas.setColor(activeColor);
boardCanvas.setStrokeWidth(4);

STROKE_PALETTE.forEach((hex, index) => {
  const btn = document.createElement('button');
  btn.className = `color-swatch${index === 0 ? ' active' : ''}`;
  btn.style.backgroundColor = hex;
  btn.dataset.color = hex;
  btn.title = `Color ${hex}`;
  btn.addEventListener('click', () => {
    activeColor = hex;
    boardCanvas.setColor(hex);
    for (const el of colorSwatchesEl.querySelectorAll('.color-swatch')) {
      el.classList.toggle('active', el === btn);
    }
  });
  colorSwatchesEl.appendChild(btn);
});

// Tool selection
function selectTool(tool) {
  boardCanvas.setTool(tool);
  for (const btn of toolButtonsEl.querySelectorAll('.tool-btn')) {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  }
}

toolButtonsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tool]');
  if (!btn) return;
  selectTool(btn.dataset.tool);
});

// Width selection
widthButtonsEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-width]');
  if (!btn) return;
  const width = Number(btn.dataset.width);
  boardCanvas.setStrokeWidth(width);
  for (const el of widthButtonsEl.querySelectorAll('.width-btn')) {
    el.classList.toggle('active', el === btn);
  }
});

// Local Undo / Redo actions
function performUndo() {
  const op = state.createUndoOp();
  if (op) {
    socket.sendOp(op);
  }
}

function performRedo() {
  const op = state.createRedoOp();
  if (op) {
    socket.sendOp(op);
  }
}

btnUndo.addEventListener('click', performUndo);
btnRedo.addEventListener('click', performRedo);

// Keep Undo/Redo buttons and sequence counter synced with state
function updateStateUI() {
  btnUndo.disabled = !state.canUndo();
  btnRedo.disabled = !state.canRedo();
  const pendingCount = state.pendingOps.length;
  seqCounterEl.textContent = pendingCount > 0
    ? `seq: ${state.lastSeq} (+${pendingCount})`
    : `seq: ${state.lastSeq}`;
}

state.onChange(updateStateUI);
updateStateUI();

// Zoom controls
btnZoomIn.addEventListener('click', () => boardCanvas.zoomBy(1.25));
btnZoomOut.addEventListener('click', () => boardCanvas.zoomBy(1 / 1.25));
btnZoomReset.addEventListener('click', () => boardCanvas.resetView());

// Manual Offline / Reconnect simulator button
btnToggleOffline.addEventListener('click', () => {
  const nextOffline = !socket.manualOffline;
  socket.setManualOffline(nextOffline);
  btnToggleOffline.textContent = nextOffline ? 'Reconectar' : 'Desconectar';
  btnToggleOffline.classList.toggle('is-offline', nextOffline);
  if (nextOffline) {
    showToast('Desconectado: puedes seguir dibujando; al reconectar pedirá las operaciones faltantes');
  }
});

// Self user profile (name + cursor color)
userNameInput.value = identity.name;
userColorInput.value = identity.color;

function commitProfileChange() {
  const nextName = userNameInput.value.trim() || identity.name;
  const nextColor = userColorInput.value || identity.color;
  identity.name = nextName;
  identity.color = nextColor;
  saveIdentity(identity);
  socket.updateProfile(nextName, nextColor);
}

userNameInput.addEventListener('change', commitProfileChange);
userNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    userNameInput.blur();
  }
});
userColorInput.addEventListener('input', commitProfileChange);

// Render connected peers chips
function renderPeerChips(peersMap) {
  peersListEl.innerHTML = '';
  for (const peer of peersMap.values()) {
    const chip = document.createElement('span');
    chip.className = 'peer-chip';
    chip.style.backgroundColor = peer.color || '#2563eb';
    chip.textContent = peer.name || 'Invitado';
    peersListEl.appendChild(chip);
  }
}

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') {
    return;
  }

  const isMod = e.ctrlKey || e.metaKey;
  if (isMod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) {
      performRedo();
    } else {
      performUndo();
    }
    return;
  }
  if (isMod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    performRedo();
    return;
  }

  if (!isMod && !e.altKey) {
    switch (e.key.toLowerCase()) {
      case '1':
      case 'p':
        selectTool('freehand');
        break;
      case '2':
      case 'r':
        selectTool('rect');
        break;
      case '3':
      case 'a':
        selectTool('arrow');
        break;
      case '4':
      case 't':
        selectTool('text');
        break;
      case '5':
      case 'h':
        selectTool('pan');
        break;
      case '+':
      case '=':
        boardCanvas.zoomBy(1.2);
        break;
      case '-':
        boardCanvas.zoomBy(1 / 1.2);
        break;
      case '0':
        boardCanvas.resetView();
        break;
      default:
        break;
    }
  }
});

// Start WebSocket connection
socket.connect();
