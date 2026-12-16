import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { fingerprintSubtitleFonts } from '../../src/main/services/export-subtitle-environment';

it('accounts for font files, fallback registrations and locale without depending on unrelated files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-fonts-'));
  try {
    const stamp = (configuration = 'default', locale = 'zh-CN') =>
      fingerprintSubtitleFonts([root, path.join(root, 'missing-user-fonts')], [Buffer.from(configuration)], locale);
    expect(await stamp()).toBeUndefined();
    const font = path.join(root, 'source.ttc');
    await writeFile(font, 'original');
    const original = await stamp();
    expect(original).toHaveLength(64);
    await writeFile(path.join(root, 'unrelated.txt'), 'ignored');
    expect(await stamp()).toBe(original);
    expect(await stamp('different')).not.toBe(original);
    expect(await stamp('default', 'zh-TW')).not.toBe(original);
    await writeFile(font, 'replacement');
    expect(await stamp()).not.toBe(original);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
