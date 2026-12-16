// Happy DOM has a window but intentionally does not implement Canvas2D.
// Initialize upstream Paper in its supported headless mode for geometry tests;
// restore the test window before importing any application or test code.
const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
if (originalSelf?.configurable && typeof document !== 'undefined') {
  Object.defineProperty(globalThis, 'self', { configurable: true, value: undefined });
  try {
    await import('paper/dist/paper-core');
  } finally {
    Object.defineProperty(globalThis, 'self', originalSelf);
  }
}

export {};
