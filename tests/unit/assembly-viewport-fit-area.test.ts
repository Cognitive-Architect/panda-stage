// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { resolveAssemblyViewportFitArea } from '../../src/renderer/features/characters/characterAssemblyPreview';

type Rect = { x: number; y: number; width: number; height: number };

function stubBox(element: HTMLElement, rect: Rect, client?: { width: number; height: number }): HTMLElement {
  element.getBoundingClientRect = () => ({
    x: rect.x,
    y: rect.y,
    left: rect.x,
    top: rect.y,
    width: rect.width,
    height: rect.height,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
    toJSON: () => ({}),
  }) as DOMRect;
  Object.defineProperty(element, 'clientLeft', { configurable: true, value: 0 });
  Object.defineProperty(element, 'clientTop', { configurable: true, value: 0 });
  if (client) {
    Object.defineProperty(element, 'clientWidth', { configurable: true, value: client.width });
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: client.height });
  }
  return element;
}

function viewport(): HTMLDivElement {
  const element = document.createElement('div');
  stubBox(element, { x: 100, y: 50, width: 800, height: 600 }, { width: 800, height: 600 });
  document.body.append(element);
  return element;
}

it('fits the whole real stage viewport when nothing covers it', () => {
  const element = viewport();
  try {
    expect(resolveAssemblyViewportFitArea(element, null)).toEqual({ x: 0, y: 0, width: 800, height: 600 });
  } finally {
    element.remove();
  }
});

it('subtracts only the part of the fine-tune panel that actually covers the viewport', () => {
  const element = viewport();
  const panel = document.createElement('div');
  stubBox(panel, { x: 500, y: 50, width: 300, height: 600 });
  panel.style.display = 'block';
  panel.style.visibility = 'visible';
  panel.style.opacity = '1';
  document.body.append(panel);
  try {
    expect(resolveAssemblyViewportFitArea(element, panel)).toEqual({ x: 0, y: 0, width: 400, height: 600 });
    expect(resolveAssemblyViewportFitArea(element, null)).toEqual({ x: 0, y: 0, width: 800, height: 600 });
  } finally {
    element.remove();
    panel.remove();
  }
});

it('subtracts an expanded floating composite panel from the floating fit area', () => {
  const root = document.createElement('div');
  root.className = 'character-float-detail';
  const element = document.createElement('div');
  stubBox(element, { x: 100, y: 50, width: 800, height: 600 }, { width: 800, height: 600 });
  const panel = document.createElement('div');
  panel.className = 'character-float-panel';
  panel.dataset.expanded = 'true';
  stubBox(panel, { x: 100, y: 50, width: 200, height: 600 });
  const collapsed = document.createElement('div');
  collapsed.className = 'character-float-panel';
  stubBox(collapsed, { x: 700, y: 50, width: 200, height: 600 });
  root.append(panel, element, collapsed);
  document.body.append(root);
  try {
    expect(resolveAssemblyViewportFitArea(element, null, true)).toEqual({ x: 208, y: 0, width: 592, height: 600 });
  } finally {
    root.remove();
  }
});

it('ignores legacy shell hosts that no longer own stage space', () => {
  const element = viewport();
  const bottomWorkspace = document.createElement('div');
  bottomWorkspace.dataset.testid = 'bottom-workspace';
  stubBox(bottomWorkspace, { x: 100, y: 400, width: 800, height: 250 });
  const dock = document.createElement('div');
  dock.dataset.testid = 'resource-activity-dock';
  dock.dataset.resourceDrawerOpen = 'true';
  const drawer = document.createElement('div');
  drawer.dataset.testid = 'resource-activity-drawer';
  stubBox(drawer, { x: 100, y: 50, width: 360, height: 600 });
  document.body.append(bottomWorkspace, dock, drawer);
  try {
    expect(resolveAssemblyViewportFitArea(element, null)).toEqual({ x: 0, y: 0, width: 800, height: 600 });
  } finally {
    element.remove();
    bottomWorkspace.remove();
    dock.remove();
    drawer.remove();
  }
});
