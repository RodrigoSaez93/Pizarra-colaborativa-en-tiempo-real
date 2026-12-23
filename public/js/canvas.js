const MIN_ZOOM = 0.15;
const MAX_ZOOM = 5.0;

export class WhiteboardCanvas {
  /**
   * @param {{
   *   canvas: HTMLCanvasElement,
   *   container: HTMLElement,
   *   textEditor: HTMLTextAreaElement,
   *   state: import('./state.js').BoardState,
   *   onCommitElement: (elementProps: object) => void,
   *   onCursorMove: (x: number, y: number, visible: boolean) => void,
   *   onPreviewChange: (elementProps: object | null) => void,
   *   onViewportChange?: (zoom: number, panX: number, panY: number) => void
   * }} options
   */
  constructor({
    canvas,
    container,
    textEditor,
    state,
    onCommitElement,
    onCursorMove,
    onPreviewChange,
    onViewportChange = () => {}
  }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.container = container;
    this.textEditor = textEditor;
    this.state = state;

    this.onCommitElement = onCommitElement;
    this.onCursorMove = onCursorMove;
    this.onPreviewChange = onPreviewChange;
    this.onViewportChange = onViewportChange;

    // Viewport transform: screen = world * zoom + pan
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;

    // Current tool & style
    this.tool = 'freehand'; // 'freehand' | 'rect' | 'arrow' | 'text' | 'pan'
    this.color = '#1e293b';
    this.strokeWidth = 3;

    // Interaction state
    this.isPanning = false;
    this.spacePressed = false;
    this.panStartScreen = { x: 0, y: 0 };
    this.panOrigin = { x: 0, y: 0 };

    this.isDrawing = false;
    this.activePointerId = null;
    this.draftElement = null;
    this.dragStartWorld = { x: 0, y: 0 };

    // Active inline text editing state
    this.editingTextWorld = null;
    this._isCommittingText = false;

    // Remote presence
    /** @type {Map<string, object>} */
    this.remotePeers = new Map();
    /** @type {Map<string, { x: number, y: number }>} */
    this.renderedCursors = new Map();
    /** @type {Map<string, object>} */
    this.remotePreviews = new Map();

    this._rafId = null;
    this._needsRender = true;

    this._initEvents();
    this._resize();
    this._startRenderLoop();

    this.state.onChange(() => {
      this.requestRender();
    });
  }

  setTool(tool) {
    if (this.editingTextWorld) {
      this._commitTextEditor();
    }
    this.tool = tool;
    this._updateCursorStyle();
  }

  setColor(color) {
    this.color = color;
    if (this.editingTextWorld) {
      this.textEditor.style.color = color;
    }
  }

  setStrokeWidth(width) {
    this.strokeWidth = Number(width) || 3;
    if (this.editingTextWorld) {
      this._syncTextEditorPosition();
    }
  }

  setRemotePeers(peersMap) {
    this.remotePeers = peersMap;
    for (const id of this.renderedCursors.keys()) {
      const peer = peersMap.get(id);
      if (!peer || !peer.cursor || !peer.cursor.visible) {
        this.renderedCursors.delete(id);
      }
    }
    this.requestRender();
  }

  setRemotePreviews(previewsMap) {
    this.remotePreviews = previewsMap;
    this.requestRender();
  }

