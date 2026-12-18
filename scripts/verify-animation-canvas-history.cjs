const { canvasClientPoint: point, ensureCanvasGestureScale, setInspectorScalePercent } = require('./lib/verification-canvas.cjs');
const { closeCurrentProject } = require('./lib/verification-menus.cjs');
const { app, ipcMain } = require('electron');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { deflateSync } = require('node:zlib');
const { createMainWindow } = require('../dist-electron/main/windows/main-window.js');
const { AssetCanvasImageService } = require('../dist-electron/main/services/AssetCanvasImageService.js');
const { ProjectService } = require('../dist-electron/main/services/ProjectService.js');
const { IPC_CHANNELS } = require('../dist-electron/shared/ipc/channels.js');
const { migrateProject } = require('../dist-electron/domain/migrations/index.js');

const root = process.env.PANDA_STAGE_ISSUE871_ROOT ?? 'D:\\PandaStage-Acceptance\\issue871-am03-fix';
const evidence = path.join(root, 'am03-electron');
const userData = path.join(root, 'electron-user-data');
const projectRoot = path.join(root, 'projects', 'issue871-electron-' + process.pid + '-' + Date.now() + '.pandastage');
const resultPath = path.join(evidence, 'results.json');
const example = require('../demo-project/project-v1.example.json');
const fallbackPng = readFileSync(path.join(__dirname, '..', 'public/probe/panda-character.png'));
const ids = {
  project: '87100000-0000-4000-8000-000000000001',
  animation: '87100000-0000-4000-8000-000000000002',
  frames: [
    '87100000-0000-4000-8000-000000000011',
    '87100000-0000-4000-8000-000000000012',
    '87100000-0000-4000-8000-000000000013',
  ],
};
const colors = [[230, 45, 60], [35, 180, 95], [40, 110, 230]];
const sizes = [{ width: 200, height: 200 }, { width: 160, height: 180 }, { width: 180, height: 160 }];
const offsets = sizes.map((size) => ({ x: (400 - size.width) / 2, y: (400 - size.height) / 2 }));
const bytesByAsset = new Map();
const registeredChannels = [];
const canvasImageReadEvidence = [];
const projectOpenEvidence = [];
const projectSaveEvidence = [];
let fixture;
let savedProject = null;
let blockedAssetId = null;
let releaseBlockedAssetRead = null;
const blockedAssetReadWaiters = [];

app.on('window-all-closed', () => {});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, bytes) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([typeBuffer, bytes]);
  const size = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length, 0);
  checksum.writeUInt32BE(crc32(payload), 0);
  return Buffer.concat([size, payload, checksum]);
}

function solidPng(width, height, color) {
  const row = Buffer.alloc(width * 4 + 1);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 4] = color[0];
    row[2 + x * 4] = color[1];
    row[3 + x * 4] = color[2];
    row[4 + x * 4] = 255;
  }
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y += 1) row.copy(raw, y * row.length);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeFixture(projectId = ids.project) {
  const frames = colors.map((color, index) => {
    const size = sizes[index];
    const bytes = solidPng(size.width, size.height, color);
    bytesByAsset.set(ids.frames[index], bytes);
    writeFileSync(path.join(evidence, 'frame-' + index + '.png'), bytes);
    return {
      ordinal: index,
      sourceFrameIndex: index,
      assetId: ids.frames[index],
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sourceViewport: { x: 100 + offsets[index].x, y: 100 + offsets[index].y, width: size.width, height: size.height },
      offset: offsets[index],
      startMs: index * 40,
      durationMs: 40,
      createdBySequenceImport: true,
    };
  });
  const animation = {
    id: ids.animation,
    name: 'Issue 871 synthetic animation',
    source: {
      basename: 'issue871-synthetic.fla',
      sha256: 'b'.repeat(64),
      renderTargetId: 'issue871-target',
      targetKind: 'graphic-symbol',
      targetName: 'Issue 871 synthetic animation',
      startFrameIndex: 0,
      endFrameIndex: 2,
      sourceFps: 25,
      canvas: { width: 400, height: 400 },
      documentCanvas: { width: 400, height: 400 },
      anchor: { x: 100, y: 100 },
    },
    durationMs: 120,
    frames,
  };
  const base = migrateProject({
    ...example,
    id: projectId,
    name: 'Issue 871 AM-03 Electron Evidence',
  });
  const fallbackDimensions = {
    width: fallbackPng.readUInt32BE(16),
    height: fallbackPng.readUInt32BE(20),
  };
  const fallbackSha256 = createHash('sha256').update(fallbackPng).digest('hex');
  const baseAssets = base.assets.map((asset) => {
    if (asset.kind !== 'image') return asset;
    const assetPath = path.join(projectRoot, asset.relativePath);
    mkdirSync(path.dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, fallbackPng);
    bytesByAsset.set(asset.id, fallbackPng);
    return {
      ...asset,
      mimeType: 'image/png',
      width: fallbackDimensions.width,
      height: fallbackDimensions.height,
      sha256: fallbackSha256,
    };
  });
  for (const frame of frames) {
    const assetPath = path.join(projectRoot, 'assets', 'issue871-frame-' + frame.ordinal + '.png');
    mkdirSync(path.dirname(assetPath), { recursive: true });
    writeFileSync(assetPath, bytesByAsset.get(frame.assetId));
  }
  return migrateProject({
    ...base,
    assets: [
      ...baseAssets,
      ...frames.map((frame, index) => ({
        id: frame.assetId,
        kind: 'image',
        name: 'Issue 871 frame ' + index,
        relativePath: 'assets/issue871-frame-' + index + '.png',
        mimeType: 'image/png',
        width: frame.sourceViewport.width,
        height: frame.sourceViewport.height,
        sha256: frame.sha256,
        usage: 'uncategorized',
        keywords: ['issue871', 'synthetic'],
      })),
    ],
    animations: [animation],
    shots: base.shots.map((shot) => ({
      ...shot,
      timelineEvents: [],
      backgroundLayerId: shot.layers[0].id,
      layers: shot.layers.map((layer) => ({
        ...layer,
        locked: false,
        flipX: false,
      })),
    })),
  });
}
function register(channel, handler) {
  ipcMain.handle(channel, handler);
  registeredChannels.push(channel);
}

