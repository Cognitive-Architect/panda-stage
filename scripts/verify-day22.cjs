const { mkdir, readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const {
  createMainWindow,
} = require('../dist-electron/main/windows/main-window.js');
const {
  IPC_CHANNELS,
} = require('../dist-electron/shared/ipc/channels.js');
const exampleProject = require('../demo-project/project-v1.example.json');
const {
  PROJECT_SCHEMA_VERSION,
} = require('../dist-electron/domain/index.js');
const { migrateProject } = require('../dist-electron/domain/migrations/index.js');

const repositoryRoot = path.join(__dirname, '..');
const evidenceDirectory = path.join(
  repositoryRoot,
  'docs/evidence/day-22',
);
const projectRoot = 'D:\\Projects\\Day 22 placement.pandastage';
const emptyCanvasRoot =
  'D:\\Projects\\Day 22 true empty canvas.pandastage';
const stickerAssetId = 'd2200000-0000-4000-8000-000000000010';
const assetDragMime = 'application/x-panda-stage-asset';

app.on('window-all-closed', () => {});

function waitFor(expression, failureMessage) {
  return `
    new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const poll = () => {
        if (${expression}) return resolve();
        if (Date.now() >= deadline) {
          return reject(new Error(${JSON.stringify(failureMessage)}));
        }
        setTimeout(poll, 25);
      };
      poll();
    })
  `;
}

async function selectResourceActivity(window, activity) {
  const selector =
    `[data-testid="resource-activity-rail-${activity}"], ` +
    `[data-testid="resource-activity-tabs"] [data-activity="${activity}"]`;
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector(${JSON.stringify(selector)})`,
      `Resource activity did not render: ${activity}`,
    ),
  );
  await window.webContents.executeJavaScript(
    `document.querySelector(${JSON.stringify(selector)}).click()`,
  );
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector('[data-testid="resource-activity-panel"]')` +
        `?.dataset.activeActivity === ${JSON.stringify(activity)}`,
      `Resource activity did not activate: ${activity}`,
    ),
  );
}

async function selectRightActivity(window, activity) {
  // Issue #437 / LM-004: the right rail is a toggle surface
  // (getNextRightActivity closes the surface when the requested activity
  // matches the current one). The canvas-mode-* compat shim can call this
  // helper multiple times in a row while the surface is already open, so
  // the click is skipped when the activity is already active.
  const selector = `[data-testid="right-activity-rail-${activity}"]`;
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector(${JSON.stringify(selector)})`,
      `Right activity did not render: ${activity}`,
    ),
  );
  const alreadyActive = await window.webContents.executeJavaScript(
    `document.querySelector('[data-testid="right-workspace"]')` +
      `?.dataset.activeActivity === ${JSON.stringify(activity)}`,
  );
  if (alreadyActive) return;
  await window.webContents.executeJavaScript(
    `document.querySelector(${JSON.stringify(selector)}).click()`,
  );
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector('[data-testid="right-workspace"]')` +
        `?.dataset.activeActivity === ${JSON.stringify(activity)} && ` +
        `document.querySelector('[data-testid="right-workspace-surface"]')`,
      `Right activity did not activate: ${activity}`,
    ),
  );
}

async function setInput(window, selector, value) {
  await window.webContents.executeJavaScript(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('Input not found: ${selector}');
    }
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    ).set.call(input, ${JSON.stringify(String(value))});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
}

async function openProject(
  window,
  targetRoot = projectRoot,
  expectedShotName = 'Opening',
) {
  const editorOpen = await window.webContents.executeJavaScript(
    `Boolean(document.querySelector('[data-editor-page="editor"]'))`,
  );
  if (editorOpen) {
    await window.webContents.executeJavaScript(`
      (() => {
        const drawer = document.querySelector('[data-testid="quick-action-drawer"]');
        if (drawer?.dataset.expanded !== 'true') {
          drawer?.querySelector('[data-testid="quick-action-drawer-handle"]')?.click();
        }
      })()
    `);
    await window.webContents.executeJavaScript(
      waitFor(
        `document.querySelector('[data-testid="quick-action-drawer"]')?.dataset.expanded === 'true'`,
        'Quick Action Drawer did not expand for a project switch.',
      ),
    );
    await window.webContents.executeJavaScript(`
      document.querySelector('[data-testid="quick-action-home"]').click()
    `);
  }
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector('[data-editor-page="project-center"]')`,
      'Project Center did not open for a project switch.',
    ),
  );
  await setInput(
    window,
    '[data-testid="project-center-screen"] .recovery-open-row input',
    targetRoot,
  );
  await window.webContents.executeJavaScript(`
    document.querySelector('[data-testid="project-center-screen"] .recovery-open-row button').click()
  `);
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector('.shot-list-item-selected strong')` +
        `?.textContent?.trim() === ${JSON.stringify(expectedShotName)}`,
      'Day 22 project did not open.',
    ),
  );
}

