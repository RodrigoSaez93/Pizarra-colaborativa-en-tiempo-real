/**
 * BoardState manages:
 * - Deterministic folding of server-ordered operations (seq: 1..N)
 * - Optimistic pending local operations (clientId + clientSeq)
 * - Local per-client Undo/Redo that never affects other users' drawings
 */
export class BoardState {
  /**
   * @param {string} clientId
   */
  constructor(clientId) {
    this.clientId = clientId;
    this.boardId = null;
    this.lastSeq = 0;
    this.nextClientSeq = 1;

    /** @type {Array<object>} */
    this.committedOps = [];
    /** @type {Array<object>} */
    this.pendingOps = [];

    /** @type {Map<string, { element: object, visible: boolean }>} */
    this._committedElements = new Map();
    /** @type {Array<string>} */
    this._committedUndoStack = [];
    /** @type {Array<string>} */
    this._committedRedoStack = [];

    /** @type {Set<() => void>} */
    this._listeners = new Set();
  }

  onChange(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit() {
    for (const fn of this._listeners) {
      fn();
    }
  }

  /**
   * Resets committed history when connecting to a brand new server boardId.
   * Preserves any unacknowledged local pendingOps if needed.
   * @param {string} boardId
   */
  setBoardId(boardId) {
    if (this.boardId && this.boardId !== boardId) {
      this.lastSeq = 0;
      this.committedOps = [];
      this._committedElements.clear();
      this._committedUndoStack = [];
      this._committedRedoStack = [];
      this._emit();
    }
    this.boardId = boardId;
  }

  /**
   * Applies a single operation onto an elements map + local undo/redo stacks.
   */
  _foldOp(op, elementsMap, undoStack, redoStack) {
    if (op.kind === 'draw' && op.element) {
      elementsMap.set(op.element.id, {
        element: op.element,
        visible: true
      });
      if (op.clientId === this.clientId) {
        undoStack.push(op.element.id);
        redoStack.length = 0;
      }
    } else if (op.kind === 'undo' && op.targetId) {
      const entry = elementsMap.get(op.targetId);
      if (entry && entry.element.clientId === op.clientId) {
        entry.visible = false;
        if (op.clientId === this.clientId) {
          removeLastItem(undoStack, op.targetId);
          if (!redoStack.includes(op.targetId)) {
            redoStack.push(op.targetId);
          }
        }
      }
    } else if (op.kind === 'redo' && op.targetId) {
      const entry = elementsMap.get(op.targetId);
      if (entry && entry.element.clientId === op.clientId) {
        entry.visible = true;
        if (op.clientId === this.clientId) {
          removeLastItem(redoStack, op.targetId);
          if (!undoStack.includes(op.targetId)) {
            undoStack.push(op.targetId);
          }
        }
      }
    }
  }

  /**
   * Computes effective stacks (committed + optimistic pendingOps).
   */
  _getEffectiveStacks() {
    if (this.pendingOps.length === 0) {
      return {
        undoStack: this._committedUndoStack,
        redoStack: this._committedRedoStack
      };
    }

    // Clone only visibility & stacks for pending overlay
    const tempElements = new Map();
    for (const [id, entry] of this._committedElements.entries()) {
      tempElements.set(id, { element: entry.element, visible: entry.visible });
    }
    const undoStack = [...this._committedUndoStack];
    const redoStack = [...this._committedRedoStack];

    for (const op of this.pendingOps) {
      this._foldOp(op, tempElements, undoStack, redoStack);
    }

    return { undoStack, redoStack, tempElements };
  }

  /**
   * Returns ordered visible elements (committed + optimistic pendingOps).
   * @returns {Array<object>}
   */
  getVisibleElements() {
    const sourceMap = this.pendingOps.length === 0
      ? this._committedElements
      : this._getEffectiveStacks().tempElements;

    const visible = [];
    for (const entry of sourceMap.values()) {
      if (entry.visible) {
        visible.push(entry.element);
      }
    }
    return visible;
  }

  canUndo() {
    return this._getEffectiveStacks().undoStack.length > 0;
  }

  canRedo() {
    return this._getEffectiveStacks().redoStack.length > 0;
  }

  /**
   * Creates an optimistic local draw operation with clientId and monotonic clientSeq.
   * @param {object} elementProps
   * @returns {object}
   */
  createDrawOp(elementProps) {
    const clientSeq = this.nextClientSeq++;
    const id = `${this.clientId}:${clientSeq}`;
    const op = {
      clientId: this.clientId,
      clientSeq,
      kind: 'draw',
      timestamp: Date.now(),
      element: {
        ...elementProps,
        id,
        clientId: this.clientId
      }
    };
    this.pendingOps.push(op);
    this._emit();
    return op;
  }

  /**
   * Creates an optimistic local undo operation targeting ONLY this client's latest active element.
   * Never affects elements drawn by other clients.
   * @returns {object | null}
   */
  createUndoOp() {
    const { undoStack } = this._getEffectiveStacks();
    if (undoStack.length === 0) {
      return null;
    }
    const targetId = undoStack[undoStack.length - 1];
    const clientSeq = this.nextClientSeq++;
    const op = {
      clientId: this.clientId,
      clientSeq,
      kind: 'undo',
      targetId,
      timestamp: Date.now()
    };
    this.pendingOps.push(op);
    this._emit();
    return op;
  }

  /**
   * Creates an optimistic local redo operation targeting ONLY this client's latest undone element.
   * @returns {object | null}
   */
  createRedoOp() {
    const { redoStack } = this._getEffectiveStacks();
    if (redoStack.length === 0) {
      return null;
    }
    const targetId = redoStack[redoStack.length - 1];
    const clientSeq = this.nextClientSeq++;
    const op = {
      clientId: this.clientId,
      clientSeq,
      kind: 'redo',
      targetId,
      timestamp: Date.now()
    };
    this.pendingOps.push(op);
    this._emit();
    return op;
  }

  /**
   * Applies a single server-sequenced operation.
   * Detects sequence gaps so the client can request missing operations.
   * @param {object} op
   * @returns {{ applied: boolean, gap: boolean }}
   */
  applyServerOp(op) {
    if (!op || !Number.isInteger(op.seq)) {
      return { applied: false, gap: false };
    }

    // Already applied
    if (op.seq <= this.lastSeq) {
      if (op.clientId === this.clientId) {
        this._removePending(op.clientSeq);
      }
      return { applied: false, gap: false };
    }

    // Sequence gap detected -> caller should request missing ops since this.lastSeq
    if (op.seq > this.lastSeq + 1) {
      return { applied: false, gap: true };
    }

    this._commitSingleOp(op);
    this._emit();
    return { applied: true, gap: false };
  }

  /**
   * Applies a batch of missing operations received from sync_response.
   * @param {Array<object>} ops
   * @returns {{ appliedCount: number, gap: boolean }}
   */
  applySyncOps(ops) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { appliedCount: 0, gap: false };
    }