function mockIpc(projectService) {
  const canvasImageService = new AssetCanvasImageService({
    getCurrentProjectSnapshot: (requestedRoot) => requestedRoot === projectRoot
      ? { project: savedProject ?? fixture }
      : null,
  });
  register(IPC_CHANNELS.PROJECT_CHOOSE_DIRECTORY, () => ({ ok: true, status: 'selected', projectRoot }));
  register(IPC_CHANNELS.PROJECT_OPEN, async (_event, request) => {
    if (request.projectRoot !== projectRoot) {
      return { ok: false, error: { code: 'PROJECT_NOT_FOUND', message: 'Synthetic fixture missing.', projectRoot: request.projectRoot } };
    }
    const document = await projectService.open(projectRoot);
    savedProject = document.project;
    projectOpenEvidence.push({ projectId: document.project.id, sourceVersion: document.sourceVersion });
    return { ok: true, value: document };
  });
  register(IPC_CHANNELS.PROJECT_SAVE, async (_event, request) => {
    assert(request.projectRoot === projectRoot, 'Unexpected project root in save request.');
    const document = await projectService.save(request.projectRoot, request.project, request.revision);
    savedProject = document.project;
    const animationLayer = document.project.shots.flatMap((shot) => shot.layers)
      .find((layer) => layer.source.kind === 'animation' && layer.source.animationId === ids.animation);
    projectSaveEvidence.push({
      revision: request.revision,
      projectId: document.project.id,
      layer: animationLayer ? {
        id: animationLayer.id,
        x: animationLayer.x,
        y: animationLayer.y,
        scaleX: animationLayer.scaleX,
        scaleY: animationLayer.scaleY,
      } : null,
    });
    return { ok: true, value: document };
  });
  register(IPC_CHANNELS.PROJECT_CONFIRM_SWITCH, () => ({ outcome: 'saved' }));
  register(IPC_CHANNELS.RECENT_PROJECTS_LIST, () => ({ ok: true, entries: [] }));
  register(IPC_CHANNELS.RECENT_PROJECTS_OPEN, async (_event, request) => {
    if (request.projectRoot !== projectRoot) {
      return { ok: false, error: { code: 'RECENT_PROJECT_NOT_FOUND', message: 'Synthetic fixture missing.', projectRoot: request.projectRoot } };
    }
    const document = await projectService.open(projectRoot);
    savedProject = document.project;
    projectOpenEvidence.push({ projectId: document.project.id, sourceVersion: document.sourceVersion });
    return { ok: true, document };
  });
  register(IPC_CHANNELS.AUTOSAVE_TRACK, () => ({ ok: true }));
  register(IPC_CHANNELS.AUTOSAVE_UPDATE, () => ({ ok: true }));
  register(IPC_CHANNELS.AUTOSAVE_STOP, () => ({ ok: true }));
  register(IPC_CHANNELS.RECOVERY_DETECT, () => ({ ok: true, candidate: null }));
  register(IPC_CHANNELS.RECOVERY_IGNORE, () => ({ ok: true, retained: true }));
  register(IPC_CHANNELS.ASSET_THUMBNAIL_READ, (_event, request) => {
    const bytes = bytesByAsset.get(request.assetId) ?? fallbackPng;
    return { ok: true, status: 'ready', assetId: request.assetId, dataUrl: 'data:image/png;base64,' + bytes.toString('base64') };
  });
  register(IPC_CHANNELS.ASSET_CANVAS_IMAGE_READ, async (_event, request) => {
    const response = await canvasImageService.read(request);
    canvasImageReadEvidence.push({
      assetId: request.assetId,
      sha256: request.sha256,
      status: response.ok ? response.status : response.error.code,
      byteLength: response.ok ? response.byteLength : null,
    });
    if (response.ok && response.assetId === blockedAssetId) {
      return new Promise((resolve) => {
        blockedAssetReadWaiters.push(() => resolve(response));
        releaseBlockedAssetRead = () => {
          blockedAssetId = null;
          const waiters = blockedAssetReadWaiters.splice(0);
          waiters.forEach((release) => release());
          releaseBlockedAssetRead = null;
        };
      });
    }
    return response;
  });
}

