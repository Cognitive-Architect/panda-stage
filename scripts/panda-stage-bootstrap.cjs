const { app } = require('electron');
const path = require('node:path');

// The fixed packaged CLI can request a cold desktop launch in a separate process.
// The CLI process itself never joins or opens a Project.
if (app.isPackaged && process.argv[1] === '--panda-stage-cli') {
  const { runDesktopAutomationCli, startPackagedEditor } = require(path.join(process.resourcesPath, 'automation', 'panda-live.cjs'));
  const args = process.argv.slice(process.argv[2] === '--' ? 3 : 2);
  const startEditor = process.platform === 'win32' ? startPackagedEditor : undefined;
  void runDesktopAutomationCli(args, process.stdout, process.stdin, startEditor).then(code => app.exit(code), error => {
    console.error('Could not write the Panda Stage CLI result:', error.message);
    app.exit(1);
  });
} else if (app.isPackaged && process.platform === 'win32' && !process.env.VITE_DEV_SERVER_URL &&
           process.env.PANDA_STAGE_GATE_A !== '1' && process.env.PANDA_STAGE_ISSUE762_PROFILE !== '1') {
  const { launchEditor } = require('../dist-electron/main/start-editor.js');
  launchEditor(() => require('../dist-electron/main/bundle.js'));
} else if (app.isPackaged || process.env.PANDA_STAGE_MAIN_BUNDLE === '1') {
  require('../dist-electron/main/bundle.js')();
} else {
  require('../dist-electron/main/index.js');
}
