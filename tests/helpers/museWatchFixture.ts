import { ProjectSchema } from '../../src/domain/models/project';
import { confirmMuseCausalBinding, planMuseCausalBinding } from '../../src/domain/scene/museCausalBinding';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { buildProject, IDS } from '../unit/domain/testProject';

/** Synthetic repair-shop example. These are fictional author choices only. */
export function museWatchFixture(options: { acting?: boolean; grips?: boolean; lockedBackdrop?: boolean; handoff?: boolean; linkedChild?: boolean } = {}) {
  const base = buildProject();
  const sourceId = crypto.randomUUID(), sequenceId = crypto.randomUUID(), assetId = crypto.randomUUID();
  const workId = crypto.randomUUID();
  const sha256 = 'a'.repeat(64);
  const names = ['第35章见表', '中场转交', '第80章父亲回来修表'];
  const shots = names.map(name => ({ ...base.shots[0]!, id: crypto.randomUUID(), name, durationMs: 1000,
    layers: base.shots[0]!.layers.map(layer => ({ ...layer, id: crypto.randomUUID(),
      ...(options.lockedBackdrop && layer.id === IDS.layerBg && { locked: true }), ...(layer.id === IDS.layerAsset &&
      { name: '怀表', source: { kind: 'asset' as const, assetId },
        ...(options.grips && { contactMarks: [{ id: crypto.randomUUID(), kind: 'grip', name: '握点', start: { x: 14, y: 3 } }] }) }) })),
    backgroundLayerId: null }));
  const occurrences = shots.map(shot => ({ id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs }));
  if (options.linkedChild) {
    const pair = shots[1]!;
    pair.layers.push({ ...pair.layers[0]!, id: crypto.randomUUID(), name: '临时挂件', zIndex: 4,
      parentKeys: [{ timeMs: 250, parentLayerId: pair.layers[1]!.id }, { timeMs: 750, parentLayerId: null }] });
  }
  const canonical = ProjectSchema.parse({ ...base, assets: [...base.assets,
    { ...base.assets[0], id: assetId, sha256, name: '怀表', usage: 'prop', relativePath: 'assets/watch.png' }],
    shots: shots.map((shot, i) => ({ ...shot, backgroundLayerId: shot.layers[0]!.id, ...(options.acting && i === 1 && {
      layers: shot.layers.map((layer, j) => j !== 1 ? layer : options.handoff ? { ...layer,
        parentKeys: [{ timeMs: 250, parentLayerId: shot.layers[2]!.id }, { timeMs: 750, parentLayerId: null }] }
        : { ...layer, parentLayerId: shot.layers[2]!.id }),
      dialogues: [{ id: crypto.randomUUID(), text: '接住。', startMs: 100, endMs: 500, characterId: IDS.character,
        voiceProfileId: IDS.voiceProfile, speakerLayerId: shot.layers[2]!.id, subtitleStyleId: IDS.subtitle }],
    }) })),
    editorialSequences: [{ id: sequenceId, name: '修表铺', occurrences }] });
  const at = { chapter: '第80章', start: 80, end: 80 };
  const sight = { chapter: '第35章', start: 35, end: 35 };
  const clue = { key: 'watch', text: '谁修过表', claimKeys: ['repair'], occurred: 35, sourceReveal: 80,
    adaptationRevealMs: 2500, knowledge: [{ actor: '妹妹', atMs: 200, opportunity: '见到怀表' },
      { actor: '妹妹', atMs: 2500, opportunity: '父亲亲口说明', state: 'confirmed' }],
    cues: names.map((reference, i) => ({ channel: 'picture', atMs: i === 2 ? 2500 : i * 1000 + 200,
      storyFunction: ['first-sight', 'handover', 'reversal'][i], reference, disposition: i ? 'check' : 'intentional-early' })) };
  let project = ProjectSchema.parse({ ...canonical, genesisScriptSources: [{ id: sourceId, name: '试演',
    shots: canonical.shots.map(shot => ({ shotId: shot.id, scriptName: shot.name, name: shot.name, durationMs: shot.durationMs,
      stagingIntent: '修表', layerIds: shot.layers.map(row => row.id), dialogues: [], performances: [], snapshot: stableReceiptJson(shot) })),
    adaptation: { workId, version: 'V1', title: '修表铺', readThrough: at,
      excerpts: [{ key: 'seen', at: sight, text: '妹妹见表' }, { key: 'reveal', at, text: '父亲回来修过表' }],
      claims: [{ key: 'repair', kind: 'fact', sourceKeys: ['seen','reveal'], text: '修表' }],
      clues: [clue, { ...clue, key: 'effect', text: '后续行动', dependsOn: ['watch'], knowledge: [], cues: [] },
        { ...clue, key: 'guess', text: '可能关联', knowledge: [], cues: [] }],
      links: shots.map((_, i) => ({ block: i + 1, sourceKeys: ['seen','reveal'], clueKeys: ['watch'], action: 'keep', reason: names[i] })) },
    adaptationBindings: shots.map((shot, index) => ({ index, shotId: shot.id })),
    originalPictureAssets: shots.map(shot => ({ shotId: shot.id, layerId: shot.layers[1]!.id, assetId, sha256 })),
  }] });
  const requests = shots.map((shot, i) => ({ sourceId, sourceVersion: 'V1', sequenceId, operationId: crypto.randomUUID(),
    binding: { clueKey: 'watch', cueIndex: i, occurrenceId: occurrences[i]!.id, shotId: shot.id,
      takeId: null, targetId: shot.layers[1]!.id, role: 'prop' as const, reason: names[i]!, mustKeep: true } }));
  for (const request of requests) {
    const plan = planMuseCausalBinding(project, request);
    project = confirmMuseCausalBinding(project, request, plan.proof).project;
  }
  const review = { sourceVersion: 'V1', sequenceId, affectedOccurrenceIds: [occurrences[1]!.id], operation: 'delete-scene' as const, bindings: [] };
  return { project, requests, sourceId, sequenceId, assetId, occurrences, review, workId };
}
