// A static module graph is fetched before its first dependency is evaluated.
// Let Main initialize while this page evaluates its editor dependencies.
window.pandaStagePort?.modulesLoaded();
