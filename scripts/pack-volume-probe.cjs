const { spawnSync } = require('node:child_process');
const path = require('node:path');

// Optional optimization. An unpackaged build or a host without the framework
// compiler still checks the same source via PowerShell on every publication.
module.exports = async ({ appOutDir, electronPlatformName }) => {
  if (electronPlatformName !== 'win32' || process.platform !== 'win32') return;
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const output = path.join(appOutDir, 'resources', 'volume-probe.exe');
  const result = spawnSync(compiler, ['/nologo', '/optimize+', '/target:exe', '/out:' + output,
    path.join(__dirname, 'windows-volume.cs')], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) console.warn('Using the PowerShell volume check.', result.error?.message || result.stdout);
};
