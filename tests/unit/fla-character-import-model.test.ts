import { describe, expect, it } from 'vitest';
import type { FlaRenderableTargetCatalogEntry } from '../../src/shared/fla-static-snapshot-api';
import {
  getCharacterImportEntries,
  getMultiPoseImportEntries,
  getSelectableCharacterImportCandidateCount,
  getUniqueCharacterImportCandidate,
} from '../../src/renderer/features/fla-import/fla-character-import-model';

function entry(
  suffix: string,
  kind: FlaRenderableTargetCatalogEntry['target']['kind'],
  previewSupported = true,
  isBlank = false,
  renderTargetId = `fla-render-target-${suffix}`,
  catalogRole?: FlaRenderableTargetCatalogEntry['catalogRole'],
): FlaRenderableTargetCatalogEntry {
  return {
    target: {
      renderTargetId,
      kind,
      userLabel: `Candidate ${suffix}`,
      frameCount: 1,
      compatibility: [],
    },
    previewSupported,
    isBlank,
    ...(catalogRole ? { catalogRole } : {}),
    ...(!previewSupported ? { unsupportedReason: 'Unsupported fixture.' } : {}),
  };
}

describe('F1-04 character target selection', () => {
  it('keeps Scene targets and supported initial-frame Graphic roots referenced by the Scene', () => {
    const scene = entry('scene0001', 'scene');
    const graphic = entry('graphic01', 'graphic-symbol');
    const com2 = entry(
      'com2', 'graphic-symbol', true, false,
      'fla-render-target-e5db7116dc714b4d5dd6d71a8a711899bfd1d9d28efb9a3974978657b2d885fe',
      'scene-referenced-graphic',
    );
    const com12 = entry(
      'com12', 'graphic-symbol', true, false,
      'fla-render-target-43c0a17a5afe9d43579b7e14d0b40cc6b788defbb79afa6a2704c235c8c6324e',
      'scene-referenced-graphic',
    );
    const unsupportedCom20 = entry(
      'com20', 'graphic-symbol', false, false,
      'fla-render-target-c9dd05a67121cb1500b7ff28946b1aaefe374a04e242655ad818103dacaaabea',
      'scene-referenced-graphic',
    );
    const referencedRoot = entry(
      'other-root', 'graphic-symbol', true, false,
      'fla-render-target-other-root0000',
      'scene-referenced-graphic',
    );
    const timeline = entry('timeline1', 'timeline');

    expect(getCharacterImportEntries([
      scene, graphic, com2, com12, unsupportedCom20, referencedRoot,
      { ...referencedRoot, target: { ...referencedRoot.target, frameCount: 2, selectedFrameIndex: 1 } },
      timeline,
    ])).toEqual([scene, com2, com12, referencedRoot]);
  });

  it('auto-prepares the only supported, nonblank Scene candidate', () => {
    const supported = entry('scene0001', 'scene');
    const unsupported = entry('scene0002', 'scene', false);
    const blank = entry('scene0003', 'scene', true, true);
    const nonScene = entry('graphic01', 'graphic-symbol');
    const entries = [supported, unsupported, blank, nonScene];

    expect(getUniqueCharacterImportCandidate(entries)).toBe(supported);
    expect(getSelectableCharacterImportCandidateCount(entries)).toBe(1);
  });

  it('preserves unavailable authored Graphic rows for diagnosis without treating them as selectable', () => {
    const good = entry('good0001', 'graphic-symbol', true, false, undefined, 'scene-referenced-graphic');
    const unsupported = entry('unsupported0001', 'graphic-symbol', false, false, undefined, 'scene-referenced-graphic');
    const blank = entry('blank0001', 'graphic-symbol', true, true, undefined, 'scene-referenced-graphic');
    const input = [good, unsupported, blank];
    expect(getMultiPoseImportEntries(input)).toEqual(input);
    expect(getSelectableCharacterImportCandidateCount(input)).toBe(1);
    expect(getUniqueCharacterImportCandidate(input)).toBe(good);
  });

  it('requires user choice when more than one supported Scene is present', () => {
    const first = entry('scene0001', 'scene');
    const second = entry('scene0002', 'scene');

    expect(getUniqueCharacterImportCandidate([first, second])).toBeNull();
    expect(getSelectableCharacterImportCandidateCount([first, second])).toBe(2);
  });

  it('does not accept a Graphic without a Scene reference', () => {
    const graphic = entry(
      'com2', 'graphic-symbol', true, false,
      'fla-render-target-e5db7116dc714b4d5dd6d71a8a711899bfd1d9d28efb9a3974978657b2d885fe',
    );
    expect(getCharacterImportEntries([graphic])).toEqual([]);
  });
});