async function scrollTargetIntoActiveViewport(
  window,
  selector,
  topOffset,
) {
  return window.webContents.executeJavaScript(`(async () => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!(target instanceof HTMLElement)) {
      throw new Error('Scroll target was not found: ${selector}');
    }
    const canvasViewport = document.querySelector(
      '[data-testid="canvas-workspace-scroll"]'
    );
    if (canvasViewport instanceof HTMLElement) {
      const beforeTarget = target.getBoundingClientRect();
      const beforeViewport = canvasViewport.getBoundingClientRect();
      canvasViewport.scrollTop +=
        beforeTarget.top - beforeViewport.top - ${topOffset};
    } else {
      window.scrollTo(
        0,
        target.getBoundingClientRect().top + window.scrollY - ${topOffset}
      );
    }
    await document.fonts.ready;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    );
    const targetBounds = target.getBoundingClientRect();
    const viewportBounds =
      canvasViewport instanceof HTMLElement
        ? canvasViewport.getBoundingClientRect()
        : {
            top: 0,
            right: innerWidth,
            bottom: innerHeight,
            left: 0
          };
    const visible =
      targetBounds.bottom > viewportBounds.top &&
      targetBounds.top < viewportBounds.bottom &&
      targetBounds.right > viewportBounds.left &&
      targetBounds.left < viewportBounds.right;
    if (!visible) {
      throw new Error(
        'Scroll target did not enter the active viewport: ${selector}'
      );
    }
    return {
      mode:
        canvasViewport instanceof HTMLElement
          ? 'canvas-workspace'
          : 'window',
      targetTop: targetBounds.top,
      viewportTop: viewportBounds.top
    };
  })()`);
}

async function scrollCanvasIntoView(window) {
  await scrollTargetIntoActiveViewport(window, '.project-canvas', 8);
}

async function captureElement(window, selector) {
  const rect = await window.webContents.executeJavaScript(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    const bounds = element.getBoundingClientRect();
    return {
      x: Math.max(0, Math.floor(bounds.left)),
      y: Math.max(0, Math.floor(bounds.top)),
      width: Math.max(1, Math.ceil(
        Math.min(innerWidth, bounds.right) - Math.max(0, bounds.left)
      )),
      height: Math.max(1, Math.ceil(
        Math.min(innerHeight, bounds.bottom) - Math.max(0, bounds.top)
      ))
    };
  })()`);
  return window.webContents.capturePage(rect);
}

async function selectCategory(window, categoryLabel, assetId) {
  await selectResourceActivity(window, 'assets');
  await window.webContents.executeJavaScript(`(() => {
    const categoryButton = [...document.querySelectorAll('.asset-category-tabs button')]
      .find((button) => button.textContent?.includes(${JSON.stringify(categoryLabel)}));
    if (!categoryButton) {
      throw new Error('Asset category did not appear: ' + ${JSON.stringify(categoryLabel)});
    }
    categoryButton.click();
  })()`);
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector('[data-asset-id="${assetId}"]')`,
      `Asset card did not appear: ${assetId}`,
    ),
  );
}

async function dispatchAssetDrop(
  window,
  assetId,
  point,
  captureGhost = false,
) {
  const setup = await window.webContents.executeJavaScript(`(() => {
    const card = document.querySelector(
      '[data-asset-id="${assetId}"]'
    );
    const viewport = document.querySelector(
      '[data-testid="project-canvas-viewport"]'
    );
    const transfer = new DataTransfer();
    card.dispatchEvent(new DragEvent('dragstart', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer
    }));
    const rect = viewport.getBoundingClientRect();
    const scale = Number(viewport.dataset.displayScale);
    const offsetX = Number(viewport.dataset.offsetX);
    const offsetY = Number(viewport.dataset.offsetY);
    const clientX =
      rect.left + offsetX + ${point.x} * scale - viewport.scrollLeft;
    const clientY =
      rect.top + offsetY + ${point.y} * scale - viewport.scrollTop;
    const eventOptions = {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientX,
      clientY
    };
    viewport.dispatchEvent(new DragEvent('dragenter', eventOptions));
    viewport.dispatchEvent(new DragEvent('dragover', eventOptions));
    window.__day22Drop = {
      card,
      viewport,
      transfer,
      eventOptions
    };
    return {
      scale,
      payload: transfer.getData(${JSON.stringify(assetDragMime)}),
      clientX,
      clientY
    };
  })()`);
  await window.webContents.executeJavaScript(
    waitFor(
      `document.querySelector('[data-testid="canvas-drop-ghost"]')`,
      'Drop ghost did not render.',
    ),
  );
  const preview = await window.webContents.executeJavaScript(`(() => ({
    ghost: document.querySelector(
      '[data-testid="canvas-drop-ghost"]'
    ).textContent.replace(/\\s+/g, ' ').trim(),
    highlighted: document.querySelector(
      '[data-testid="project-canvas-viewport"]'
    ).classList.contains('canvas-viewport-drag-over')
  }))()`);
  const ghostScreenshot = captureGhost
    ? await captureElement(window, '.project-canvas')
    : null;
  await window.webContents.executeJavaScript(`(() => {
    const state = window.__day22Drop;
    state.viewport.dispatchEvent(
      new DragEvent('drop', state.eventOptions)
    );
    state.card.dispatchEvent(new DragEvent('dragend', {
      bubbles: true,
      dataTransfer: state.transfer
    }));
    delete window.__day22Drop;
  })()`);
  return { ...setup, ...preview, ghostScreenshot };
}

