import path from 'node:path';

// A fresh Windows runner may spend up to 15 s compiling the native probe.
// Populate its shared executable cache once, before the shard starts workers.
export default async function setup() {
  if (process.platform !== 'win32' || !process.env.CI) return;
  const { disposeWindowsNativeHelper, queryWindowsFileAvailability } =
    await import('../../src/main/services/windows-volume');
  const start = performance.now();
  // The desktop helper unrefs its pipes and timers. Before workers exist,
  // keep Node alive until the probe replies or its own timeout fires.
  const progress = setInterval(() => console.log('Waiting for Windows volume probe…'), 10_000);
  try {
    const state = await queryWindowsFileAvailability(path.resolve('scripts/windows-volume.cs'));
    console.log('Windows volume probe', state, Math.round(performance.now() - start), 'ms');
  } finally {
    clearInterval(progress);
    disposeWindowsNativeHelper();
  }
}
