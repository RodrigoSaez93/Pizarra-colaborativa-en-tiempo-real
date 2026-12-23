import { throttle } from './utils.js';

export class WhiteboardSocket {
  /**
   * @param {{
   *   state: import('./state.js').BoardState,
   *   identity: { clientId: string, name: string, color: string },
   *   onStatusChange?: (status: string, detail?: string) => void,
   *   onPeersChange?: (peers: Map<string, object>) => void,
   *   onPreviewsChange?: (previews: Map<string, object>) => void,
   *   onSyncInfo?: (info: { sinceSeq: number, received: number, latestSeq: number, isReconnect: boolean }) => void
   * }} options
   */
  constructor({
    state,
    identity,
    onStatusChange = () => {},
    onPeersChange = () => {},
    onPreviewsChange = () => {},
    onSyncInfo = () => {}
  }) {
    this.state = state;
    this.identity = identity;
    this.onStatusChange = onStatusChange;
    this.onPeersChange = onPeersChange;
    this.onPreviewsChange = onPreviewsChange;
    this.onSyncInfo = onSyncInfo;

    /** @type {WebSocket | null} */
    this.ws = null;
    this.status = 'connecting'; // 'connecting' | 'syncing' | 'online' | 'offline'
    this.manualOffline = false;
    this.hasConnectedOnce = false;
    this.isSynced = false;

    this._reconnectTimer = null;
    this._reconnectAttempt = 0;

    /** @type {Map<string, { clientId: string, name: string, color: string, cursor: { x: number, y: number, visible: boolean } | null }>} */
    this.peers = new Map();
    /** @type {Map<string, object>} clientId -> live drawing element preview */
    this.previews = new Map();

    this.sendCursor = throttle((x, y, visible = true) => {
      this._sendRaw({ type: 'cursor', x, y, visible });
    }, 33);

    this._sendPreviewThrottled = throttle((element) => {
      this._sendRaw({ type: 'preview', element });
    }, 33);
  }

  connect() {
    if (this.manualOffline) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    clearTimeout(this._reconnectTimer);
    this.isSynced = false;
    this._setStatus('connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this._reconnectAttempt = 0;
      this._setStatus('syncing');
      this._sendRaw({
        type: 'hello',
        clientId: this.identity.clientId,
        name: this.identity.name,
        color: this.identity.color
      });
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this._handleMessage(msg);
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.isSynced = false;
      this.peers.clear();
      this.previews.clear();
      this.onPeersChange(this.peers);
      this.onPreviewsChange(this.previews);

      if (this.manualOffline) {
        this._setStatus('offline', 'Modo sin conexión');
      } else {
        this._setStatus('connecting', 'Reconectando...');
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // close event handles cleanup & reconnect
    });
  }

  setManualOffline(offline) {
    this.manualOffline = Boolean(offline);
    if (this.manualOffline) {
      clearTimeout(this._reconnectTimer);
      if (this.ws) {
        this.ws.close();
      } else {
        this._setStatus('offline', 'Modo sin conexión');
      }
    } else {
      this._reconnectAttempt = 0;
      this.connect();
    }
  }

  sendOp(op) {
    if (this.isSynced) {
      this._sendRaw({ type: 'op', op });
    }
  }

  sendPreview(element) {
    if (!element) {
      this._sendRaw({ type: 'preview', element: null });
    } else {
      this._sendPreviewThrottled(element);
    }
  }

  updateProfile(name, color) {
    this.identity.name = name;
    this.identity.color = color;
    this._sendRaw({ type: 'profile', name, color });
  }

  requestMissingOps() {
    this._sendRaw({
      type: 'sync_request',
      sinceSeq: this.state.lastSeq
    });
  }

  _handleMessage(msg) {
    switch (msg.type) {
      case 'welcome': {
        this.state.setBoardId(msg.boardId);

        this.peers.clear();
        if (Array.isArray(msg.peers)) {
          for (const p of msg.peers) {
            this.peers.set(p.clientId, {
              clientId: p.clientId,
              name: p.name,
              color: p.color,
              cursor: p.cursor || null
            });
          }
        }
        this.onPeersChange(this.peers);

        // Request strictly the operations we are missing since state.lastSeq
        this.requestMissingOps();
        break;
      }

      case 'sync_response': {
        const ops = Array.isArray(msg.ops) ? msg.ops : [];
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;

        const { appliedCount, gap } = this.state.applySyncOps(ops);
        if (gap) {
          this.requestMissingOps();
          return;
        }

        this.isSynced = true;
        this._setStatus('online');
        this.onSyncInfo({
          sinceSeq: msg.sinceSeq,
          received: appliedCount,
          latestSeq: this.state.lastSeq,
          isReconnect
        });

        // Flush any local operations created while offline/reconnecting
        for (const pendingOp of this.state.pendingOps) {
          this._sendRaw({ type: 'op', op: pendingOp });
        }
        break;
      }

      case 'op': {
        const op = msg.op;
        if (!op) return;

        if (op.kind === 'draw' && this.previews.has(op.clientId)) {
          this.previews.delete(op.clientId);
          this.onPreviewsChange(this.previews);
        }

        const { gap } = this.state.applyServerOp(op);
        if (gap) {
          // Missing operations detected! Request missing range since lastSeq
          this.requestMissingOps();
        }
        break;
      }

      case 'peer_joined':
      case 'peer_updated': {
        const p = msg.peer;
        if (!p || p.clientId === this.identity.clientId) return;
        const existing = this.peers.get(p.clientId);
        this.peers.set(p.clientId, {
          clientId: p.clientId,
          name: p.name,
          color: p.color,
          cursor: existing?.cursor || null
        });
        this.onPeersChange(this.peers);
        break;
      }

      case 'peer_left': {
        if (this.peers.delete(msg.clientId)) {
          this.onPeersChange(this.peers);
        }
        if (this.previews.delete(msg.clientId)) {
          this.onPreviewsChange(this.previews);
        }
        break;
      }

      case 'cursor': {
        if (msg.clientId === this.identity.clientId) return;
        const peer = this.peers.get(msg.clientId) || {
          clientId: msg.clientId,
          name: msg.name || 'Invitado',
          color: msg.color || '#2563eb',
          cursor: null
        };
        peer.name = msg.name || peer.name;
        peer.color = msg.color || peer.color;
        peer.cursor = msg.visible ? { x: msg.x, y: msg.y, visible: true } : null;
        this.peers.set(msg.clientId, peer);
        this.onPeersChange(this.peers);
        break;
      }

      case 'preview': {
        if (msg.clientId === this.identity.clientId) return;
        if (msg.element) {
          this.previews.set(msg.clientId, msg.element);
        } else {
          this.previews.delete(msg.clientId);
        }
        this.onPreviewsChange(this.previews);
        break;
      }

      case 'error': {
        if (msg.code === 'INVALID_OP' && Number.isInteger(msg.clientSeq)) {
          this.state.discardPendingOp(msg.clientSeq);
        }
        console.warn('[WhiteboardSocket] Error del servidor:', msg.message);
        break;
      }

      default:
        break;
    }
  }

  _scheduleReconnect() {
    if (this.manualOffline) return;
    clearTimeout(this._reconnectTimer);
    const delay = Math.min(4000, 400 * Math.pow(1.6, this._reconnectAttempt));
    this._reconnectAttempt++;
    this._reconnectTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  _sendRaw(payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  _setStatus(status, detail = '') {
    this.status = status;
    this.onStatusChange(status, detail);
  }
}
