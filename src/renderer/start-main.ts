// The first preference read synchronously contacts Chromium. Open that
// connection before Main starts loading its bundle and blocks the reply.
try {
  void window.localStorage.length;
} catch {
  // A blocked storage read must not suppress the startup signal.
}
// The static graph is fetched. Evaluate the editor while Main initializes.
window.pandaStagePort?.modulesLoaded();
export {};
