const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { mkdirSync, rmSync } = require('node:fs');

// Optional optimization. An unpackaged build or a host without the framework
// compiler still checks the same source via PowerShell on every publication.
module.exports = async ({ appOutDir, electronPlatformName }) => {
  if (electronPlatformName !== 'win32' || process.platform !== 'win32') return;
  // Optional x64 helper. A separate directory keeps Windows PATHEXT from
  // resolving a normal panda-live command to the read-only client.
  if (process.env.PANDA_STAGE_ZIG) {
    const dir = path.join(appOutDir, 'resources', 'automation', 'native');
    mkdirSync(dir, { recursive: true });
    const client = path.join(dir, 'panda-live.exe');
    const compiled = spawnSync(process.env.PANDA_STAGE_ZIG,
      ['cc', '-target', 'x86_64-windows-gnu', '-municode', '-Os', '-s',
        path.join(__dirname, 'panda-live.c'), '-lws2_32', '-o', client],
      { windowsHide: true, encoding: 'utf8', timeout: 120000 });
    if (compiled.status !== 0) {
      rmSync(client, { force: true });
      console.warn('Keeping panda-live.cmd only.', compiled.error?.message || compiled.stderr);
    }
  }

  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const output = path.join(appOutDir, 'resources', 'volume-probe.exe');
  const result = spawnSync(compiler, ['/nologo', '/optimize+', '/target:exe', '/out:' + output,
    path.join(__dirname, 'windows-volume.cs')], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) console.warn('Using the PowerShell volume check.', result.error?.message || result.stdout);
};
