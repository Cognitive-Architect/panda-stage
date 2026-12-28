import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { matchesSelectedSourceSync, selectedSourceVersion } from '../../src/main/services/selected-source-version';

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
