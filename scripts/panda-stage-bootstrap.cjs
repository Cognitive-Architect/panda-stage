const { app } = require('electron');
const path = require('node:path');

// A packaged command must never initialize a second editor or take ownership
// of the existing project. Only the fixed shipped CLI can run in this mode.
if (app.isPackaged && process.argv[1] === '--panda-stage-cli') {
  const { runDesktopAutomationCli } = require(path.join(process.resourcesPath, 'automation', 'panda-live.cjs'));
  const args = process.argv.slice(process.argv[2] === '--' ? 3 : 2);
  void runDesktopAutomationCli(args).then(code => app.exit(code), error => {
    console.error('Could not write the Panda Stage CLI result:', error.message);
    app.exit(1);
  });
} else {
  require('../dist-electron/main/index.js');
}
