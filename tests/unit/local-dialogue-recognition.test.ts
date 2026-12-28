import { refineLocalCues } from '../../src/main/services/local-forced-alignment';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LocalDialogueRecognition, parseLocalRecognition } from '../../src/main/services/LocalDialogueRecognition';
import { localDialogueCues } from '../../src/shared/local-dialogue-timing';

describe('local dialogue recognition boundaries', () => {
  it('keeps forced alignment on the source clock and rejects partial, unknown or broken intervals', () => {
    const cue = { text: '继续', startMs: 1200, endMs: 1850 };
    const grid = ['name = "words"', 'xmin = 0', 'xmax = 1.0000', 'intervals: size = 4',
      'intervals [1]:', 'xmin = 0.0000', 'xmax = 0.2300', 'text = ""',
      'intervals [2]:', 'xmin = 0.2300', 'xmax = 0.4500', 'text = "继"',
      'intervals [3]:', 'xmin = 0.4500', 'xmax = 0.8100', 'text = "续"',
      'intervals [4]:', 'xmin = 0.8100', 'xmax = 1.0000', 'text = ""'].join('\r\n');
    const read = (value: string) => refineLocalCues(value, [cue], 1000, 2000);
    expect(read(grid)).toEqual([{ text: '继续', startMs: 1230, endMs: 1810 }]);
    expect(read(grid.replace('续', '<unk>'))).toBeUndefined();
    expect(read(grid.replace('0.8100', '0.9900'))).toBeUndefined();
    expect(read(grid.split('intervals [4]')[0]!)).toBeUndefined();
    expect(read(grid.replace('继', '续'))).toBeUndefined();
    expect(refineLocalCues(grid, [cue], 1000, 1780)).toBeUndefined();
  });
  it('ignores an already cancelled request before attempting to read the model', async () => {
    const service = new LocalDialogueRecognition('missing-engine', 'must-not-run');
    expect(await service.recognize('missing-project', { relativePath: 'assets/source.wav', sha256: 'a'.repeat(64) },
      { startMs: 0, endMs: 1000 }, AbortSignal.abort())).toEqual({ status: 'cancelled' });
  });
  it('joins split Zipformer byte tokens and keeps a measured pause on the source clock', () => {
    const result = { text: '对我',
      tokenStarts: [{ token: '▁ƌŕş', startMs: 1210 }, { token: '▁ƍ', startMs: 1340 },
        { token: 'ĩ', startMs: 1380 }, { token: 'Ĵ', startMs: 1420 }],
      pauses: [[1590, 1890] as [number, number]] };
    const read = (value = result) => localDialogueCues(value, 1000, 2000);
    expect(read()).toEqual([{ text: '对我', startMs: 1210, endMs: 1590 }]);
    expect(read({ ...result, tokenStarts: result.tokenStarts.slice(0, -1) })).toEqual([]);
    expect(read({ ...result, text: '对她' })).toEqual([]);
    expect(read({ ...result, pauses: [] })).toEqual([]);
    expect(read({ ...result, pauses: [[1590, 2200]] })).toEqual([]);
  });

  it('retains both repetitions and never stretches a phrase over a long rest', () => {
    const result = { text: '继续继续', tokenStarts: [...'继续继续'].map((token, i) =>
      ({ token, startMs: [100, 260, 5100, 5370][i]! })), pauses: [[510, 4900], [5660, 6000]] as [number, number][] };
    expect(localDialogueCues(result, 0, 6000)).toEqual([
      { text: '继续', startMs: 100, endMs: 510 }, { text: '继续', startMs: 5100, endMs: 5660 },
    ]);
    expect(localDialogueCues({ ...result, pauses: [[5660, 6000]] }, 0, 6000)).toEqual([]);
    expect(localDialogueCues({ ...result, pauses: [[510, 5300]] }, 0, 6000)).toEqual([]);
  });

  it('allows CTC lead-in only when the following speech is bounded and corroborated', () => {
    expect(localDialogueCues({ text: '开始继续', tokenStarts: [...'开始继续'].map((token, i) =>
      ({ token, startMs: [160, 460, 900, 1240][i]! })), pauses: [[0, 320], [690, 1130], [1580, 1900]] },
    0, 2000)).toEqual([{ text: '开始', startMs: 160, endMs: 690 }, { text: '继续', startMs: 900, endMs: 1580 }]);
  });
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