  zoomBy(factor, screenCenterX = null, screenCenterY = null) {
    const rect = this.canvas.getBoundingClientRect();
    const cx = screenCenterX !== null ? screenCenterX : rect.width / 2;
    const cy = screenCenterY !== null ? screenCenterY : rect.height / 2;

    const prevZoom = this.zoom;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prevZoom * factor));
    if (nextZoom === prevZoom) return;

    // Keep world coordinate under (cx, cy) fixed
    const worldX = (cx - this.panX) / prevZoom;
    const worldY = (cy - this.panY) / prevZoom;

    this.zoom = nextZoom;
    this.panX = cx - worldX * nextZoom;
    this.panY = cy - worldY * nextZoom;

    if (this.editingTextWorld) {
      this._syncTextEditorPosition();
    }

    this.onViewportChange(this.zoom, this.panX, this.panY);
    this.requestRender();
  }

  resetView() {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    if (this.editingTextWorld) {
      this._syncTextEditorPosition();
    }
    this.onViewportChange(this.zoom, this.panX, this.panY);
    this.requestRender();
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.panX) / this.zoom,
      y: (sy - this.panY) / this.zoom
    };
  }

  worldToScreen(wx, wy) {
    return {
      x: wx * this.zoom + this.panX,
      y: wy * this.zoom + this.panY
    };
  }

  requestRender() {
    this._needsRender = true;
  }

  _getFontSize() {
    // Map strokeWidth (2..12) to readable font size (16..40)
    return Math.round(12 + this.strokeWidth * 2.5);
  }

  _updateCursorStyle() {
    if (this.isPanning) {
      this.canvas.style.cursor = 'grabbing';
    } else if (this.spacePressed || this.tool === 'pan') {
      this.canvas.style.cursor = 'grab';
    } else if (this.tool === 'text') {
      this.canvas.style.cursor = 'text';
    } else {
      this.canvas.style.cursor = 'crosshair';
    }
  }

  _initEvents() {
    const resizeObserver = new ResizeObserver(() => this._resize());
    resizeObserver.observe(this.container);

    // Prevent context menu on middle/right click drag
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Wheel zoom & trackpad pan
    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        // Horizontal delta or Shift+wheel -> pan; pinch (ctrlKey) or vertical mouse wheel -> zoom
        if (!e.ctrlKey && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))) {
          const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
          const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY;
          this.panX -= dx;
          this.panY -= dy;
          if (this.editingTextWorld) this._syncTextEditorPosition();
          this.onViewportChange(this.zoom, this.panX, this.panY);
          this.requestRender();
          return;
        }

        const intensity = e.ctrlKey ? 0.01 : 0.0018;
        const factor = Math.exp(-e.deltaY * intensity);
        this.zoomBy(factor, sx, sy);
      },
      { passive: false }
    );

    // Spacebar temporary pan mode
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && document.activeElement !== this.textEditor && document.activeElement?.tagName !== 'INPUT') {
        if (!this.spacePressed) {
          this.spacePressed = true;
          this._updateCursorStyle();
        }
        e.preventDefault();
      } else if (e.key === 'Escape' && this.isDrawing) {
        this._cancelDrawing();
      }
    });

    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.spacePressed = false;
        this._updateCursorStyle();
      }
    });

    // Pointer interactions
    this.canvas.addEventListener('pointerdown', (e) => this._onPointerDown(e));
    this.canvas.addEventListener('pointermove', (e) => this._onPointerMove(e));
    this.canvas.addEventListener('pointerup', (e) => this._onPointerUp(e));
    this.canvas.addEventListener('pointercancel', (e) => this._onPointerUp(e));
    this.canvas.addEventListener('pointerleave', () => {
      if (!this.isDrawing && !this.isPanning) {
        this.onCursorMove(0, 0, false);
      }
    });

    // Inline text editor events
    this.textEditor.addEventListener('input', () => {
      this._autoSizeTextEditor();
    });

    this.textEditor.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this._commitTextEditor();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this._closeTextEditor();
      }
    });

    this.textEditor.addEventListener('blur', () => {
      if (this.editingTextWorld && !this._isCommittingText) {
        this._commitTextEditor();
      }
    });
  }

  _onPointerDown(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = this.screenToWorld(sx, sy);

    // If text editor is currently open, commit existing text first
    if (this.editingTextWorld) {
      this._commitTextEditor();
      if (this.tool === 'text') {
        return;
      }
    }

    // Middle button (1), pan tool, or Space + left button -> Pan
    if (e.button === 1 || (e.button === 0 && (this.tool === 'pan' || this.spacePressed))) {
      this.isPanning = true;
      this.activePointerId = e.pointerId;
      this.panStartScreen = { x: e.clientX, y: e.clientY };
      this.panOrigin = { x: this.panX, y: this.panY };
      this.canvas.setPointerCapture(e.pointerId);
      this._updateCursorStyle();
      return;
    }

    if (e.button !== 0) return;

    if (this.tool === 'text') {
      e.preventDefault();
      this._openTextEditor(world.x, world.y);
      return;
    }

    this.isDrawing = true;
    this.activePointerId = e.pointerId;
    this.dragStartWorld = world;
    this.canvas.setPointerCapture(e.pointerId);

    if (this.tool === 'freehand') {
      this.draftElement = {
        type: 'freehand',
        color: this.color,
        strokeWidth: this.strokeWidth,
        points: [[world.x, world.y]]
      };
    } else if (this.tool === 'rect') {
      this.draftElement = {
        type: 'rect',
        color: this.color,
        strokeWidth: this.strokeWidth,
        x: world.x,
        y: world.y,
        w: 0,
        h: 0
      };
    } else if (this.tool === 'arrow') {
      this.draftElement = {
        type: 'arrow',
        color: this.color,
        strokeWidth: this.strokeWidth,
        x1: world.x,
        y1: world.y,
        x2: world.x,
        y2: world.y
      };
    }

    if (this.draftElement) {
      this.onPreviewChange(this.draftElement);
      this.requestRender();
    }
  }

  _onPointerMove(e) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = this.screenToWorld(sx, sy);

    // Always broadcast cursor position in world coordinates
    this.onCursorMove(world.x, world.y, true);

    if (this.isPanning && e.pointerId === this.activePointerId) {
      const dx = e.clientX - this.panStartScreen.x;
      const dy = e.clientY - this.panStartScreen.y;
      this.panX = this.panOrigin.x + dx;
      this.panY = this.panOrigin.y + dy;
      if (this.editingTextWorld) {
        this._syncTextEditorPosition();
      }
      this.onViewportChange(this.zoom, this.panX, this.panY);
      this.requestRender();
      return;
    }

    if (!this.isDrawing || e.pointerId !== this.activePointerId || !this.draftElement) {
      return;
    }

    if (this.draftElement.type === 'freehand') {
      const pts = this.draftElement.points;
      const last = pts[pts.length - 1];
      const dist = Math.hypot(world.x - last[0], world.y - last[1]);
      if (dist >= 1.5 / this.zoom) {
        pts.push([world.x, world.y]);
      }
    } else if (this.draftElement.type === 'rect') {
      let dx = world.x - this.dragStartWorld.x;
      let dy = world.y - this.dragStartWorld.y;
      if (e.shiftKey) {
        const size = Math.max(Math.abs(dx), Math.abs(dy));
        dx = Math.sign(dx || 1) * size;
        dy = Math.sign(dy || 1) * size;
      }
      this.draftElement.x = dx >= 0 ? this.dragStartWorld.x : this.dragStartWorld.x + dx;
      this.draftElement.y = dy >= 0 ? this.dragStartWorld.y : this.dragStartWorld.y + dy;
      this.draftElement.w = Math.abs(dx);
      this.draftElement.h = Math.abs(dy);
    } else if (this.draftElement.type === 'arrow') {
      let x2 = world.x;
      let y2 = world.y;
      if (e.shiftKey) {
        const dx = x2 - this.dragStartWorld.x;
        const dy = y2 - this.dragStartWorld.y;
        const len = Math.hypot(dx, dy);
        const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        x2 = this.dragStartWorld.x + Math.cos(snappedAngle) * len;
        y2 = this.dragStartWorld.y + Math.sin(snappedAngle) * len;
      }
      this.draftElement.x2 = x2;
      this.draftElement.y2 = y2;
    }

    this.onPreviewChange(this.draftElement);
    this.requestRender();
  }

  _onPointerUp(e) {
    if (this.isPanning && e.pointerId === this.activePointerId) {
      this.isPanning = false;
      this.activePointerId = null;
      this._updateCursorStyle();
      return;
    }

    if (!this.isDrawing || e.pointerId !== this.activePointerId) {
      return;
    }

    const finished = this.draftElement;
    this.isDrawing = false;
    this.activePointerId = null;
    this.draftElement = null;
    this.onPreviewChange(null);

    if (finished && this._isNonTrivialElement(finished)) {
      this.onCommitElement(finished);
    }
    this.requestRender();
  }

  _cancelDrawing() {
    this.isDrawing = false;
    this.activePointerId = null;
    this.draftElement = null;
    this.onPreviewChange(null);
    this.requestRender();
  }

  _isNonTrivialElement(el) {
    if (el.type === 'freehand') {
      return el.points.length >= 1;
    }
    if (el.type === 'rect') {
      return el.w >= 2 || el.h >= 2;
    }
    if (el.type === 'arrow') {
      return Math.hypot(el.x2 - el.x1, el.y2 - el.y1) >= 3;
    }
    return true;
  }

  _openTextEditor(worldX, worldY) {
    this.editingTextWorld = {
      x: worldX,
      y: worldY,
      fontSize: this._getFontSize()
    };
    this.textEditor.value = '';
    this.textEditor.style.display = 'block';
    this.textEditor.style.color = this.color;
    this._syncTextEditorPosition();
    this._autoSizeTextEditor();
    setTimeout(() => {
      this.textEditor.focus();
    }, 0);
  }

  _syncTextEditorPosition() {
    if (!this.editingTextWorld) return;
    const screen = this.worldToScreen(this.editingTextWorld.x, this.editingTextWorld.y);
    const scaledFont = this.editingTextWorld.fontSize * this.zoom;
    this.textEditor.style.left = `${screen.x}px`;
    this.textEditor.style.top = `${screen.y}px`;
    this.textEditor.style.fontSize = `${scaledFont}px`;
    this.textEditor.style.lineHeight = `${scaledFont * 1.25}px`;
    this._autoSizeTextEditor();
  }

  _autoSizeTextEditor() {
    this.textEditor.style.width = '20px';
    this.textEditor.style.height = 'auto';
    const nextWidth = Math.max(120, this.textEditor.scrollWidth + 16);
    const nextHeight = Math.max(32, this.textEditor.scrollHeight + 4);
    this.textEditor.style.width = `${nextWidth}px`;
    this.textEditor.style.height = `${nextHeight}px`;
  }

  _commitTextEditor() {
    if (!this.editingTextWorld || this._isCommittingText) return;
    this._isCommittingText = true;
    const text = this.textEditor.value;
    const { x, y, fontSize } = this.editingTextWorld;
    this._closeTextEditor();
    this._isCommittingText = false;

    if (text && text.trim().length > 0) {
      this.onCommitElement({
        type: 'text',
        x,
        y,
        text: text.replace(/\r\n/g, '\n'),
        fontSize,
        color: this.color,
        strokeWidth: this.strokeWidth
      });
    }
  }

  _closeTextEditor() {
    this.editingTextWorld = null;
    this.textEditor.value = '';
    this.textEditor.style.display = 'none';
  }

  _resize() {
    const rect = this.container.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    this.canvas.style.width = `${rect.width}px`;
    this.canvas.style.height = `${rect.height}px`;
    this.requestRender();
  }

  _startRenderLoop() {
    const tick = () => {
      const animatingCursors = this._stepCursorInterpolation();
      if (this._needsRender || animatingCursors) {
        this._needsRender = false;
        this._render();
      }
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _stepCursorInterpolation() {
    let stillMoving = false;
    for (const [id, peer] of this.remotePeers.entries()) {
      if (!peer.cursor || !peer.cursor.visible) continue;
      const targetX = peer.cursor.x;
      const targetY = peer.cursor.y;
      const current = this.renderedCursors.get(id);

      if (!current) {
        this.renderedCursors.set(id, { x: targetX, y: targetY });
        stillMoving = true;
      } else {
        const dx = targetX - current.x;
        const dy = targetY - current.y;
        if (Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05) {
          current.x += dx * 0.35;
          current.y += dy * 0.35;
          stillMoving = true;
        } else {
          current.x = targetX;
          current.y = targetY;
        }
      }
    }
    return stillMoving;
  }

  _render() {
    const dpr = window.devicePixelRatio || 1;
    const width = this.canvas.width / dpr;
    const height = this.canvas.height / dpr;
    const ctx = this.ctx;

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. Clear background
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, width, height);

    // 2. Draw subtle infinite world dot-grid
    this._drawGrid(ctx, width, height);

    // 3. Apply world viewport transform
    ctx.save();
    ctx.translate(this.panX, this.panY);
    ctx.scale(this.zoom, this.zoom);

    // 4. Draw committed + local pending visible elements
    const elements = this.state.getVisibleElements();
    for (const el of elements) {
      this._drawElement(ctx, el, 1);
    }

    // 5. Draw remote peers' live drawing previews
    for (const previewEl of this.remotePreviews.values()) {
      this._drawElement(ctx, previewEl, 0.7);
    }

    // 6. Draw local active draft element
    if (this.draftElement) {
      this._drawElement(ctx, this.draftElement, 1);
    }

    ctx.restore();

    // 7. Draw remote cursors in screen space (constant crisp size, world-anchored position)
    this._drawRemoteCursors(ctx);

    ctx.restore();
  }

  _drawGrid(ctx, width, height) {
    let step = 24;
    while (step * this.zoom < 16) {
      step *= 4;
    }
    const screenStep = step * this.zoom;
    const offsetX = ((this.panX % screenStep) + screenStep) % screenStep;
    const offsetY = ((this.panY % screenStep) + screenStep) % screenStep;

    ctx.fillStyle = '#cbd5e1';
    const dotSize = 1.5;

    for (let x = offsetX; x < width; x += screenStep) {
      for (let y = offsetY; y < height; y += screenStep) {
        ctx.fillRect(x - dotSize / 2, y - dotSize / 2, dotSize, dotSize);
      }
    }
  }

  _drawElement(ctx, el, alpha = 1) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = el.color || '#1e293b';
    ctx.fillStyle = el.color || '#1e293b';
    ctx.lineWidth = el.strokeWidth || 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    switch (el.type) {
      case 'freehand': {
        const pts = el.points;
        if (!pts || pts.length === 0) break;
        if (pts.length === 1) {
          ctx.beginPath();
          ctx.arc(pts[0][0], pts[0][1], (el.strokeWidth || 3) / 2, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (pts[i][0] + pts[i + 1][0]) / 2;
          const midY = (pts[i][1] + pts[i + 1][1]) / 2;
          ctx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last[0], last[1]);
        ctx.stroke();
        break;
      }

      case 'rect': {
        ctx.beginPath();
        ctx.rect(el.x, el.y, el.w, el.h);
        if (el.fill && el.fill !== 'transparent') {
          ctx.fillStyle = el.fill;
          ctx.fill();
        }
        ctx.stroke();
        break;
      }

      case 'arrow': {
        const { x1, y1, x2, y2 } = el;
        const dx = x2 - x1;
        const dy = y2 - y1;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) break;

        const angle = Math.atan2(dy, dx);
        const sw = el.strokeWidth || 3;
        const headLen = Math.min(len * 0.55, Math.max(12, sw * 3.8));
        const headAngle = Math.PI / 6;

        // Shaft
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();

        // Arrowhead wings
        ctx.beginPath();
        ctx.moveTo(
          x2 - headLen * Math.cos(angle - headAngle),
          y2 - headLen * Math.sin(angle - headAngle)
        );
        ctx.lineTo(x2, y2);
        ctx.lineTo(
          x2 - headLen * Math.cos(angle + headAngle),
          y2 - headLen * Math.sin(angle + headAngle)
        );
        ctx.stroke();
        break;
      }

      case 'text': {
        const fontSize = el.fontSize || 20;
        ctx.font = `500 ${fontSize}px 'Inter', system-ui, -apple-system, sans-serif`;
        ctx.textBaseline = 'top';
        const lines = String(el.text || '').split('\n');
        const lineHeight = fontSize * 1.25;
        for (let i = 0; i < lines.length; i++) {
          ctx.fillText(lines[i], el.x, el.y + i * lineHeight);
        }
        break;
      }

      default:
        break;
    }

    ctx.restore();
  }

  _drawRemoteCursors(ctx) {
    for (const [id, peer] of this.remotePeers.entries()) {
      if (!peer.cursor || !peer.cursor.visible) continue;
      const pos = this.renderedCursors.get(id) || peer.cursor;
      const screen = this.worldToScreen(pos.x, pos.y);
      const color = peer.color || '#2563eb';
      const name = peer.name || 'Invitado';

      ctx.save();
      ctx.translate(screen.x, screen.y);

      // Drop shadow for cursor pointer
      ctx.shadowColor = 'rgba(15, 23, 42, 0.22)';
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;

      // Pointer arrow path
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 16);
      ctx.lineTo(4.4, 12.2);
      ctx.lineTo(8.2, 18.5);
      ctx.lineTo(10.8, 17.2);
      ctx.lineTo(7.1, 11.0);
      ctx.lineTo(12.4, 11.0);
      ctx.closePath();

      ctx.fillStyle = color;
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();

      // Name pill badge
      ctx.font = `600 12px 'Inter', system-ui, -apple-system, sans-serif`;
      const textWidth = ctx.measureText(name).width;
      const padX = 8;
      const badgeW = textWidth + padX * 2;
      const badgeH = 22;
      const badgeX = 12;
      const badgeY = 14;

      ctx.shadowColor = 'rgba(15, 23, 42, 0.16)';
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;

      ctx.fillStyle = color;
      roundRect(ctx, badgeX, badgeY, badgeW, badgeH, 11);
      ctx.fill();

      ctx.shadowColor = 'transparent';
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(name, badgeX + padX, badgeY + badgeH / 2 + 0.5);

      ctx.restore();
    }
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
