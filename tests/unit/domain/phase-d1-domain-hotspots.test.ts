import { describe, expect, it } from 'vitest';
import {
  findAnimationById,
  findAssetById,
  findCharacterById,
  findLayerById,
  findShotById,
} from '../../../src/domain/selectors/projectCollectionIndex';
import { evaluateFlaGraphicVisual } from '../../../src/domain/evaluate-fla-graphic';
import { resolveCharacterPropOcclusionSplits } from '../../../src/domain/selectors/propOcclusionSplit';
import {
  resolveCompositionAudioClips,
  resolveCompositionDialogues,
} from '../../../src/domain/composition-playback';
import type { FlaGraphicDefinition, Project } from '../../../src/domain';
import { buildProject, IDS } from './testProject';

describe('Phase D1 domain hotspot seams', () => {
  it('finds a new ID in the middle of a large collection before anyone asks for the old ID', () => {
    const assets = Array.from({ length: 17 }, (_, i) => ({ id: String(i), name: 'same.png' }));
    const original = assets[8]!;
    expect(findAssetById(assets, original.id)).toBe(original);
    const replacement = { ...original, id: 'new' };
    assets[8] = replacement;
    expect(findAssetById(assets, replacement.id)).toBe(replacement);
    expect(findAssetById(assets, original.id)).toBeUndefined();
    assets[8] = original;
    expect(findAssetById(assets, original.id)).toBe(original);
    expect(findAssetById(assets, replacement.id)).toBeUndefined();
  });

  it('indexes project collections across shallow project copies and adapts to in-place array mutations', () => {
    const project = buildProject();
    const firstAsset = project.assets[0]!;
    const firstShot = project.shots[0]!;
    const firstLayer = firstShot.layers[0]!;

    expect(findAssetById(project.assets, firstAsset.id)).toBe(firstAsset);
    expect(findShotById(project.shots, firstShot.id)).toBe(firstShot);
    expect(findLayerById(firstShot.layers, firstLayer.id)).toBe(firstLayer);
    expect(findCharacterById(project.characters, project.characters[0]?.id)).toBe(project.characters[0]);
    expect(findAnimationById(project.animations, 'missing')).toBeUndefined();

    // Shallow copy of project keeps the exact same array references
    const renamed: Project = { ...project, name: 'Renamed project' };
    expect(findAssetById(renamed.assets, firstAsset.id)).toBe(firstAsset);

    // In-place array mutation in tests must still resolve newly pushed/replaced items accurately
    const mutableAssets = [...project.assets];
    expect(findAssetById(mutableAssets, firstAsset.id)).toBe(firstAsset);
    const added = { ...firstAsset, id: '99999999-9999-4999-8999-999999999999', name: 'added.png' };
    mutableAssets.push(added);
    expect(findAssetById(mutableAssets, added.id)).toBe(added);
    const replaced = { ...firstAsset, id: '88888888-8888-4888-8888-888888888888', name: 'replaced.png' };
    mutableAssets[0] = replaced;
    expect(findAssetById(mutableAssets, replaced.id)).toBe(replaced);
    expect(findAssetById(mutableAssets, firstAsset.id)).toBeUndefined();
  });

  it('evicts least-recently-used FLA graphic visuals past 512 entries instead of freezing at 256', () => {
    const frames = Array.from({ length: 520 }, (_, ordinal) => ({
      ordinal,
      assetId: IDS.assetBg,
      offset: { x: 0, y: 0 },
      sourceViewport: { x: 0, y: 0, width: 100, height: 100 },
    }));
    const definition = {
      id: '77777777-7777-4777-8777-777777777777',
      kind: 'fla-graphic',
      name: 'ManyFrames',
      source: {
        basename: 'many.fla',
        targetName: 'ManyFrames',
        sourceFps: 24,
        canvas: { width: 100, height: 100 },
        anchor: { x: 50, y: 50 },
      },
      frames,
    } as unknown as FlaGraphicDefinition;

    // Populate 300 distinct frames (> old 256 cliff) — frame 299 MUST be cached!
    const evals: Array<ReturnType<typeof evaluateFlaGraphicVisual>> = [];
    for (let i = 0; i < 300; i++) {
      evals.push(evaluateFlaGraphicVisual({ definition, frameOrdinal: i, mode: 'definition' }));
    }
    expect(evaluateFlaGraphicVisual({ definition, frameOrdinal: 299, mode: 'definition' })).toBe(evals[299]);

    // Touch frame 0 so it becomes MRU, then fill up to 520 entries (> 512 cap)
    const touchedZero = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'definition' });
    expect(touchedZero).toBe(evals[0]);
    for (let i = 300; i < 520; i++) {
      evals.push(evaluateFlaGraphicVisual({ definition, frameOrdinal: i, mode: 'definition' }));
    }
    // Frame 0 was touched recently so it stays cached; frame 1 (oldest) was evicted and recomputed
    expect(evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'definition' })).toBe(evals[0]);
    const recomputedOne = evaluateFlaGraphicVisual({ definition, frameOrdinal: 1, mode: 'definition' });
    expect(recomputedOne).not.toBe(evals[1]);
    expect(recomputedOne).toEqual(evals[1]);

    const edited = { ...definition,
      frames: definition.frames.map(frame => frame.ordinal === 0 ? { ...frame, assetId: IDS.assetChar } : frame),
    };
    for (const current of [edited, definition, edited]) {
      const input = { definition: current, frameOrdinal: 0, mode: 'definition' as const };
      const visual = evaluateFlaGraphicVisual(input);
      expect(visual?.frameAssetId).toBe(current.frames[0]!.assetId);
      expect(visual).toEqual(evaluateFlaGraphicVisual(structuredClone(input)));
    }
  });

  it('fast-exits resolveCharacterPropOcclusionSplits with stable empty maps when no prop is parented', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    const first = resolveCharacterPropOcclusionSplits({
      project,
      shot,
      timeMs: 0,
      layers: shot.layers.map((layer) => ({
        id: layer.id,
        layer,
        effectiveDepth: 0,
        visible: layer.visible,
        opacity: layer.opacity,
        parts: [],
      })),
    });
    const second = resolveCharacterPropOcclusionSplits({
      project,
      shot,
      timeMs: 100,
      layers: shot.layers.map((layer) => ({
        id: layer.id,
        layer,
        effectiveDepth: 0,
        visible: layer.visible,
        opacity: layer.opacity,
        parts: [],
      })),
    });
    expect(first.hiddenPartIdsByCharacterId.size).toBe(0);
    expect(first.frontOverlaysAfterPropId.size).toBe(0);
    expect(first).toBe(second);
  });

  it('caches composition dialogue and audio resolution per (project, shot) pair', () => {
    const base = buildProject();
    const compShotId = '66666666-6666-4666-8666-666666666661';
    const compDefId = '66666666-6666-4666-8666-666666666662';
    const compLayerId = '66666666-6666-4666-8666-666666666663';
    const innerShot = {
      ...base.shots[0]!,
      id: compShotId,
      name: 'CompContent',
      layers: [],
      dialogues: [
        {
          id: '66666666-6666-4666-8666-666666666664',
          text: 'Comp line',
          characterId: base.characters[0]!.id,
          voiceProfileId: base.voiceProfiles[0]!.id,
          startMs: 100,
          endMs: 900,
        },
      ],
      audioClips: [
        {
          id: '66666666-6666-4666-8666-666666666665',
          name: 'CompAudio',
          assetId: base.assets.find((a) => a.kind === 'audio')?.id ?? IDS.assetBg,
          role: 'dialogue' as const,
          startMs: 100,
          endMs: 900,
          offsetMs: 0,
          volume: 1,
        },
      ],
    };
    const rootShot = {
      ...base.shots[0]!,
      layers: [
        ...base.shots[0]!.layers,
        {
          id: compLayerId,
          name: 'CompLayer',
          source: { kind: 'composition' as const, compositionId: compDefId },
          anchor: 'center' as const,
          x: 960,
          y: 540,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          visible: true,
          zIndex: 99,
          locked: false,
          flipX: false,
        },
      ],
    };
    const project = {
      ...base,
      compositions: [
        {
          id: compDefId,
          name: 'Comp',
          width: base.width,
          height: base.height,
          createdAt: base.createdAt,
          updatedAt: base.updatedAt,
          content: innerShot,
        },
      ],
      shots: [rootShot],
    } as unknown as Project;

    const d1 = resolveCompositionDialogues(project, rootShot);
    const d2 = resolveCompositionDialogues(project, rootShot);
    expect(d1).toBe(d2);
    expect(d1.some((d) => d.text === 'Comp line')).toBe(true);

    const a1 = resolveCompositionAudioClips(project, rootShot);
    const a2 = resolveCompositionAudioClips(project, rootShot);
    expect(a1).toBe(a2);
    expect(a1.length).toBeGreaterThanOrEqual(1);

    // The inner edit keeps the same project ID and reuses the outer shot.
    const edited = { ...project, compositions: project.compositions!.map(definition => ({
      ...definition, content: { ...definition.content,
        dialogues: definition.content.dialogues.map(line => ({ ...line, text: 'Edited', startMs: 300 })),
        audioClips: definition.content.audioClips.map(clip => ({ ...clip, startMs: 300, offsetMs: 200 })),
      },
    })) };
    const switched = { ...rootShot, id: '66666666-6666-4666-8666-666666666666', durationMs: 500 };
    for (const [snapshot, shot] of [[edited, rootShot], [edited, switched], [project, rootShot], [edited, rootShot]] as const) {
      const fresh = structuredClone({ snapshot, shot });
      const lines = resolveCompositionDialogues(snapshot, shot);
      const clips = resolveCompositionAudioClips(snapshot, shot);
      expect(lines).toEqual(resolveCompositionDialogues(fresh.snapshot, fresh.shot));
      expect(clips).toEqual(resolveCompositionAudioClips(fresh.snapshot, fresh.shot));
      const startMs = snapshot === edited ? 300 : 100;
      const endMs = shot === switched ? 500 : 900;
      expect(lines.at(-1)).toMatchObject({ text: snapshot === edited ? 'Edited' : 'Comp line', startMs, endMs });
      expect(clips.at(-1)).toMatchObject({ startMs, endMs, offsetMs: snapshot === edited ? 200 : 0 });
    }
  });
});