function waitScript(expression, message, timeout = 20000) {
  return '(async () => { const end = Date.now() + ' + timeout + '; while (Date.now() < end) {' +
    'try { if (' + expression + ') return true; } catch {} await new Promise((r) => setTimeout(r, 40)); }' +
    'throw new Error(' + JSON.stringify(message) + '); })()';
}

async function waitFor(window, expression, message, timeout) {
  await window.webContents.executeJavaScript(waitScript(expression, message, timeout));
}

async function click(window, selector) {
  const p = await window.webContents.executeJavaScript(
    '(() => { const e = document.querySelector(' + JSON.stringify(selector) + ');' +
    'if (!(e instanceof HTMLElement)) throw new Error("Missing target: " + ' + JSON.stringify(selector) + ');' +
    'e.scrollIntoView({ block: "center", inline: "center" }); const r=e.getBoundingClientRect();' +
    'return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+r.height/2)}; })()',
  );
  window.webContents.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
  window.webContents.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  window.webContents.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 150));
}

async function openProject(window) {
  await waitFor(window, 'document.querySelector(\'[data-testid="project-center-screen"] [data-testid="open-project"]\')',
    'Project Center did not appear.');
  await window.webContents.executeJavaScript(
    'document.querySelector(\'[data-testid="project-center-screen"] [data-testid="open-project"]\')?.click()',
  );
  await waitFor(window, 'document.querySelector(\'.editor-shell\')?.dataset.editorPage === "editor" && document.querySelector(\'[data-testid="project-canvas-stage"]\')',
    'Project did not open in Editor.');
  await waitFor(window, 'document.querySelector(\'[data-testid="project-canvas-stage"]\')?.dataset.backgroundReady === "true"',
    'Project background did not load.');
}

async function pointerDrag(window, from, to, steps = 6) {
  window.show();
  window.focus();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y });
  window.webContents.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  for (let i = 1; i <= steps; i += 1) {
    window.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(from.x + (to.x - from.x) * i / steps),
      y: Math.round(from.y + (to.y - from.y) * i / steps),
    });
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  window.webContents.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 250));
}

async function browserDrag(window, from, to, steps = 12) {
  const debuggerApi = window.webContents.debugger;
  let attachedHere = false;
  window.show();
  window.focus();
  window.webContents.focus();
  if (!debuggerApi.isAttached()) {
    debuggerApi.attach('1.3');
    attachedHere = true;
  }
  try {
    await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: from.x,
      y: from.y,
      buttons: 0,
    });
    await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: from.x,
      y: from.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    for (let i = 1; i <= steps; i += 1) {
      await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(from.x + (to.x - from.x) * i / steps),
        y: Math.round(from.y + (to.y - from.y) * i / steps),
        button: 'left',
        buttons: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 35));
    }
    await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: to.x,
      y: to.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  } finally {
    if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
}

