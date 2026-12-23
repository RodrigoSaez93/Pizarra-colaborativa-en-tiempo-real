import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const VALID_KINDS = new Set(['draw', 'undo', 'redo']);
const VALID_ELEMENT_TYPES = new Set(['freehand', 'rect', 'arrow', 'text']);

export class HistoryStore {
  /**
   * @param {{ filePath?: string | null }} options
   */
  constructor({ filePath = null } = {}) {
    this.filePath = filePath;
    this.boardId = `board_${crypto.randomUUID().slice(0, 12)}`;
    /** @type {Array<object>} */
    this.ops = [];
    /** @type {Map<string, object>} key: `${clientId}:${clientSeq}` */
    this.opsByClientKey = new Map();
    /** @type {Map<string, string>} key: elementId -> clientId */
    this.elementOwners = new Map();
    this._saveTimer = null;

    if (this.filePath) {
      this._loadFromDisk();
    }
  }

  getBoardId() {
    return this.boardId;
  }

  getLatestSeq() {
    return this.ops.length;
  }

  /**
   * Returns strictly the operations with seq > sinceSeq.
   * Since seq is 1-based and contiguous (1..N), slice(sinceSeq) is O(missing).
   * @param {number} sinceSeq
   */
  getOpsSince(sinceSeq = 0) {
    const safeSince = Number.isInteger(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0;
    if (safeSince >= this.ops.length) {
      return [];
    }
    return this.ops.slice(safeSince);
  }

  /**
   * Appends a client operation to the log, assigning a global sequence number.
   * Deduplicates by (clientId, clientSeq).
   * Enforces ownership on undo/redo so a client can never undo another user's work.
   * @param {object} rawOp
   * @returns {{ op: object, duplicate: boolean }}
   */
  appendOp(rawOp) {
    if (!rawOp || typeof rawOp !== 'object') {
      throw new Error('Operación inválida');
    }

    const { clientId, clientSeq, kind } = rawOp;

    if (typeof clientId !== 'string' || clientId.trim().length === 0) {
      throw new Error('La operación requiere un clientId válido');
    }
    if (!Number.isInteger(clientSeq) || clientSeq < 1) {
      throw new Error('La operación requiere un clientSeq entero positivo');
    }
    if (!VALID_KINDS.has(kind)) {
      throw new Error(`Tipo de operación desconocido: ${kind}`);
    }

    const dedupKey = `${clientId}:${clientSeq}`;
    const existing = this.opsByClientKey.get(dedupKey);
    if (existing) {
      return { op: existing, duplicate: true };
    }

    let sanitizedPayload = {};

    if (kind === 'draw') {
      const el = rawOp.element;
      if (!el || typeof el !== 'object') {
        throw new Error('Operación draw requiere un objeto element');
      }
      if (typeof el.id !== 'string' || el.id.trim().length === 0) {
        throw new Error('El elemento requiere un id');
      }
      if (!VALID_ELEMENT_TYPES.has(el.type)) {
        throw new Error(`Tipo de elemento no soportado: ${el.type}`);
      }
      if (this.elementOwners.has(el.id)) {
        throw new Error(`El elemento con id ${el.id} ya existe`);
      }

      const cleanElement = this._sanitizeElement(el, clientId);
      this.elementOwners.set(cleanElement.id, clientId);
      sanitizedPayload = { element: cleanElement };
    } else if (kind === 'undo' || kind === 'redo') {
      const { targetId } = rawOp;
      if (typeof targetId !== 'string' || targetId.trim().length === 0) {
        throw new Error(`Operación ${kind} requiere targetId`);
      }
      const owner = this.elementOwners.get(targetId);
      if (!owner) {
        throw new Error(`Elemento objetivo no encontrado: ${targetId}`);
      }
      if (owner !== clientId) {
        throw new Error('No puedes deshacer o rehacer operaciones de otro cliente');
      }
      sanitizedPayload = { targetId };
    }

    const seq = this.ops.length + 1;
    const savedOp = {
      seq,
      clientId,
      clientSeq,
      kind,
      timestamp: typeof rawOp.timestamp === 'number' ? rawOp.timestamp : Date.now(),
      ...sanitizedPayload
    };

    this.ops.push(savedOp);
    this.opsByClientKey.set(dedupKey, savedOp);
    this._scheduleSave();

    return { op: savedOp, duplicate: false };
  }

  _sanitizeElement(el, clientId) {
    const base = {
      id: String(el.id),
      clientId,
      type: el.type,
      color: typeof el.color === 'string' ? el.color.slice(0, 32) : '#1e293b',
      strokeWidth: Number.isFinite(el.strokeWidth) ? Math.max(1, Math.min(40, el.strokeWidth)) : 3
    };

    switch (el.type) {
      case 'freehand': {
        if (!Array.isArray(el.points) || el.points.length === 0) {
          throw new Error('Trazo libre requiere puntos');
        }
        const points = el.points
          .filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
          .map((pt) => [Math.round(pt[0] * 100) / 100, Math.round(pt[1] * 100) / 100]);
        if (points.length === 0) {
          throw new Error('Trazo libre sin coordenadas válidas');
        }
        return { ...base, points };
      }
      case 'rect': {
        if (![el.x, el.y, el.w, el.h].every(Number.isFinite)) {
          throw new Error('Rectángulo requiere coordenadas numéricas x, y, w, h');
        }
        return {
          ...base,
          x: el.x,
          y: el.y,
          w: el.w,
          h: el.h,
          fill: typeof el.fill === 'string' ? el.fill.slice(0, 32) : 'transparent'
        };
      }
      case 'arrow': {
        if (![el.x1, el.y1, el.x2, el.y2].every(Number.isFinite)) {
          throw new Error('Flecha requiere coordenadas numéricas x1, y1, x2, y2');
        }
        return {
          ...base,
          x1: el.x1,
          y1: el.y1,
          x2: el.x2,
          y2: el.y2
        };
      }
      case 'text': {
        if (![el.x, el.y].every(Number.isFinite) || typeof el.text !== 'string') {
          throw new Error('Texto requiere coordenadas x, y y contenido text');
        }
        const trimmed = el.text.slice(0, 2000);
        if (trimmed.trim().length === 0) {
          throw new Error('El texto no puede estar vacío');
        }
        return {
          ...base,
          x: el.x,
          y: el.y,
          text: trimmed,
          fontSize: Number.isFinite(el.fontSize) ? Math.max(10, Math.min(120, el.fontSize)) : 20
        };
      }
      default:
        throw new Error(`Tipo de elemento inválido: ${el.type}`);
    }
  }

  _loadFromDisk() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.boardId === 'string' && Array.isArray(parsed.ops)) {
        this.boardId = parsed.boardId;
        this.ops = parsed.ops;
        this.opsByClientKey.clear();
        this.elementOwners.clear();
        for (const op of this.ops) {
          this.opsByClientKey.set(`${op.clientId}:${op.clientSeq}`, op);
          if (op.kind === 'draw' && op.element?.id) {
            this.elementOwners.set(op.element.id, op.clientId);
          }
        }
      }
    } catch (err) {
      console.error('[HistoryStore] Error al cargar historial desde disco:', err.message);
    }
  }

  _scheduleSave() {
    if (!this.filePath) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushToDisk();
    }, 100);
    if (this._saveTimer.unref) {
      this._saveTimer.unref();
    }
  }

  flushToDisk() {
    if (!this.filePath) return;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpFile = `${this.filePath}.tmp`;
      const payload = JSON.stringify({ boardId: this.boardId, ops: this.ops });
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, this.filePath);
    } catch (err) {
      console.error('[HistoryStore] Error al guardar historial en disco:', err.message);
    }
  }
}
