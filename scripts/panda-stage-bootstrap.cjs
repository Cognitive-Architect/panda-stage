const { app } = require('electron');
const path = require('node:path');

// The fixed packaged CLI can request a cold desktop launch in a separate process.
// The CLI process itself never joins or opens a Project.
if (app.isPackaged && process.argv[1] === '--panda-stage-cli') {
  const { runDesktopAutomationCli } = require(path.join(process.resourcesPath, 'automation', 'panda-live.cjs'));
  const args = process.argv.slice(process.argv[2] === '--' ? 3 : 2);
  const startEditor = process.platform !== 'win32' ? undefined : () => new Promise((resolve, reject) => {
    // Do not forward user arguments or shell text to the editor.
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, [], { detached: true, stdio: 'ignore' });
    child.on('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child.pid); });
  });
  void runDesktopAutomationCli(args, process.stdout, process.stdin, startEditor).then(code => app.exit(code), error => {
    console.error('Could not write the Panda Stage CLI result:', error.message);
    app.exit(1);
  });
} else {
  require('../dist-electron/main/index.js');
}
