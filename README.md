# Pizarra Colaborativa (Canvas + WebSocket)

Pizarra colaborativa en tiempo real construida con **HTML5 Canvas** (sin frameworks) y un servidor **Node.js + WebSocket (`ws`)** con historial persistente, sincronización incremental y deshacer/rehacer local por usuario.

## Inicio rápido

```bash
npm install
npm start
```

Abre `http://localhost:3000` en **dos o más pestañas** del navegador (cada pestaña genera su propia identidad de sesión `clientId`, nombre y color para probar la colaboración de inmediato).

Para ejecutar las pruebas automatizadas:

```bash
npm test
```

## Funcionalidades

### Frontend (`public/`)
- **Herramientas de dibujo**:
  - **Mano alzada** (`1` o `P`): trazos suavizados con curvas cuadráticas.
  - **Rectángulos** (`2` o `R`): arrastre libre o cuadrado perfecto manteniendo `Shift`.
  - **Flechas** (`3` o `A`): punta proporcional al grosor; ángulos de 45° manteniendo `Shift`.
  - **Texto** (`4` o `T`): edición directa sobre el lienzo (`Enter` confirma, `Shift+Enter` salto de línea, `Esc` cancela).
- **Zoom y paneo**:
  - **Zoom**: rueda del ratón o pellizco centrado en el cursor (`15%` – `500%`), botones `− / 100% / +` o teclas `+`, `-`, `0`.
  - **Paneo**: herramienta Mano (`5` o `H`), mantener `Espacio + arrastrar`, o arrastrar con el botón central del ratón.
- **Cursores remotos y previsualización en vivo**:
  - Muestra los cursores de los demás usuarios anclados en coordenadas del lienzo con su **nombre y color** (editables desde la esquina superior derecha), además de previsualizar los trazos mientras los dibujan.
- **Simulador de desconexión/reconexión**:
  - Botón **Desconectar / Reconectar** en la barra superior izquierda para probar caídas de red, dibujo offline y sincronización incremental.

### Backend y Protocolo (`server/`)
- **Identidad y secuencia por operación**:
  - Cada operación generada por un cliente incluye `clientId` y `clientSeq` (secuencia monótona por cliente, usada también para deduplicación idempotente `clientId:clientSeq`).
  - El servidor asigna un número de secuencia global monótono `seq` (`1, 2, 3...`) y persiste el historial en `data/history.json`.
- **Reconexión incremental**:
  - Al conectarse o reconectarse (o si detecta un salto en `seq`), el cliente envía `{ type: "sync_request", sinceSeq: lastSeq }`.
  - El servidor responde con `{ type: "sync_response", ops }` enviando **únicamente** las operaciones con `seq > lastSeq`, tras lo cual el cliente envía cualquier operación creada mientras estuvo sin conexión.
- **Undo / Redo local sin afectar a otros (`Ctrl+Z` / `Ctrl+Y`)**:
  - Cada cliente mantiene sus pilas `undoStack` y `redoStack` filtradas exclusivamente sobre sus propios elementos (`op.clientId === myClientId`).
  - Deshacer o rehacer emite una nueva operación (`kind: "undo"` o `"redo"`, apuntando a `targetId`) con su propio `clientId` y `clientSeq`, y el servidor valida la autoría del elemento objetivo para impedir que un cliente deshaga trazos ajenos.
