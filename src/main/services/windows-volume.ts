import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runProbe(exe: string, args: string[], directory: string) {
  const { stdout } = await execFileAsync(exe, args, {
    env: { ...process.env, PANDA_STAGE_EXPORT_VOLUME_PATH: directory },
    windowsHide: true, timeout: 5_000, maxBuffer: 1_024,
  });
  return stdout;
}

function volumeDetails(reply: string) {
  const [driveType, fileSystem, extra] = reply.trim().split('|');
  if (!driveType || !fileSystem || extra !== undefined) throw new Error('Windows returned incomplete volume details.');
  return { driveType, fileSystem };
}

/** Inspect the current mount on every call, including immediately before committing the file. */
export async function inspectWindowsVolume(directory: string, run = runProbe, resources = process.resourcesPath) {
  if (resources) {
    try {
      return volumeDetails(await run(path.join(resources, 'volume-probe.exe'), [], directory));
    } catch { /* Missing helper, runtime or mount information. Try the system tools below. */ }
  }
  const source = await readFile(path.resolve(__dirname, '../../../scripts/windows-volume.cs'), 'utf8').catch(() => '');
  const script = `
$ErrorActionPreference = 'Stop'
$folder = $env:PANDA_STAGE_EXPORT_VOLUME_PATH
try {
  Add-Type -TypeDefinition @'
${source}
'@
  [Console]::Out.Write([PandaVolume]::Read($folder))
} catch {
  $volumes = @(Get-Volume -FilePath $folder -ErrorAction Stop)
  if ($volumes.Count -ne 1) { exit 21 }
  [Console]::Out.Write($volumes[0].DriveType.ToString() + '|' + $volumes[0].FileSystem)
}
`;
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return volumeDetails(await run(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], directory));
}
