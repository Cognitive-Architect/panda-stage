'use strict';

// Canvas coordinates come from the rendered drawing surface. The viewport
// includes its own border, centering and clipping, so it is not the origin.
async function canvasClientPoint(windowHandle, x, y) {
  return windowHandle.webContents.executeJavaScript(`(() => {
    const viewport = document.querySelector('[data-testid="project-canvas-viewport"]');
    const canvas = viewport?.querySelector('.konvajs-content canvas');
    const bounds = canvas?.getBoundingClientRect();
    const width = Number(viewport?.dataset.logicalWidth);
    const height = Number(viewport?.dataset.logicalHeight);
    if (!bounds?.width || !bounds?.height || !(width > 0) || !(height > 0)) {
      throw new Error('Rendered editor canvas geometry is unavailable.');
    }
    return {
      x: Math.round(bounds.left + ${JSON.stringify(x)} * bounds.width / width),
      y: Math.round(bounds.top + ${JSON.stringify(y)} * bounds.height / height),
    };
  })()`);
}

async function ensureCanvasGestureScale(windowHandle, x, y) {
  const contents = windowHandle.webContents;
  const readScale = () => contents.executeJavaScript(`
    Number(document.querySelector('[data-testid="project-canvas-viewport"]')?.dataset.displayScale)
  `);
  const scale = await readScale();
  if (!(scale > 0)) throw new Error('Canvas scale is unavailable.');
  if (scale >= 0.4) return;
  const point = await canvasClientPoint(windowHandle, x, y);
  // Use the normal wheel zoom, anchored to the object being dragged. At
  // extreme fit scales several intended drag points round to one CSS pixel.
  const debuggerApi = contents.debugger;
  const attachedHere = !debuggerApi.isAttached();
  if (attachedHere) debuggerApi.attach('1.3');
  try {
    await debuggerApi.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseWheel', ...point, deltaX: 0, deltaY: -Math.ceil(Math.log(0.51 / scale) / 0.002),
    });
  } finally {
    if (attachedHere && debuggerApi.isAttached()) debuggerApi.detach();
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (await readScale() >= 0.4) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Canvas scale did not reach 40% for a native drag: ' + scale + ' → ' + await readScale());
}

async function setInspectorScalePercent(windowHandle, percent) {
  const contents = windowHandle.webContents;
  await contents.executeJavaScript(`(() => {
    const input = document.querySelector('[data-testid="layer-transform-scale"] input:enabled');
    if (!(input instanceof HTMLInputElement)) throw new Error('Inspector scale input is unavailable.');
    input.focus();
    input.select();
  })()`);
  await contents.insertText(String(percent));
  contents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  contents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
}

module.exports = { canvasClientPoint, ensureCanvasGestureScale, setInspectorScalePercent };