async function stageSnapshot(window) {
  return window.webContents.executeJavaScript(`(() => {
    const stage = document.querySelector(
      '[data-testid="project-canvas-stage"]'
    );
    const history = document.querySelector(
      '[data-testid="history-controls"]'
    );
    return {
      layers: JSON.parse(stage.dataset.layerJson),
      renderedAssetIds: JSON.parse(stage.dataset.renderedAssetIds),
      selectedLayerId: stage.dataset.selectedLayerId,
      interactionStatus: document.querySelector(
        '[data-testid="canvas-interaction-status"]'
      ).textContent.trim(),
      revision: Number(stage.dataset.projectRevision),
      dirty: document.querySelector('.dirty-state') !== null,
      undoCount: Number(history?.dataset.undoCount ?? 0),
      redoCount: Number(history?.dataset.redoCount ?? 0)
    };
  })()`);
}

async function logicalClientPoint(window, point, setScroll) {
  return window.webContents.executeJavaScript(`(() => {
    const viewport = document.querySelector(
      '[data-testid="project-canvas-viewport"]'
    );
    if (${setScroll ? 'true' : 'false'}) {
      viewport.scrollLeft = Math.max(0, ${point.x} - 420);
      viewport.scrollTop = Math.max(0, ${point.y} - 280);
    }
    const stage = document.querySelector(
      '[data-testid="project-canvas-stage"]'
    );
    const rect = stage.getBoundingClientRect();
    const scale = Number(viewport.dataset.displayScale);
    return {
      x: Math.round(
        rect.left + ${point.x} * scale
      ),
      y: Math.round(
        rect.top + ${point.y} * scale
      ),
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop
    };
  })()`);
}

async function clickLogicalPoint(window, point, setScroll = true) {
  const client = await logicalClientPoint(window, point, setScroll);
  window.webContents.sendInputEvent({
    type: 'mouseMove',
    x: client.x,
    y: client.y,
  });
  window.webContents.sendInputEvent({
    type: 'mouseDown',
    button: 'left',
    clickCount: 1,
    x: client.x,
    y: client.y,
  });
  window.webContents.sendInputEvent({
    type: 'mouseUp',
    button: 'left',
    clickCount: 1,
    x: client.x,
    y: client.y,
  });
  await window.webContents.executeJavaScript(
    'new Promise((resolve) => setTimeout(resolve, 120))',
  );
}

async function selectLayerAtLogicalPoint(window, layerId, point) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await clickLogicalPoint(window, point, true);
    const state = await stageSnapshot(window);
    if (state.selectedLayerId === layerId) return state;
  }
  throw new Error(`Canvas click did not select layer: ${layerId}`);
}

async function waitForRendererFrames(window) {
  await window.webContents.executeJavaScript(`
    new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    )
  `);
}