async function seek(window, timeMs) {
  const p = await window.webContents.executeJavaScript(
    '(() => { const t=document.querySelector(\'[data-testid="timeline-ruler-track"]\');' +
    'const c=document.querySelector(\'[data-testid="timeline-timecode"]\');' +
    'const ruler=document.querySelector(\'[data-testid="timeline-ruler"]\');' +
    'const r=t.getBoundingClientRect(); const rr=ruler.getBoundingClientRect();' +
    'const lane=Number(document.querySelector(\'[data-testid="timeline-dock"]\').dataset.laneLabelWidth||0);const x=Math.round(r.left+lane+(r.width-lane)*' + timeMs + '/Number(c.dataset.duration));' +
    'const y=Math.round(rr.top+rr.height/2); const hit=document.elementFromPoint(x,y);' +
    'return {x,y,duration:c.dataset.duration,rect:{left:r.left,width:r.width,height:r.height},ruler:{top:rr.top,height:rr.height},hit:String(hit?.className||hit?.tagName)}; })()',
  );
  window.show();
  window.focus();
  window.webContents.focus();
  window.webContents.sendInputEvent({ type: 'mouseMove', x: p.x, y: p.y });
  window.webContents.sendInputEvent({ type: 'mouseDown', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  window.webContents.sendInputEvent({ type: 'mouseUp', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const actual = await window.webContents.executeJavaScript(
    'document.querySelector(\'[data-testid="project-canvas-stage"]\')?.dataset.currentTimeMs',
  );
  if (Math.abs(Number(actual) - timeMs) > 22) {
    throw new Error('Timeline seek mismatch: requested=' + timeMs + ', actual=' + actual + ', point=' + JSON.stringify(p));
  }
}
async function state(window) {
  return window.webContents.executeJavaScript(
    '(() => { const s=document.querySelector(\'[data-testid="project-canvas-stage"]\');' +
    'const p=document.querySelector(\'[data-testid="layer-transform-panel"]\');' +
    'const a=JSON.parse(s.dataset.layerJson||"[]").find(x=>x.source?.kind==="animation");' +
    'const e=JSON.parse(s.dataset.evaluatedLayerJson||"[]").find(x=>x.id===a?.id);' +
    'const visualStatus=JSON.parse(s.dataset.visualStatusJson||"[]").find(pair=>pair[0]===a?.id)?.[1]??null;' +
    'return {time:Number(s.dataset.currentTimeMs),selected:s.dataset.selectedLayerId,layer:a,visual:e,visualStatus,' +
    'ready:JSON.parse(s.dataset.targetReadyLayerIds||"[]"),controls:p?{' +
    'selected:p.dataset.selectedLayerId,temporal:p.dataset.temporalInspection,' +
    'xDisabled:p.querySelector(\'[data-testid="layer-transform-x"]\').disabled,' +
    'scaleDisabled:p.querySelector(\'[data-testid="layer-transform-scale"] input\').disabled}:null}; })()',
  );
}

async function historyState(window) {
  return window.webContents.executeJavaScript(
    '(() => { const e=document.querySelector(\'[data-testid="history-controls"]\');' +
    'return e?{undoCount:Number(e.dataset.undoCount),redoCount:Number(e.dataset.redoCount)}:null; })()',
  );
}

async function pixel(window, x, y) {
  return window.webContents.executeJavaScript(
    '(() => { const c=document.querySelector(\'[data-testid="project-canvas-stage"] canvas\');' +
    'const g=c.getContext("2d"); const px=Math.round(' + x + '*c.width/1920); const py=Math.round(' + y + '*c.height/1080);' +
    'return [...g.getImageData(px,py,1,1).data]; })()',
  );
}

async function run() {
  mkdirSync(evidence, { recursive: true });
  mkdirSync(path.dirname(projectRoot), { recursive: true });
  const projectService = new ProjectService();
  const createdDocument = await projectService.create(projectRoot, {
    name: 'Issue 871 AM-03 Electron Evidence',
  });
  fixture = makeFixture(createdDocument.project.id);
  const initialDocument = await projectService.save(projectRoot, fixture, 0);
  savedProject = initialDocument.project;
  const frameManifest = ids.frames.map((assetId, index) => ({
    assetId,
    sha256: createHash('sha256').update(bytesByAsset.get(assetId)).digest('hex'),
    dimensions: sizes[index],
    offset: offsets[index],
    sourceViewport: {
      x: 100 + offsets[index].x,
      y: 100 + offsets[index].y,
      width: sizes[index].width,
      height: sizes[index].height,
    },
  }));
  mockIpc(projectService);
  await app.whenReady();
  for (const [key, folder] of [['userData', userData], ['sessionData', path.join(userData, 'session-data')]]) {
    mkdirSync(folder, { recursive: true });
    try { app.setPath(key, folder); } catch { /* Electron may lock this path after startup. */ }
  }
  const window = await createMainWindow({ show: true });
  window.setSize(1600, 1050);
  window.show();
  window.focus();
  try {
    await openProject(window);
    await waitFor(window, 'document.querySelector(\'[data-testid="timeline-ruler-track"]\')', 'Timeline ruler missing.');
    await waitFor(window,
      `Boolean(document.querySelector('[data-testid="resource-activity-tabs"] [data-activity="assets"]:enabled'))`,
      'Assets activity tab is unavailable.');
    await click(window, '[data-testid="resource-activity-tabs"] [data-activity="assets"]');
    await waitFor(window, 'document.querySelector(\'[data-testid="animation-library-card"][data-animation-id="' + ids.animation + '"]\')',
      'Synthetic animation card missing.');
    await seek(window, 1000);
    const source = await window.webContents.executeJavaScript(
      '(() => { const e=document.querySelector(\'[data-testid="animation-library-card"][data-animation-id="' + ids.animation + '"]\');' +
      'e.scrollIntoView({block:"center",inline:"center"}); const r=e.getBoundingClientRect();' +
      'const x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2),hit=document.elementFromPoint(x,y);' +
      'return {x,y,hitIsCard:hit===e||e.contains(hit),hitTag:hit?.tagName||null,hitClass:String(hit?.className||"")}; })()',
    );
    const target = await point(window, 1300, 700);
    const targetHit = await window.webContents.executeJavaScript(
      '(() => { const e=document.elementFromPoint(' + target.x + ',' + target.y + ');' +
      'const v=e?.closest?.(\'[data-testid="project-canvas-viewport"]\'); const r=v?.getBoundingClientRect();' +
      'return {tag:e?.tagName||null,className:String(e?.className||""),inCanvas:Boolean(v),' +
      'viewport:r?{left:r.left,top:r.top,width:r.width,height:r.height}:null}; })()',
    );
    blockedAssetId = ids.frames[1];
    await window.webContents.executeJavaScript(
      'window.__issue871DragStart=null; window.__issue871Drop=null;' +
      'window.__issue871DnDEvents=[];' +
      'window.__issue871MouseMoves=[];' +
      'document.addEventListener("mousemove",e=>{window.__issue871MouseMoves.push({x:e.clientX,y:e.clientY,buttons:e.buttons,trusted:e.isTrusted});' +
      'if(window.__issue871MouseMoves.length>32)window.__issue871MouseMoves.shift();},true);' +
      'document.addEventListener("dragstart",e=>{const d=e.dataTransfer;' +
      'window.__issue871DragStart={trusted:e.isTrusted,payload:d?.getData("application/x-panda-stage-asset")||"",' +
      'context:d?.getData("application/x-panda-stage-animation-context")||""};},false);' +
      'document.addEventListener("drop",e=>{const d=e.dataTransfer;' +
      'window.__issue871Drop={trusted:e.isTrusted,target:e.target?.closest?.(\'[data-testid="project-canvas-viewport"]\')?"canvas":"other",' +
      'payload:d?.getData("application/x-panda-stage-asset")||"",context:d?.getData("application/x-panda-stage-animation-context")||""};},false);' +
      '["dragstart","dragenter","dragover","drop","dragend"].forEach(type=>document.addEventListener(type,e=>{' +
      'window.__issue871DnDEvents.push({type,trusted:e.isTrusted,target:e.target?.closest?.(\'[data-testid="project-canvas-viewport"]\')?"canvas":"other",' +
      'targetTag:e.target?.tagName||null,targetClass:String(e.target?.className||""),' +
      'types:e.dataTransfer?Array.from(e.dataTransfer.types):[]});},false));',
    );
    await browserDrag(window, source, target, 12);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const dragStart = await window.webContents.executeJavaScript('window.__issue871DragStart');
    const drop = await window.webContents.executeJavaScript('window.__issue871Drop');
    const dndEvents = await window.webContents.executeJavaScript('window.__issue871DnDEvents');
    const mouseMoves = await window.webContents.executeJavaScript('window.__issue871MouseMoves');
    assert(drop !== null, 'Animation drag produced no drop event: ' + JSON.stringify({ source, target, targetHit, dragStart, dndEvents, mouseMoves }));
    assert(dragStart?.trusted === true && drop.trusted === true,
      'Animation drop must use trusted Electron mouse input: ' + JSON.stringify({ dragStart, drop }));
    assert(dndEvents.some((event) => event.type === 'dragover' && event.trusted && event.target === 'canvas'),
      'Trusted dragover did not reach Canvas: ' + JSON.stringify(dndEvents));
    assert(drop.target === 'canvas', 'Drag ended outside canvas: ' + JSON.stringify(drop));
    const payload = JSON.parse(drop.payload || 'null');
    assert(payload?.animationId === ids.animation && JSON.parse(drop.context || 'null')?.animationId === ids.animation &&
      JSON.parse(dragStart.payload || 'null')?.animationId === ids.animation &&
      JSON.parse(dragStart.context || 'null')?.animationId === ids.animation,
      'Drop did not carry the active animation ID and context.');
    await waitFor(window,
      'JSON.parse(document.querySelector(\'[data-testid="project-canvas-stage"]\').dataset.layerJson).some(x=>x.source?.kind==="animation"&&x.source.animationId==="' + ids.animation + '"&&x.startTimeMs===1000)',
      'Drop did not create the animation at 1000ms.');
    let current = await state(window);
    assert(current.layer.startTimeMs === 1000 && current.visual.visible && current.ready.includes(current.layer.id),
      'Animation is not visible and ready at the 1000ms playhead.');
    const layerId = current.layer.id;
    await waitFor(window,
      'document.querySelector(\'[data-testid="project-canvas-stage"]\').dataset.selectedLayerId==="' + layerId + '"',
      'Animation was not selected after drop.');
    await waitFor(window, 'document.querySelector(\'[data-testid="layer-transform-panel"]\')?.dataset.selectedLayerId==="' + layerId + '"',
      'Inspector did not select the dropped animation.');
    current = await state(window);
    assert(current.controls.temporal === 'true' && !current.controls.xDisabled && !current.controls.scaleDisabled,
      'Animation transform controls are not enabled at nonzero time.');

    const frames = [];
    let pendingEvidence = null;
    for (const timeMs of [1000, 1040, 1080]) {
      await seek(window, timeMs);
      if (timeMs === 1040) {
        await waitFor(window,
          '(() => { const s=document.querySelector(\'[data-testid="project-canvas-stage"]\');' +
          'const a=JSON.parse(s.dataset.layerJson||"[]").find(x=>x.source?.kind==="animation");' +
          'const status=JSON.parse(s.dataset.visualStatusJson||"[]").find(pair=>pair[0]===a?.id)?.[1];' +
          'return status==="previous-complete"&&!JSON.parse(s.dataset.targetReadyLayerIds||"[]").includes(a?.id); })()',
          'Pending frame state did not expose previous-complete and target-not-ready.');
        const pending = await state(window);
        assert(pending.visualStatus === 'previous-complete' && !pending.ready.includes(layerId),
          'Pending frame was incorrectly reported as ready: ' + JSON.stringify(pending));
        assert(typeof releaseBlockedAssetRead === 'function', 'Frame read was not held for the pending-state check.');
        const displayedPixel = await pixel(window, pending.layer.x, pending.layer.y);
        assert(displayedPixel.slice(0, 3).every((v, i) => Math.abs(v - colors[0][i]) <= 2),
          'Pending transition did not retain the previous complete frame.');
        pendingEvidence = { visualStatus: pending.visualStatus, targetReady: pending.ready.includes(layerId), displayedPixel };
        releaseBlockedAssetRead();
        releaseBlockedAssetRead = null;
        await waitFor(window,
          'JSON.parse(document.querySelector(\'[data-testid="project-canvas-stage"]\').dataset.targetReadyLayerIds||"[]").includes("' + layerId + '")',
          'Current frame did not become ready after its read completed.');
      }
      const sampleState = await state(window);
      const index = (timeMs - 1000) / 40;
      assert(sampleState.visual.assetId === ids.frames[index], 'Wrong evaluated frame at ' + timeMs + 'ms.');
      assert(sampleState.ready.includes(layerId), 'Frame is not ready at ' + timeMs + 'ms.');
      const sampledPixel = await pixel(window, sampleState.layer.x, sampleState.layer.y);
      assert(sampledPixel.slice(0, 3).every((v, i) => Math.abs(v - colors[index][i]) <= 2),
        'Canvas pixel does not match frame ' + index + ': ' + JSON.stringify(sampledPixel));
      if (frames.length > 0) assert(sampleState.layer.x === current.layer.x && sampleState.layer.y === current.layer.y, 'Animation base position drifted between distinct crop sizes.');
      frames.push({ timeMs, assetId: sampleState.visual.assetId, color: sampledPixel, position: { x: sampleState.layer.x, y: sampleState.layer.y } });
    }
    await seek(window, 1500);
    const last = await state(window);
    assert(last.visual.assetId === ids.frames[2], 'Last frame did not hold after the sequence.');
    await seek(window, 1040);
    const reverse = await state(window);
    assert(reverse.visual.assetId === ids.frames[1], 'Reverse seek did not select the second frame.');
    await seek(window, 1040);
    const repeatedSeek = await state(window);
    const repeatedSeekPixel = await pixel(window, repeatedSeek.layer.x, repeatedSeek.layer.y);
    assert(repeatedSeek.visual.assetId === reverse.visual.assetId &&
      repeatedSeek.layer.x === reverse.layer.x && repeatedSeek.layer.y === reverse.layer.y &&
      repeatedSeek.layer.scaleX === reverse.layer.scaleX && repeatedSeek.layer.scaleY === reverse.layer.scaleY &&
      repeatedSeekPixel.slice(0, 3).every((value, index) => Math.abs(value - colors[1][index]) <= 2),
    'Repeated paused seek changed the frame pixels or base transform.');

    await seek(window, 960);
    const beforeStart = await state(window);
    assert(beforeStart.visual?.visible === false,
      'Animation is visible before its start time: ' + JSON.stringify(beforeStart));
    const blank = await point(window, 1800, 900);
    await pointerDrag(window, blank, blank, 1);
    const hidden = await point(window, beforeStart.layer.x, beforeStart.layer.y);
    await pointerDrag(window, hidden, hidden, 1);
    assert((await state(window)).selected !== layerId, 'Hidden animation was selectable before start.');

    await seek(window, 1000);
    current = await state(window);
    await ensureCanvasGestureScale(window, current.layer.x, current.layer.y);
    const hit = await point(window, current.layer.x, current.layer.y);
    await browserDrag(window, hit, hit, 1);
    await waitFor(window,
      `document.querySelector('[data-testid="project-canvas-stage"]')?.dataset.selectedLayerId === ${JSON.stringify(layerId)}`,
      'Could not select the visible animation before its native drag.');
    const start = await point(window, current.layer.x, current.layer.y);
    const finish = await point(window, current.layer.x + 80, current.layer.y + 40);
    await browserDrag(window, start, finish, 8);
    const moved = await state(window);
    assert(Math.abs(moved.layer.x - (current.layer.x + 80)) < 3 && Math.abs(moved.layer.y - (current.layer.y + 40)) < 3,
      'Canvas drag did not change animation base transform: ' + JSON.stringify(moved.layer));
    await setInspectorScalePercent(window, current.layer.scaleX * 110);
    await waitFor(window, `Math.abs(JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer => layer.id === ${JSON.stringify(layerId)})?.scaleX - ${current.layer.scaleX * 1.1}) < 0.002`,
      'Inspector did not commit the typed scale percentage.');
    const scaled = await state(window);
    assert(Math.abs(scaled.layer.scaleX - current.layer.scaleX * 1.1) < 0.002,
      'Inspector scale action did not change animation base scale.');
    await waitFor(window,
      `Boolean(document.querySelector('[data-testid="history-controls"] [aria-label="撤销"]:enabled'))`,
      'Project Undo did not become available.');
    const historyBeforeUndo = await historyState(window);
    assert(historyBeforeUndo && historyBeforeUndo.undoCount > 0,
      'Canvas/Inspector edits did not enter project history: ' + JSON.stringify(historyBeforeUndo));
    await click(window, '[data-testid="history-controls"] [aria-label="撤销"]');
    await waitFor(window,
      'Number(document.querySelector(\'[data-testid="history-controls"]\')?.dataset.redoCount) > ' + historyBeforeUndo.redoCount,
      'Undo did not create a redo entry.');
    const undone = await state(window);
    assert(Math.abs(undone.layer.x - moved.layer.x) < 3 &&
      Math.abs(undone.layer.y - moved.layer.y) < 3 &&
      Math.abs(undone.layer.scaleX - moved.layer.scaleX) < 0.002 &&
      Math.abs(undone.layer.scaleY - moved.layer.scaleY) < 0.002,
    'Undo did not restore the prior animation transform: ' + JSON.stringify(undone.layer));
    await click(window, '[data-testid="history-controls"] [aria-label="重做"]');
    await waitFor(window,
      'Number(document.querySelector(\'[data-testid="history-controls"]\')?.dataset.redoCount) === ' + historyBeforeUndo.redoCount,
      'Redo did not clear its history entry.');
    const redone = await state(window);
    assert(Math.abs(redone.layer.x - scaled.layer.x) < 3 &&
      Math.abs(redone.layer.y - scaled.layer.y) < 3 &&
      Math.abs(redone.layer.scaleX - scaled.layer.scaleX) < 0.002 &&
      Math.abs(redone.layer.scaleY - scaled.layer.scaleY) < 0.002,
    'Redo did not restore the edited animation transform: ' + JSON.stringify(redone.layer));
    assert(ids.frames.every((assetId) => canvasImageReadEvidence.some((read) => read.assetId === assetId && read.status === 'ready')),
      'Not every synthetic animation frame passed through the file-backed Canvas image service.');
    const saveCountBefore = projectSaveEvidence.length;
    await click(window, '[data-testid="quick-action-save"]');
    const saveDeadline = Date.now() + 20_000;
    while (projectSaveEvidence.length === saveCountBefore && Date.now() < saveDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert(projectSaveEvidence.length === saveCountBefore + 1,
      'Quick Save did not call Main ProjectService.save.');
    await waitFor(window,
      'document.querySelector(\'[data-testid="quick-action-save"]\')?.dataset.saveState !== "saving" && document.querySelector(\'[data-testid="quick-action-save"]\')?.disabled === true',
      'Quick Save did not settle with the saved project clean.');
    const savedOnDisk = JSON.parse(readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
    const savedLayer = savedOnDisk.shots.flatMap((shot) => shot.layers)
      .find((layer) => layer.id === layerId);
    assert(savedLayer &&
      Math.abs(savedLayer.x - redone.layer.x) < 3 &&
      Math.abs(savedLayer.y - redone.layer.y) < 3 &&
      Math.abs(savedLayer.scaleX - redone.layer.scaleX) < 0.002 &&
      Math.abs(savedLayer.scaleY - redone.layer.scaleY) < 0.002,
    'Saved project.json does not contain the redone Canvas/Inspector transform: ' + JSON.stringify(savedLayer));
    const openCountBeforeClose = projectOpenEvidence.length;
    await closeCurrentProject(window);
    await waitFor(window,
      'document.querySelector(\'.editor-shell\')?.dataset.editorPage === "project-center"',
      'Saved project did not close to Project Center.');
    await openProject(window);
    assert(projectOpenEvidence.length > openCountBeforeClose,
      'Reopen did not read the project through Main ProjectService.open.');
    await seek(window, 1040);
    const reopened = await state(window);
    const reopenedPixel = await pixel(window, reopened.layer.x, reopened.layer.y);
    assert(Math.abs(reopened.layer.x - redone.layer.x) < 3 &&
      Math.abs(reopened.layer.y - redone.layer.y) < 3 &&
      Math.abs(reopened.layer.scaleX - redone.layer.scaleX) < 0.002 &&
      Math.abs(reopened.layer.scaleY - redone.layer.scaleY) < 0.002,
    'Reopened Canvas project lost the edited animation transform: ' + JSON.stringify(reopened.layer));
    assert(reopened.visual.assetId === ids.frames[1] &&
      reopenedPixel.slice(0, 3).every((value, index) => Math.abs(value - colors[1][index]) <= 2),
    'Reopened Canvas did not render the expected frame after seeking: ' + JSON.stringify({ reopened, reopenedPixel }));
    const reopenedDocument = await projectService.open(projectRoot);
    const reopenedDiskLayer = reopenedDocument.project.shots.flatMap((shot) => shot.layers)
      .find((layer) => layer.id === layerId);
    assert(reopenedDiskLayer && reopenedDiskLayer.x === savedLayer.x &&
      reopenedDiskLayer.y === savedLayer.y && reopenedDiskLayer.scaleX === savedLayer.scaleX &&
      reopenedDiskLayer.scaleY === savedLayer.scaleY,
    'ProjectService.open did not return the saved animation transform.');
    const saveReopen = {
      projectRoot,
      saveCalls: projectSaveEvidence,
      savedLayer,
      undone: undone.layer,
      redone: redone.layer,
      reopenedLayer: reopened.layer,
      reopenedPixel,
      reopenedProjectVersion: reopenedDocument.sourceVersion,
    };
    await window.webContents.executeJavaScript('window.__issue871ReceiptState=true');
    writeFileSync(path.join(evidence, 'interactive-state.json'), JSON.stringify({
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      dragStart,
      drop,
      dndEvents,
      canvasImageReadEvidence,
      layerId,
      startTimeMs: current.layer.startTimeMs,
      frames,
      reverseAssetId: reverse.visual.assetId,
      repeatedSeek: { assetId: repeatedSeek.visual.assetId, pixel: repeatedSeekPixel },
      beforeStartVisible: beforeStart.visual.visible,
      moved: moved.layer,
      scaled: scaled.layer,
      undone: undone.layer,
      redone: redone.layer,
      historyBeforeUndo,
      saveReopen,
      playback: 'Shot timeline is seek-only; no Shot playback state is present.',
    }, null, 2), 'utf8');
    writeFileSync(path.join(evidence, 'canvas-evidence.png'), (await window.webContents.capturePage()).toPNG());
    return {
      issue: 871,
      passed: true,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      dragStart,
      drop,
      dndEvents,
      canvasImageReadEvidence,
      frames,
      frameManifest,
      pendingEvidence,
      repeatedSeek: { assetId: repeatedSeek.visual.assetId, pixel: repeatedSeekPixel },
      lastHold: { timeMs: 1500, assetId: last.visual.assetId },
      moved: moved.layer,
      scaled: scaled.layer,
      undone: undone.layer,
      redone: redone.layer,
      saveReopen,
      evidence,
    };
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

async function main() {
  mkdirSync(evidence, { recursive: true });
  let result;
  try {
    result = await run();
  } catch (error) {
    result = {
      issue: 871,
      passed: false,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      error: error instanceof Error ? error.stack ?? error.message : String(error),
    };
    throw error;
  } finally {
    writeFileSync(resultPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
    for (const channel of registeredChannels) ipcMain.removeHandler(channel);
  }
}

main()
  .then(() => app.exit(0))
  .catch((error) => {
    console.error('[issue871] ' + (error instanceof Error ? error.stack ?? error.message : String(error)));
    app.exit(1);
  });
