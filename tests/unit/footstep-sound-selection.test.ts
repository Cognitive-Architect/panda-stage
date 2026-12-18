import { expect, it } from 'vitest';
import { findFootstepSounds, footstepSoundCatalog } from '../../src/domain/services/FootstepSoundSelection';
import type { AudioAsset } from '../../src/domain';
import { buildProject } from './domain/testProject';

it('uses independent material, intensity and distance choices without substituting the wrong recording', () => {
  const asset = (name: string, keywords: string[], durationMs = 400): AudioAsset => ({
    id: crypto.randomUUID(), name, kind: 'audio', durationMs, mimeType: 'audio/wav',
    relativePath: `assets/${name}.wav`, sha256: 'a'.repeat(64), keywords,
  });
  const closeSoft = asset('near-soft', ['材质:木板', '力度:轻', '距离:近']);
  const farSoft = asset('far-soft', ['material:木板', 'force:轻', 'distance:远']);
  const farHard = asset('far-hard', ['材质：木板', '力度：重', '距离：远']);
  const tile = asset('tile', ['材质:地砖', '力度:重', '距离:远']);
  const truncated = asset('truncated', ['材质:木板', '力度:重', '距离:远'], 149);
  const project = buildProject();
  const catalog = footstepSoundCatalog({ ...project, assets: [...project.assets, closeSoft, farSoft, farHard, tile, truncated] }, 150);
  expect(findFootstepSounds(catalog, { material: '木板', force: '轻' })).toEqual([closeSoft, farSoft]);
  expect(findFootstepSounds(catalog, { material: '木板', force: '重', distance: '远' })).toEqual([farHard]);
  expect(findFootstepSounds(catalog, { material: '地砖', force: '重', distance: '远' })).toEqual([tile]);
  expect(findFootstepSounds(catalog, { material: '木板', force: '重', distance: '近' })).toEqual([]);
});