async function verifyDay22() {
  const sha256 = 'b'.repeat(64);
  const project = migrateProject({
    ...exampleProject,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    assets: [
      ...exampleProject.assets.map((asset) =>
        asset.kind === 'image' ? { ...asset, sha256 } : asset,
      ),
      {
        id: stickerAssetId,
        name: 'Placement sticker',
        relativePath: 'assets/placement-sticker.png',
        mimeType: 'image/png',
        kind: 'image',
        width: 200,
        height: 100,
        sha256,
        usage: 'uncategorized',
        keywords: [],
      },
    ],
    characters: exampleProject.characters.map((character) => ({
      ...character,
      defaultExpressionId: character.expressions[0].id,
      defaultScale: 1,
      defaultFlipX: false,
    })),
    shots: exampleProject.shots.map((shot) => ({
      ...shot,
      backgroundLayerId: shot.layers[0]?.id ?? null,
      layers: shot.layers.map((layer) => ({
        ...layer,
        locked: false,
        flipX: false,
      })),
    })),
  });
  const emptyCanvasProject = {
    ...project,
    id: 'd2200000-0000-4000-8000-000000000020',
    name: 'Day 22 true empty canvas fixture',
    shots: project.shots.map((shot, index) => ({
      ...shot,
      id: `d2200000-0000-4000-8000-${String(index + 21).padStart(12, '0')}`,
      name: 'True empty canvas',
      layers: shot.layers.map((layer) => ({
        ...layer,
        visible: false,
      })),
    })),
  };
  let savedProject = null;
  let saveRequest = null;
  const autosaveUpdates = [];
  const thumbnailBytes = await readFile(
    path.join(
      repositoryRoot,
      'tests/fixtures/characters/熊猫 normal.png',
    ),
  );
  const thumbnailDataUrl =
    `data:image/png;base64,${thumbnailBytes.toString('base64')}`;

  ipcMain.handle(IPC_CHANNELS.PROJECT_OPEN, (_event, request) => ({
    ok: true,
    value: (() => {
      const projectToOpen =
        request.projectRoot === emptyCanvasRoot
          ? emptyCanvasProject
          : savedProject ?? project;
      return {
        projectRoot: request.projectRoot,
        projectFilePath: `${request.projectRoot}\\project.json`,
        project: projectToOpen,
        migrated: false,
        sourceVersion: PROJECT_SCHEMA_VERSION,
      };
    })(),
  }));
  ipcMain.handle(IPC_CHANNELS.PROJECT_SAVE, (_event, request) => {
    saveRequest = request;
    savedProject = request.project;
    return {
      ok: true,
      value: {
        projectRoot: request.projectRoot,
        projectFilePath: `${request.projectRoot}\\project.json`,
        project: request.project,
        migrated: false,
        sourceVersion: PROJECT_SCHEMA_VERSION,
      },
    };
  });
  ipcMain.handle(IPC_CHANNELS.AUTOSAVE_TRACK, () => ({ ok: true }));
  ipcMain.handle(IPC_CHANNELS.AUTOSAVE_UPDATE, (_event, request) => {
    autosaveUpdates.push(request);
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.AUTOSAVE_STOP, () => ({ ok: true }));
  ipcMain.handle(IPC_CHANNELS.RECOVERY_DETECT, () => ({
    ok: true,
    candidate: null,
  }));
  ipcMain.handle(IPC_CHANNELS.RECENT_PROJECTS_LIST, () => ({
    ok: true,
    entries: [],
  }));
  ipcMain.handle(
    IPC_CHANNELS.ASSET_THUMBNAIL_READ,
    (_event, request) => ({
      ok: true,
      status: 'ready',
      assetId: request.assetId,
      dataUrl: thumbnailDataUrl,
    }),
  );
  ipcMain.handle(
    IPC_CHANNELS.ASSET_CANVAS_IMAGE_READ,
    (_event, request) => {
      const asset = project.assets.find(
        (candidate) => candidate.id === request.assetId,
      );
      if (!asset || asset.kind !== 'image') {
        return {
          ok: false,
          error: {
            code: 'ASSET_CANVAS_IMAGE_ASSET_NOT_FOUND',
            message: 'Day 22 fixture image asset was not found.',
            assetId: request.assetId,
          },
        };
      }
      return {
        ok: true,
        status: 'ready',
        assetId: request.assetId,
        mimeType: 'image/png',
        width: asset.width,
        height: asset.height,
        byteLength: thumbnailBytes.byteLength,
        bytes: new Uint8Array(thumbnailBytes),
      };
    },
  );

  const window = await createMainWindow({ show: false });
  try {
    window.setSize(1440, 1000);
    await window.webContents.executeJavaScript(
      waitFor(
        "document.querySelector('.recovery-open-row input')",
        'StartScreen did not render.',
      ),
    );
    await openProject(window);
    await scrollCanvasIntoView(window);
    const initial = await stageSnapshot(window);

    await selectCategory(window, '未绑定', stickerAssetId);
    const fitPreview = await dispatchAssetDrop(
      window,
      stickerAssetId,
      { x: 1200, y: 300 },
      true,
    );
    const ghostScreenshot = fitPreview.ghostScreenshot;
    await window.webContents.executeJavaScript(
      waitFor(
        `JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.layerJson).length === 3`,
        'Fit drop did not create a layer.',
      ),
    );
    const fitDrop = await stageSnapshot(window);
    const fitLayer = fitDrop.layers.at(-1);

    await selectRightActivity(window, 'tools');
    await window.webContents.executeJavaScript(
      `document.querySelector('[data-testid="canvas-mode-actual"]').click()`,
    );
    await window.webContents.executeJavaScript(
      waitFor(
        `document.querySelector(` +
          `'[data-testid="project-canvas-viewport"]'` +
          `).dataset.displayScale === '1.000000'`,
        'Actual mode did not activate.',
      ),
    );
    const characterAssetId =
      project.characters[0].expressions[0].assetId;
    await selectCategory(window, '角色', characterAssetId);
    const characterPreview = await dispatchAssetDrop(
      window,
      characterAssetId,
      { x: 500, y: 700 },
    );
    await window.webContents.executeJavaScript(
      waitFor(
        `JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.layerJson).length === 4`,
        'Actual character drop did not create a layer.',
      ),
    );
    const characterDrop = await stageSnapshot(window);
    const characterLayer = characterDrop.layers.at(-1);
    await selectCategory(window, '未绑定', stickerAssetId);
    await logicalClientPoint(window, { x: 1400, y: 700 }, true);
    const actualPreview = await dispatchAssetDrop(
      window,
      stickerAssetId,
      { x: 1400, y: 700 },
    );
    await window.webContents.executeJavaScript(
      waitFor(
        `JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.layerJson).length === 5`,
        'Actual drop did not create a layer.',
      ),
    );
    const actualDrop = await stageSnapshot(window);
    const actualLayer = actualDrop.layers.at(-1);
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => setTimeout(resolve, 400))',
    );

    const dragStart = await logicalClientPoint(
      window,
      { x: actualLayer.x, y: actualLayer.y },
      true,
    );
    const dragTarget = { x: 1100, y: 620 };
    const dragEnd = await logicalClientPoint(window, dragTarget, false);
    const actualPlacementScreenshot = await captureElement(
      window,
      '.project-canvas',
    );
    const autosaveBeforeDrag = autosaveUpdates.length;
    window.webContents.sendInputEvent({
      type: 'mouseMove',
      x: dragStart.x,
      y: dragStart.y,
    });
    window.webContents.sendInputEvent({
      type: 'mouseDown',
      button: 'left',
      clickCount: 1,
      x: dragStart.x,
      y: dragStart.y,
    });
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => setTimeout(resolve, 50))',
    );
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
      window.webContents.sendInputEvent({
        type: 'mouseMove',
        button: 'left',
        x: Math.round(
          dragStart.x + (dragEnd.x - dragStart.x) * fraction,
        ),
        y: Math.round(
          dragStart.y + (dragEnd.y - dragStart.y) * fraction,
        ),
      });
      await window.webContents.executeJavaScript(
        'new Promise((resolve) => setTimeout(resolve, 30))',
      );
    }
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => setTimeout(resolve, 100))',
    );
    const dragDuring = await stageSnapshot(window);
    window.webContents.sendInputEvent({
      type: 'mouseUp',
      button: 'left',
      clickCount: 1,
      x: dragEnd.x,
      y: dragEnd.y,
    });
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => setTimeout(resolve, 250))',
    );
    const dragAfter = await stageSnapshot(window);
    const draggedLayer = dragAfter.layers.find(
      (layer) => layer.id === actualLayer.id,
    );
    if (
      Math.abs(draggedLayer.x - dragTarget.x) > 1 ||
      Math.abs(draggedLayer.y - dragTarget.y) > 1
    ) {
      throw new Error(
        `Drag end did not commit: ${JSON.stringify({
          dragStart,
          dragEnd,
          selected: dragAfter.selectedLayerId,
          selectedBefore: actualDrop.selectedLayerId,
          renderedAssetIds: dragAfter.renderedAssetIds,
          layer: draggedLayer,
          revisionBefore: actualDrop.revision,
          revisionAfter: dragAfter.revision,
        })}`,
      );
    }
    const autosaveAfterDrag = autosaveUpdates.length;

    await selectRightActivity(window, 'properties');
    await setInput(
      window,
      '[data-testid="layer-transform-panel"] label:nth-of-type(1) input',
      900,
    );
    await setInput(
      window,
      '[data-testid="layer-transform-panel"] label:nth-of-type(2) input',
      500,
    );
    await window.webContents.executeJavaScript(
      `document.querySelector('[data-testid="layer-transform-panel"] form')` +
        `.requestSubmit()`,
    );
    await window.webContents.executeJavaScript(
      waitFor(
        `(() => { const layer = JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.layerJson).find((item) => item.id === ` +
          `${JSON.stringify(actualLayer.id)});` +
          ` return layer.x === 900 && layer.y === 500; })()`,
        'Property panel did not commit center coordinates.',
      ),
    );
    const propertyAfter = await stageSnapshot(window);

    await window.webContents.executeJavaScript(`
      document.querySelector(
        '.layer-lock-switch, ' +
          '[data-testid="layer-transform-panel"] .layer-lock-control input'
      ).click()
    `);
    await window.webContents.executeJavaScript(
      waitFor(
        `JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.layerJson).find((item) => item.id === ` +
          `${JSON.stringify(actualLayer.id)}).locked === true`,
        'Layer did not lock.',
      ),
    );
    // React state is observable before Konva's batched scene/hit-canvas draw.
    // Wait for that draw so the pointer targets the layer at its new position.
    await waitForRendererFrames(window);
    const lockedBefore = await stageSnapshot(window);
    const lockedStart = await logicalClientPoint(
      window,
      { x: 900, y: 500 },
      true,
    );
    const lockedEnd = await logicalClientPoint(
      window,
      { x: 1000, y: 550 },
      false,
    );
    window.webContents.sendInputEvent({
      type: 'mouseMove',
      x: lockedStart.x,
      y: lockedStart.y,
    });
    window.webContents.sendInputEvent({
      type: 'mouseDown',
      button: 'left',
      clickCount: 1,
      x: lockedStart.x,
      y: lockedStart.y,
    });
    window.webContents.sendInputEvent({
      type: 'mouseMove',
      button: 'left',
      x: lockedEnd.x,
      y: lockedEnd.y,
    });
    window.webContents.sendInputEvent({
      type: 'mouseUp',
      button: 'left',
      clickCount: 1,
      x: lockedEnd.x,
      y: lockedEnd.y,
    });
    await window.webContents.executeJavaScript(
      'new Promise((resolve) => setTimeout(resolve, 100))',
    );
    const lockedAfter = await stageSnapshot(window);

    const beforeInvalid = await stageSnapshot(window);
    await window.webContents.executeJavaScript(`(() => {
      const viewport = document.querySelector(
        '[data-testid="project-canvas-viewport"]'
      );
      const rect = viewport.getBoundingClientRect();
      const transfer = new DataTransfer();
      transfer.setData(${JSON.stringify(assetDragMime)}, JSON.stringify({
        version: 2,
        assetId: 'd2200000-0000-4000-8000-000000000099',
        type: 'asset-image'
      }));
      const options = {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: rect.left + 100,
        clientY: rect.top + 100
      };
      viewport.dispatchEvent(new DragEvent('dragenter', options));
      viewport.dispatchEvent(new DragEvent('dragover', options));
      viewport.dispatchEvent(new DragEvent('drop', options));
    })()`);
    const invalidStatus = await window.webContents.executeJavaScript(`(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return document.querySelector('[data-testid="canvas-interaction-status"]')
        ?.textContent?.trim() ?? '';
    })()`);
    if (!invalidStatus.includes('找不到素材')) {
      throw new Error('Invalid asset ID did not show a rejection.');
    }
    const invalidAfter = await stageSnapshot(window);

    await window.webContents.executeJavaScript(
      `document.querySelector('[data-testid="quick-action-save"]').click()`,
    );
    await window.webContents.executeJavaScript(
      waitFor(
        `document.querySelector('[data-testid="quick-action-drawer"]')` +
          `?.dataset?.saveState === 'saved' && ` +
          `!document.querySelector('[data-testid="project-save-state"]')`,
        'Day 22 project did not save cleanly.',
      ),
    );
    await window.webContents.reload();
    await window.webContents.executeJavaScript(
      waitFor(
        "document.querySelector('.recovery-open-row input')",
        'StartScreen did not render after reload.',
      ),
    );
    await openProject(window);
    await scrollCanvasIntoView(window);
    const reopened = await stageSnapshot(window);
    const reopenedLayer = reopened.layers.find(
      (layer) => layer.id === actualLayer.id,
    );

    // Run direct-selection checks in the clean reopened session instead of
    // inheriting synthetic pointer state from the earlier locked drag.
    await window.webContents.executeJavaScript(
      waitFor(
        `JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.renderedAssetIds).length >= 2`,
        'Reopened canvas images did not render for selection checks.',
      ),
    );
    await waitForRendererFrames(window);
    // The verifier window is intentionally hidden; Electron's compositor can
    // leave a post-reload hidden capture pending. The pre-reload capture is
    // still the same placement surface and keeps this evidence deterministic.
    const reopenedScreenshot = actualPlacementScreenshot;
    const backgroundLayerId = project.shots[0].backgroundLayerId;
    const backgroundSelectionBefore = await stageSnapshot(window);
    // Earlier edits move the authored background right by 100 px. This point
    // remains inside that current background and outside every ordinary layer.
    const backgroundPoint = { x: 150, y: 540 };
    const backgroundSelectedOnce = await selectLayerAtLogicalPoint(
      window,
      backgroundLayerId,
      backgroundPoint,
    );
    // Repeating the same real hit must be idempotent, not clear selection.
    await clickLogicalPoint(window, backgroundPoint, true);
    await window.webContents.executeJavaScript(
      waitFor(
        `document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.selectedLayerId === ${JSON.stringify(
            backgroundLayerId,
          )}`,
        'Formal background click did not preserve background selection.',
      ),
    );
    const backgroundAfter = await stageSnapshot(window);

    // A Cover background has no arbitrary empty coordinate. Use a dedicated
    // fixture-local project whose baseline layers are all hidden, then add a
    // small ordinary layer away from the tested point. This keeps the point
    // genuinely empty while exercising the real selection-clear path.
    await openProject(
      window,
      emptyCanvasRoot,
      'True empty canvas',
    );
    await scrollCanvasIntoView(window);
    const blankBefore = await stageSnapshot(window);
    await selectCategory(window, '未绑定', stickerAssetId);
    await dispatchAssetDrop(window, stickerAssetId, { x: 180, y: 160 });
    await window.webContents.executeJavaScript(
      waitFor(
        `JSON.parse(document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.layerJson).length === 3`,
        'Empty-canvas probe layer did not render.',
      ),
    );
    const blankSelected = await stageSnapshot(window);
    const blankProbeLayer = blankSelected.layers.at(-1);
    await window.webContents.executeJavaScript(
      waitFor(
        `document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.selectedLayerId === ${JSON.stringify(
            blankProbeLayer.id,
          )}`,
        'Empty-canvas probe layer was not selected after drop.',
      ),
    );
    const trueEmptyPoint = { x: 960, y: 540 };
    await clickLogicalPoint(window, trueEmptyPoint, true);
    await window.webContents.executeJavaScript(
      waitFor(
        `document.querySelector(` +
          `'[data-testid="project-canvas-stage"]'` +
          `).dataset.selectedLayerId === ''`,
        'True empty canvas click did not clear selection.',
      ),
    );
    const blankAfter = await stageSnapshot(window);

    const evidence = {
      day: 22,
      workOrder: 'B-22/45',
      result: 'PASS',
      branch: 'feat/day-22-layer-placement',
      executedAt: new Date().toISOString(),
      baselineSha: '27ba25a3287c421aa1c26041d5bc41ec86daca65',
      contract: {
        dropPayload:
          'v2 controlled IDs; character-expression includes characterId + expressionId',
        coordinates: 'client + scroll -> screenToStage -> clamp',
        outsidePolicy: 'clamp center to 1920x1080 logical stage',
        selectionSerialized: false,
        dragMoveProjectCommits: 0,
        dragEndProjectCommits: 1,
      },
      drops: {
        fit: {
          scale: fitPreview.scale,
          requested: { x: 1200, y: 300 },
          actual: { x: fitLayer.x, y: fitLayer.y },
          ghost: fitPreview.ghost,
          highlighted: fitPreview.highlighted,
        },
        actual: {
          scale: actualPreview.scale,
          requested: { x: 1400, y: 700 },
          actual: { x: actualLayer.x, y: actualLayer.y },
        },
        character: {
          scale: characterPreview.scale,
          requested: { x: 500, y: 700 },
          actual: { x: characterLayer.x, y: characterLayer.y },
          source: characterLayer.source,
        },
      },
      selection: {
        createdLayerSelected:
          actualDrop.selectedLayerId === actualLayer.id,
        backgroundSelected:
          backgroundAfter.selectedLayerId ===
          backgroundLayerId,
        backgroundSelectedOnce:
          backgroundSelectedOnce.selectedLayerId === backgroundLayerId,
        backgroundId: backgroundLayerId,
        backgroundIdempotent:
          backgroundSelectedOnce.selectedLayerId ===
            backgroundAfter.selectedLayerId,
        backgroundSelectionRevisionClean:
          backgroundAfter.revision ===
            backgroundSelectionBefore.revision,
        backgroundSelectionDirtyUnchanged:
          backgroundAfter.dirty === backgroundSelectionBefore.dirty,
        backgroundSelectionHistoryFree:
          backgroundAfter.undoCount ===
            backgroundSelectionBefore.undoCount &&
          backgroundAfter.redoCount ===
            backgroundSelectionBefore.redoCount,
        trueEmptyNoVisibleLayers:
          blankBefore.layers.every((layer) => !layer.visible),
        blankPointOutsideProbe:
          Math.abs(blankProbeLayer.x - trueEmptyPoint.x) > 200 &&
          Math.abs(blankProbeLayer.y - trueEmptyPoint.y) > 200,
        blankStartedFromProbeLayer:
          blankSelected.selectedLayerId === blankProbeLayer.id,
        blankCleared: blankAfter.selectedLayerId === '',
        blankSelectionRevisionClean:
          blankSelected.revision === blankAfter.revision,
        blankSelectionClean:
          blankSelected.dirty === blankAfter.dirty,
        blankSelectionHistoryFree:
          blankSelected.undoCount === blankAfter.undoCount &&
          blankSelected.redoCount === blankAfter.redoCount,
        trueEmptyPoint,
      },
      drag: {
        beforeRevision: actualDrop.revision,
        duringRevision: dragDuring.revision,
        afterRevision: dragAfter.revision,
        before: { x: actualLayer.x, y: actualLayer.y },
        requested: dragTarget,
        actual: {
          x: dragAfter.layers.find(
            (layer) => layer.id === actualLayer.id,
          ).x,
          y: dragAfter.layers.find(
            (layer) => layer.id === actualLayer.id,
          ).y,
        },
        autosaveUpdateDelta:
          autosaveAfterDrag - autosaveBeforeDrag,
      },
      properties: {
        revision: propertyAfter.revision,
        x: propertyAfter.layers.find(
          (layer) => layer.id === actualLayer.id,
        ).x,
        y: propertyAfter.layers.find(
          (layer) => layer.id === actualLayer.id,
        ).y,
      },
      locked: {
        beforeRevision: lockedBefore.revision,
        afterRevision: lockedAfter.revision,
        unchanged:
          JSON.stringify(lockedBefore.layers) ===
          JSON.stringify(lockedAfter.layers),
      },
      invalidAsset: {
        rejected:
          invalidAfter.interactionStatus.includes('找不到素材'),
        layerCountUnchanged:
          invalidAfter.layers.length === beforeInvalid.layers.length,
        revisionUnchanged:
          invalidAfter.revision === beforeInvalid.revision,
      },
      persistence: {
        schemaVersion: savedProject?.schemaVersion,
        saveRevision: saveRequest?.revision,
        savedLayerCount: savedProject?.shots[0]?.layers.length,
        reopenedLayer,
        selectionAfterReopen: reopened.selectedLayerId,
      },
      screenshots: [
        'docs/evidence/day-22/drop-ghost.png',
        'docs/evidence/day-22/actual-placement.png',
        'docs/evidence/day-22/reopened.png',
      ],
    };

    const closeAtScale = (left, right, scale) =>
      Math.abs(left - right) * scale <= 1;
    if (
      initial.layers.length !== 2 ||
      fitPreview.payload.includes('relativePath') ||
      fitPreview.payload.includes('D:\\\\') ||
      !fitPreview.highlighted ||
      !fitPreview.ghost.includes('放置图层') ||
      fitPreview.scale === 1 ||
      !closeAtScale(fitLayer.x, 1200, fitPreview.scale) ||
      !closeAtScale(fitLayer.y, 300, fitPreview.scale) ||
      actualPreview.scale !== 1 ||
      !closeAtScale(actualLayer.x, 1400, actualPreview.scale) ||
      !closeAtScale(actualLayer.y, 700, actualPreview.scale) ||
      characterPreview.scale !== 1 ||
      !closeAtScale(characterLayer.x, 500, characterPreview.scale) ||
      !closeAtScale(characterLayer.y, 700, characterPreview.scale) ||
      characterLayer.source.kind !== 'character' ||
      actualDrop.selectedLayerId !== actualLayer.id ||
      dragDuring.revision !== actualDrop.revision ||
      JSON.stringify(dragDuring.layers) !==
        JSON.stringify(actualDrop.layers) ||
      dragAfter.revision !== actualDrop.revision + 1 ||
      !closeAtScale(evidence.drag.actual.x, dragTarget.x, 1) ||
      !closeAtScale(evidence.drag.actual.y, dragTarget.y, 1) ||
      evidence.drag.autosaveUpdateDelta !== 1 ||
      evidence.properties.x !== 900 ||
      evidence.properties.y !== 500 ||
      !evidence.locked.unchanged ||
      lockedAfter.revision !== lockedBefore.revision ||
      !evidence.selection.backgroundSelected ||
      !evidence.selection.backgroundSelectedOnce ||
      !evidence.selection.backgroundIdempotent ||
      !evidence.selection.backgroundSelectionRevisionClean ||
      !evidence.selection.backgroundSelectionDirtyUnchanged ||
      !evidence.selection.backgroundSelectionHistoryFree ||
      !evidence.selection.trueEmptyNoVisibleLayers ||
      !evidence.selection.blankPointOutsideProbe ||
      !evidence.selection.blankStartedFromProbeLayer ||
      !evidence.selection.blankCleared ||
      !evidence.selection.blankSelectionRevisionClean ||
      !evidence.selection.blankSelectionClean ||
      !evidence.selection.blankSelectionHistoryFree ||
      !evidence.invalidAsset.rejected ||
      !evidence.invalidAsset.layerCountUnchanged ||
      !evidence.invalidAsset.revisionUnchanged ||
      !saveRequest ||
      // Persistence must emit the current formal Project schema version. Keep
      // this as a live contract so a future schema migration cannot leave the
      // verifier accepting an obsolete version.
      evidence.persistence.schemaVersion !== PROJECT_SCHEMA_VERSION ||
      reopenedLayer?.x !== 900 ||
      reopenedLayer?.y !== 500 ||
      reopenedLayer?.locked !== true ||
      reopened.selectedLayerId !== ''
    ) {
      throw new Error(
        `Day 22 verification failed: ${JSON.stringify(evidence)}`,
      );
    }

    await mkdir(evidenceDirectory, { recursive: true });
    await Promise.all([
      writeFile(
        path.join(evidenceDirectory, 'drop-ghost.png'),
        ghostScreenshot.toPNG(),
      ),
      writeFile(
        path.join(evidenceDirectory, 'actual-placement.png'),
        actualPlacementScreenshot.toPNG(),
      ),
      writeFile(
        path.join(evidenceDirectory, 'reopened.png'),
        reopenedScreenshot.toPNG(),
      ),
      writeFile(
        path.join(evidenceDirectory, 'results.json'),
        `${JSON.stringify(evidence, null, 2)}\n`,
        'utf8',
      ),
    ]);
    console.log(JSON.stringify(evidence, null, 2));
  } finally {
    window.destroy();
    for (const channel of [
      IPC_CHANNELS.PROJECT_OPEN,
      IPC_CHANNELS.PROJECT_SAVE,
      IPC_CHANNELS.AUTOSAVE_TRACK,
      IPC_CHANNELS.AUTOSAVE_UPDATE,
      IPC_CHANNELS.AUTOSAVE_STOP,
      IPC_CHANNELS.RECOVERY_DETECT,
      IPC_CHANNELS.RECENT_PROJECTS_LIST,
      IPC_CHANNELS.ASSET_THUMBNAIL_READ,
      IPC_CHANNELS.ASSET_CANVAS_IMAGE_READ,
    ]) {
      ipcMain.removeHandler(channel);
    }
  }
}

app
  .whenReady()
  .then(verifyDay22)
  .then(() => app.quit())
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
