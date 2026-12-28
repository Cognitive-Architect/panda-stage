import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const manifestName = 'arsenal-vision-package.json';

// Exercise the actual Windows installer with tiny stand-ins for the three
// package files; ONNX execution is separately covered by encoder contracts.
it.skipIf(process.platform !== 'win32')('stages a local version, preserves previous bytes on failed replacement, and uninstalls reversibly', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-model-install-'));
  const destination = path.join(root, 'model');
  const script = path.resolve('scripts/install-arsenal-vision.ps1');
  const launch = (...args: string[]) => exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Destination', destination, ...args,
  ], { timeout: 20000 });
  const source = async (revision: string) => {
    const directory = path.join(root, revision);
    await mkdir(directory);
    const files: Record<string, { bytes: number; sha256: string }> = {};
    for (const name of ['visual.onnx', 'text.onnx', 'vocab.txt']) {
      const content = Buffer.from(revision + ':' + name);
      await writeFile(path.join(directory, name), content);
      files[name] = { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
    }
    const manifest = path.join(directory, manifestName);
    await writeFile(manifest, JSON.stringify({ format: 'panda-stage-chinese-clip-onnx-v1', revision, files }));
    return { directory, manifest, args: ['-FromDirectory', directory, '-PackageManifest', manifest] };
  };
  const knowledge = path.join(root, 'selected-knowledge.sqlite');
  try {
    await writeFile(knowledge, 'keep director decisions');
    const a = await source('local-a'), b = await source('local-b');
    await launch(...a.args);
    expect(JSON.parse(await readFile(path.join(destination, manifestName), 'utf8'))).toMatchObject({ revision: 'local-a' });
    expect(await readFile(path.join(destination, 'visual.onnx'), 'utf8')).toBe('local-a:visual.onnx');
    // Alternate packages are explicit and do not silently replace one another.
    await expect(launch(...b.args)).rejects.toThrow();
    // Corrupt the last file after the package's declared checksum was made.
    // The verified earlier files must never become a partially active mix.
    await writeFile(path.join(b.directory, 'text.onnx'), 'bad replacement');
    await expect(launch(...b.args, '-Replace')).rejects.toThrow();
    expect(JSON.parse(await readFile(path.join(destination, manifestName), 'utf8'))).toMatchObject({ revision: 'local-a' });
    expect(await readFile(path.join(destination, 'visual.onnx'), 'utf8')).toBe('local-a:visual.onnx');
    expect((await readdir(root)).filter(name => name.startsWith('model.stage-') || name.startsWith('model.backup-'))).toEqual([]);
    await writeFile(path.join(b.directory, 'text.onnx'), 'local-b:text.onnx');
    await launch(...b.args, '-Replace');
    expect(await readFile(path.join(destination, 'visual.onnx'), 'utf8')).toBe('local-b:visual.onnx');
    const backups = (await readdir(root)).filter(name => name.startsWith('model.backup-'));
    expect(backups).toHaveLength(1);
    const backup = path.join(root, backups[0]!);
    expect(await readFile(path.join(backup, 'visual.onnx'), 'utf8')).toBe('local-a:visual.onnx');
    expect(await readFile(path.join(backup, 'text.onnx'), 'utf8')).toBe('local-a:text.onnx');
    await launch('-Uninstall');
    expect((await readdir(root)).includes('model')).toBe(false);
    expect((await readdir(root)).filter(name => name.startsWith('model.backup-'))).toHaveLength(2);
    await launch('-FromDirectory', backup, '-PackageManifest', path.join(backup, manifestName));
    expect(await readFile(path.join(destination, 'visual.onnx'), 'utf8')).toBe('local-a:visual.onnx');
    expect(await readFile(knowledge, 'utf8')).toBe('keep director decisions');
    expect(await readFile(path.join(a.directory, 'visual.onnx'), 'utf8')).toBe('local-a:visual.onnx');
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);

it.skipIf(process.platform !== 'win32')('refuses accidental profile and mixed-file directories even on explicit replace or uninstall', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-model-guard-'));
  const script = path.resolve('scripts/install-arsenal-vision.ps1');
  const launch = (destination: string, ...args: string[]) => exec('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Destination', destination, ...args,
  ], { timeout: 20000 });
  try {
    const profile = path.join(root, 'profile'), mixed = path.join(root, 'mixed'), source = path.join(root, 'source');
    await Promise.all([mkdir(profile), mkdir(mixed), mkdir(source)]);
    await writeFile(path.join(profile, 'knowledge.sqlite'), 'director corrections');
    await writeFile(path.join(mixed, 'visual.onnx'), 'old model');
    await writeFile(path.join(mixed, 'unknown.txt'), 'user notes');
    const files: Record<string, { bytes: number; sha256: string }> = {};
    for (const name of ['visual.onnx', 'text.onnx', 'vocab.txt']) {
      const value = Buffer.from('replacement:' + name);
      await writeFile(path.join(source, name), value);
      files[name] = { bytes: value.length, sha256: createHash('sha256').update(value).digest('hex') };
    }
    const manifest = path.join(source, manifestName);
    await writeFile(manifest, JSON.stringify({ format: 'panda-stage-chinese-clip-onnx-v1', revision: 'local-new', files }));
    for (const directory of [profile, mixed]) {
      await expect(launch(directory, '-FromDirectory', source, '-PackageManifest', manifest, '-Replace')).rejects.toThrow(/dedicated model package/i);
      await expect(launch(directory, '-Uninstall')).rejects.toThrow(/dedicated model package/i);
    }
    expect(await readdir(profile)).toEqual(['knowledge.sqlite']);
    expect((await readdir(mixed)).sort()).toEqual(['unknown.txt', 'visual.onnx']);
    expect(await readFile(path.join(profile, 'knowledge.sqlite'), 'utf8')).toBe('director corrections');
    expect(await readFile(path.join(mixed, 'unknown.txt'), 'utf8')).toBe('user notes');
    expect(await readFile(path.join(mixed, 'visual.onnx'), 'utf8')).toBe('old model');
    expect((await readdir(root)).sort()).toEqual(['mixed', 'profile', 'source']);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);

it.skipIf(process.platform !== 'win32')('holds verified earlier staged contents stable while the final file hash is computed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-model-stage-pin-'));
  const destination = path.join(root, 'model'), source = path.join(root, 'source');
  const installer = path.resolve('scripts/install-arsenal-vision.ps1');
  const driver = path.join(root, 'driver.ps1'), manifest = path.join(source, manifestName);
  try {
    await mkdir(source);
    const files: Record<string, { bytes: number; sha256: string }> = {};
    for (const name of ['visual.onnx', 'text.onnx', 'vocab.txt']) {
      const value = Buffer.from('verified:' + name);
      await writeFile(path.join(source, name), value);
      files[name] = { bytes: value.length, sha256: createHash('sha256').update(value).digest('hex') };
    }
    await writeFile(manifest, JSON.stringify({ format: 'panda-stage-chinese-clip-onnx-v1', revision: 'local-pin', files }));
    // The real cmdlet hashes the file, then simulate an independent writer
    // attempting to replace an earlier staged member during the last hash.
    // This test-only caller injects the race without adding a production hook.
    await writeFile(driver, String.raw`param([string]$Installer, [string]$Destination, [string]$Source, [string]$Manifest)
$ErrorActionPreference = 'Stop'
function Get-FileHash {
  param([string]$Algorithm, [string]$LiteralPath, [IO.Stream]$InputStream)
  if ($InputStream) {
    $file = $InputStream.Name
    $result = Microsoft.PowerShell.Utility\Get-FileHash -Algorithm $Algorithm -InputStream $InputStream
  } else {
    $file = $LiteralPath
    $result = Microsoft.PowerShell.Utility\Get-FileHash -Algorithm $Algorithm -LiteralPath $LiteralPath
  }
  if (($file -like '*.stage-*\text.onnx')) {
    try { [IO.File]::WriteAllText((Join-Path ([IO.Path]::GetDirectoryName($file)) 'vocab.txt'), 'tampered:vocab.txt') }
    catch { Write-Output 'Writer was blocked.' | Out-Null }
  }
  return $result
}
& $Installer -Destination $Destination -FromDirectory $Source -PackageManifest $Manifest
`);
    await exec('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driver,
      '-Installer', installer, '-Destination', destination, '-Source', source, '-Manifest', manifest,
    ], { timeout: 20000 });
    expect(await readFile(path.join(destination, 'vocab.txt'), 'utf8')).toBe('verified:vocab.txt');
    expect(await readFile(path.join(destination, 'text.onnx'), 'utf8')).toBe('verified:text.onnx');
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);
