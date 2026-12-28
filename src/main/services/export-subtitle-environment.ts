import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { queryWindowsSubtitleRegistry } from './windows-volume';

const run = promisify(execFile);

/** No font bytes, file names or registry values leave this process. Only a
 * digest enters the cache key. Unknown font locations keep the session key. */
export async function fingerprintSubtitleFonts(directories: string[], configuration: Buffer[], locale: string) {
  const hash = createHash('sha256').update('subtitle-fonts-v1').update(locale);
  for (const data of configuration) hash.update(data);
  for (const [index, directory] of directories.entries()) {
    const folder = await lstat(directory).catch(error => {
      if (index && error.code === 'ENOENT') return;
      throw error;
    });
    if (!folder) continue;
    if (!folder.isDirectory() || folder.isSymbolicLink()) return;
    const names = (await readdir(directory)).filter(name => /\.(?:tt[cf]|ot[cf]|fon|fnt|woff2?)$/iu.test(name)).sort();
    if (!index && !names.length) return;
    const stats = await Promise.all(names.map(name => lstat(path.join(directory, name), { bigint: true })));
    for (const [i, info] of stats.entries()) {
      const name = names[i];
      if (!info.isFile() || info.isSymbolicLink()) return;
      hash.update(JSON.stringify([index, name, String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)]));
    }
  }
  return hash.digest('hex');
}

export async function windowsSubtitleEnvironment(locale: string, queryRegistry = queryWindowsSubtitleRegistry) {
  if (process.platform !== 'win32' || !process.env.SystemRoot || !process.env.LOCALAPPDATA) return;
  const root = process.env.SystemRoot;
  const directories = [path.join(root, 'Fonts'), path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts')];
  const base = '\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\';
  const keys = ['HKLM' + base + 'Fonts', 'HKCU' + base + 'Fonts',
    'HKLM' + base + 'FontSubstitutes', 'HKLM' + base + 'FontLink\\SystemLink'];
  try {
    // Never follow arbitrary paths. External files can change independently
    // of our two directory fingerprints, so keep those renders session-only.
    const external = (value: string) => /[/\\:]/u.test(value) &&
      !directories.some(dir => path.dirname(value).toLowerCase() === dir.toLowerCase());
    const native = await queryRegistry();
    if (native) {
      if (native.files.some(external)) return;
      return await fingerprintSubtitleFonts(directories, [Buffer.from(native.configuration)], locale);
    }

    const registry: Buffer[] = [];
    for (const key of keys) {
      const { stdout } = await run(path.join(root, 'System32', 'reg.exe'), ['query', key], {
        windowsHide: true, timeout: 2500, maxBuffer: 512 * 1024, encoding: 'buffer',
      });
      if (key.endsWith('\\Fonts')) {
        for (const row of stdout.toString('latin1').split(/\r?\n/u)) {
          const value = row.split(/\s+REG_\w+\s+/u)[1]?.trim();
          if (value && external(value)) return;
        }
      }
      registry.push(stdout);
    }
    return await fingerprintSubtitleFonts(directories, registry, locale);
  } catch { return; }
}