    let appliedCount = 0;
    for (const op of ops) {
      if (op.seq <= this.lastSeq) {
        if (op.clientId === this.clientId) {
          this._removePending(op.clientSeq);
        }
        continue;
      }
      if (op.seq > this.lastSeq + 1) {
        if (appliedCount > 0) this._emit();
        return { appliedCount, gap: true };
      }
      this._commitSingleOp(op);
      appliedCount++;
    }

    if (appliedCount > 0) {
      this._emit();
    }
    return { appliedCount, gap: false };
  }

  _commitSingleOp(op) {
    this._foldOp(op, this._committedElements, this._committedUndoStack, this._committedRedoStack);
    this.committedOps.push(op);
    this.lastSeq = op.seq;

    if (op.clientId === this.clientId) {
      this._removePending(op.clientSeq);
      if (op.clientSeq >= this.nextClientSeq) {
        this.nextClientSeq = op.clientSeq + 1;
      }
    }
  }

  _removePending(clientSeq) {
    const idx = this.pendingOps.findIndex((p) => p.clientSeq === clientSeq);
    if (idx !== -1) {
      this.pendingOps.splice(idx, 1);
    }
  }

  discardPendingOp(clientSeq) {
    const before = this.pendingOps.length;
    this._removePending(clientSeq);
    if (this.pendingOps.length !== before) {
      this._emit();
    }
  }
}

function removeLastItem(arr, value) {
  const idx = arr.lastIndexOf(value);
  if (idx !== -1) {
    arr.splice(idx, 1);
  }
}
