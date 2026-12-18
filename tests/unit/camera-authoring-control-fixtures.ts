import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, vi } from 'vitest';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { shotStore } from '../../src/renderer/stores/shotStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OVR_A = '34000000-0000-4000-8000-000000000001';

const OVR_B = '34000000-0000-4000-8000-000000000002';

let mountedRoot: Root | null = null;

let mountedContainer: HTMLDivElement | null = null;

function mountElement(element: React.JSX.Element): HTMLDivElement {
  unmountElement();
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => {
    mountedRoot!.render(element);
  });
  return mountedContainer;
}

function rerenderElement(element: React.JSX.Element): void {
  if (!mountedRoot) throw new Error('Expected mounted root');
  act(() => {
    mountedRoot!.render(element);
  });
}

function unmountElement(): void {
  if (mountedRoot) {
    act(() => {
      mountedRoot!.unmount();
    });
    mountedRoot = null;
  }
  if (mountedContainer) {
    mountedContainer.remove();
    mountedContainer = null;
  }
}

function openDetails(details: HTMLDetailsElement): void {
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
}

function closeDetails(details: HTMLDetailsElement): void {
  act(() => {
    details.open = false;
    details.dispatchEvent(new Event('toggle'));
  });
}

function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
}

export function registerRegressionCleanup(): void {
  afterEach(() => {
    unmountElement();
    shotStore.selectCameraOverride(null);
    timelineUiStore.seek(0, 10_000);
    vi.restoreAllMocks();
  });
}

export { OVR_A, OVR_B, closeDetails, mountElement, openDetails, rerenderElement, setNativeValue };
