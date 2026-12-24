import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LocalDialogueRecognition, parseLocalRecognition } from '../../src/main/services/LocalDialogueRecognition';

describe('local dialogue recognition boundaries', () => {
  it('retains only engine token starts, not inferred word ends', () => {
    expect(parseLocalRecognition('{"text":"你好","tokens":["你","好"],"timestamps":[0.1,0.8]}', 1000))
      .toEqual({ text: '你好', tokenStarts: [{ token: '你', startMs: 100 }, { token: '好', startMs: 800 }] });
    expect(() => parseLocalRecognition('{"text":"你好","tokens":["你"],"timestamps":[1]}', 1000)).toThrow();
    expect(() => parseLocalRecognition('{"text":"你好","tokens":["你"],"timestamps":[0.1,0.2]}', 1000)).toThrow();
    expect(() => parseLocalRecognition('{"text":"你好","tokens":["你","好"],"timestamps":[0.8,0.1]}', 1000)).toThrow();
  });
  it('refuses missing, undeclared or invalid runtime contents before reading a recording', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'panda-asr-test-'));
    try {
      const service = new LocalDialogueRecognition(directory, 'must-not-run');
      const recognize = () => service.recognize(directory, { relativePath: 'assets/source.wav', sha256: 'a'.repeat(64) },
        { startMs: 0, endMs: 1000 });
      expect(await recognize()).toEqual({ status: 'unavailable' });
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ engine: 'sherpa-onnx', modelRelease: 'sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03', version: 'fixture',
        files: { 'sherpa-onnx-offline.exe': 'a'.repeat(64), 'model.int8.onnx': 'b'.repeat(64), 'tokens.txt': 'c'.repeat(64) } }));
      await writeFile(path.join(directory, 'sherpa-onnx-offline.exe'), 'unverified executable');
      await writeFile(path.join(directory, 'model.int8.onnx'), 'unverified model');
      await writeFile(path.join(directory, 'tokens.txt'), 'unverified tokens');
      expect(await recognize()).toEqual({ status: 'unavailable' });
      // Correct hashes must pass the manifest check, including the exact
      // dotted model filename. The deliberately missing recording stops
      // execution before either binary is invoked.
      const bytes = { 'sherpa-onnx-offline.exe': 'unverified executable', 'model.int8.onnx': 'unverified model',
        'tokens.txt': 'unverified tokens' };
      const files = Object.fromEntries(Object.entries(bytes).map(([name, content]) =>
        [name, createHash('sha256').update(content).digest('hex')]));
      const manifest = { engine: 'sherpa-onnx', modelRelease: 'sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03',
        version: 'fixture', files };
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
      expect(await recognize()).toEqual({ status: 'recording-changed' });
      // Actual redirects must still be refused when realpath changes the
      // spelling. A Windows junction needs no symlink privilege.
      const alternate = await mkdtemp(path.join(os.tmpdir(), 'panda-asr-link-'));
      try {
        const redirected = path.join(alternate, 'redirected');
        await symlink(directory, redirected, process.platform === 'win32' ? 'junction' : 'dir');
        const parentRedirect = path.join(alternate, 'redirected-parent');
        await symlink(path.dirname(directory), parentRedirect, process.platform === 'win32' ? 'junction' : 'dir');
        for (const location of [redirected, path.join(parentRedirect, path.basename(directory))]) {
          const redirectedService = new LocalDialogueRecognition(location, 'must-not-run');
          expect(await redirectedService.recognize(location, { relativePath: 'assets/source.wav', sha256: 'a'.repeat(64) },
            { startMs: 0, endMs: 1000 })).toEqual({ status: 'unavailable' });
        }
      } finally { await rm(alternate, { recursive: true, force: true }); }
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ ...manifest,
        files: { ...files, '../unexpected.dll': 'a'.repeat(64) } }));
      expect(await recognize()).toEqual({ status: 'unavailable' });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
