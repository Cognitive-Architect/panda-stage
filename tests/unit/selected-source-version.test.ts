import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { copyScopedSelectedSource, matchesSelectedSourceSync, selectedSourceVersion } from '../../src/main/services/selected-source-version';

it('uses the same native parent canonical spelling as the async selection, never realpaths the selected leaf', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'selected-source-version-'));
  const file = path.join(root, 'frame.fla');
  writeFileSync(file, 'selected');
  const version = selectedSourceVersion(lstatSync(file, { bigint: true }));
  // Model the Windows native realpath expansion of an 8.3 directory
  // spelling that the JavaScript realpathSync walker leaves unchanged.
  const nativeParent = path.join(path.dirname(root), 'expanded-native-parent');
  const native = vi.spyOn(realpathSync, 'native').mockReturnValue(nativeParent);
  try {
    expect(matchesSelectedSourceSync(file, version, path.join(nativeParent, 'frame.fla'))).toBe(true);
    expect(native).toHaveBeenCalledExactlyOnceWith(root);
    expect(matchesSelectedSourceSync(file, version, path.join(root, 'frame.fla'))).toBe(false);
    writeFileSync(file, 'replacement bytes');
    expect(matchesSelectedSourceSync(file, version, path.join(nativeParent, 'frame.fla'))).toBe(false);
  } finally {
    native.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it('rejects and preserves a same-inode output mutation after the copy writer closes', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'selected-destination-version-'));
  const source = path.join(root, 'source'), dest = path.join(root, 'dest');
  try {
    const expected = Buffer.from('verified-bytes'), foreign = Buffer.from('modified-bytes');
    writeFileSync(source, expected);
    const unverified = vi.fn();
    let calls = 0;
    await expect(copyScopedSelectedSource(source, dest, () => {}, () => {
      if (++calls === 5) writeFileSync(dest, foreign);
    }, { expectedSha256: createHash('sha256').update(expected).digest('hex'), onUnverifiedFile: unverified })).rejects.toThrow();
    expect(unverified).toHaveBeenCalledWith(dest);
    expect(readFileSync(dest)).toEqual(foreign);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
