import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { copyCompositionPerformanceRange } from '../../src/domain/services/CompositionService';
import { bakeLayerMotionRange } from '../../src/domain/services/ProceduralMotionBakeService';
import { LayerService } from '../../src/domain/services/LayerService';
import { sampleCompositionSource } from '../../src/domain/composition-source-time';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { addCompositionInstance, saveCompositionContent, sealComposition, setCompositionTiming } from '../../src/domain/services/CompositionService';
import { effectiveCompositionContent, exposeCompositionParameter, setCompositionParameterOverride } from '../../src/domain/services/CompositionParameterService';
import { buildImportedProjectCandidate, collectEffectiveImportScope, collectProjectResourceClosure } from '../../src/domain/services/ProjectResourceImportPlanner';
import { editNativeLibraryMode } from '../../src/domain/services/NativeResourceLibraryInstallation';
import { packLibraryResource } from '../../src/domain/services/ResourceLibraryCharacterPackage';
import { installNativeLibraryDefinition, nativeLibraryUpgradeReason, upgradeNativeLibraryDefinition } from '../../src/main/services/NativeLibraryInstallationService';
import { collectExportPreparationMedia as collectDeliveryMedia } from '../../src/domain/export-preparation';
import { collectCompositionAudioOccurrences } from '../../src/domain/composition-audio-occurrences';
import { buildProject, IDS } from './domain/testProject';

const when = '2026-12-16T12:00:00.000Z';

function prepareImport(sourceProject: Project, targetProject: Project, id: string) {
  const selections = [{ kind: 'composition' as const, id }];
  const closure = collectProjectResourceClosure(sourceProject, selections);
  expect(closure.issues).toEqual([]);
  const scope = collectEffectiveImportScope(sourceProject, selections, closure);
  const candidate = buildImportedProjectCandidate({ sourceProject, targetProject, closure, selections,
    plannedAssets: scope.assetsToTransfer.map(sourceAsset => ({ sourceAsset, targetId: randomUUID(), reused: false,
      sha256: sourceAsset.sha256, targetRelativePath: `assets/${sourceAsset.id}.${sourceAsset.kind === 'audio' ? 'wav' : 'png'}` })),
    createId: randomUUID, updatedAtIso: when });
  return { selection: selections[0]!, candidate };
}

it('does not require a nested recording that is outside the formal occurrence trim', () => {
  const root = buildProject();
  const voice = randomUUID(), clipId = randomUUID();
  const fixture = ProjectSchema.parse({ ...root, assets: [...root.assets, { id: voice, name: '离线配音', kind: 'audio',
    relativePath: 'missing-voice.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: 'a'.repeat(64) }],
    shots: root.shots.map(shot => ({ ...shot, audioClips: [{ id: clipId, assetId: voice, name: '离线配音',
      role: 'dialogue', startMs: 500, endMs: 750, offsetMs: 0, volume: 1 }] })) });
  const leaf = sealComposition(fixture, IDS.shot, { name: '对白', layerIds: [IDS.layerChar], audioClipIds: [clipId] });
  const outer = sealComposition(leaf.project, IDS.shot, { name: '嵌套对白', layerIds: [leaf.instance.id] });
  const cropped = setCompositionTiming(outer.project, IDS.shot, outer.instance.id, { startMs: 0, firstFrame: 0,
    endFrameExclusive: 6, rate: 1, reverse: false, loop: false, endBehavior: 'hold' });
  expect(collectCompositionAudioOccurrences(cropped, cropped.shots[0]!)).toEqual([]);
  expect(collectDeliveryMedia(cropped).map(row => row.asset.id)).not.toContain(voice);
  expect(collectCompositionAudioOccurrences(outer.project, outer.project.shots[0]!).map(clip => clip.assetId)).toContain(voice);
  expect(collectDeliveryMedia(outer.project).map(row => row.asset.id)).toContain(voice);
});

it('packages editable nested choreography once, remapping both actors and sound while retaining per-instance values', () => {
  const raw = buildProject();
  const actor = raw.characters[0]!;
  if (actor.mode !== 'single-image') throw new Error('Expected flat actor.');
  const partnerId = randomUUID(), expressionId = randomUUID(), voiceId = randomUUID();
  const clipId = randomUUID(), waveId = randomUUID(), partnerLayerId = randomUUID();
  const eventId = randomUUID();
  const project = ProjectSchema.parse({ ...raw,
    characters: [...raw.characters, { ...actor, id: partnerId, name: 'Partner', baseAssetId: IDS.assetChar2,
      defaultExpressionId: expressionId, defaultVoiceProfileId: voiceId,
      expressions: [{ id: expressionId, name: '正常', assetId: IDS.assetChar2 }] }],
    voiceProfiles: [...raw.voiceProfiles, { ...raw.voiceProfiles[0], id: voiceId, characterId: partnerId }],
    assets: [...raw.assets, { id: waveId, kind: 'audio', name: 'Line', relativePath: 'line.wav', mimeType: 'audio/wav',
      durationMs: 1000, sha256: 'c'.repeat(64) }],
    shots: raw.shots.map(shot => ({ ...shot, layers: [...shot.layers, { ...shot.layers.find(layer => layer.id === IDS.layerChar),
      id: partnerLayerId, name: 'Partner', parentLayerId: IDS.layerChar, source: { kind: 'character', characterId: partnerId, expressionId } }],
      audioClips: [{ id: clipId, assetId: waveId, name: 'Line', role: 'sfx', startMs: 100, endMs: 800, offsetMs: 0, volume: 1 }],
      timelineEvents: [{ id: eventId, type: 'move', layerId: partnerLayerId, startMs: 30, endMs: 600,
        from: { x: 300, y: 330 }, to: { x: 600, y: 390 }, easing: 'linear' }],
    })),
  });
  const duo = sealComposition(project, IDS.shot, { name: 'Duo', layerIds: [IDS.layerChar, partnerLayerId], audioClipIds: [clipId] });
  const exposed = exposeCompositionParameter(duo.project, duo.definition.id, 'Partner opacity', { kind: 'opacity', layerId: partnerLayerId });
  const placed = addCompositionInstance(exposed.project, IDS.shot, duo.definition.id);
  const overridden = setCompositionParameterOverride(placed.project, IDS.shot, placed.layer.id, exposed.parameter.id, { kind: 'opacity', opacity: 0.35 });
  const wrapped = sealComposition(overridden, IDS.shot, { name: 'Conversation', layerIds: [duo.instance.id, placed.layer.id] });
  const packed = packLibraryResource(wrapped.project, { kind: 'composition', id: wrapped.definition.id }, randomUUID(), when);
  expect(packed.shots).toEqual([]);
  expect(packed.compositions).toHaveLength(2);
  expect(packed.characters.map(row => row.id).sort()).toEqual([IDS.character, partnerId].sort());
  expect(packed.assets.some(row => row.id === waveId)).toBe(true);

  const target = { ...buildProject(), id: randomUUID() };
  const { candidate, selection } = prepareImport(packed, target, wrapped.definition.id);
  const entry = { entryId: randomUUID(), versionId: randomUUID(), mode: 'follow' as const };
  const installed = installNativeLibraryDefinition(target, candidate, 'composition', selection, entry, packed);
  const binding = installed.libraryInstallations![0]!;
  const imported = installed.compositions!.find(row => row.id === binding.targetId)!;
  expect(imported.id).not.toBe(wrapped.definition.id);
  const [a, b] = imported.content.layers;
  if (a?.source.kind !== 'composition' || b?.source.kind !== 'composition') throw new Error('Expected shared children.');
  expect(a.source.compositionId).toBe(b.source.compositionId);
  const childId = a.source.compositionId;
  const shared = installed.compositions!.find(row => row.id === childId)!;
  expect(shared.id).not.toBe(duo.definition.id);
  expect(shared.content.layers.map(layer => layer.source.kind)).toEqual(['character', 'character']);
  expect(shared.content.layers.find(row => row.id === partnerLayerId)?.parentLayerId).toBe(IDS.layerChar);
  expect(shared.content.timelineEvents[0]).toMatchObject({ id: eventId, layerId: partnerLayerId });
  expect(effectiveCompositionContent(installed, shared, a).content.layers[1]?.opacity).toBe(1);
  expect(effectiveCompositionContent(installed, shared, b).content.layers[1]?.opacity).toBe(0.35);
  const withInstance = addCompositionInstance(installed, IDS.shot, imported.id);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(withInstance.project)));
  const sound = collectCompositionAudioOccurrences(reopened, reopened.shots[0]!);
  expect(sound).toHaveLength(2);
  expect(sound[0]?.assetId).not.toBe(waveId);
  expect(sound[0]?.assetId).toBe(sound[1]?.assetId);
  expect(collectProjectResourceClosure({ ...reopened, assets: reopened.assets.filter(row => row.id !== sound[0]?.assetId) },
    [{ kind: 'composition', id: imported.id }]).issues.join()).toContain('合成“Duo”引用的素材不存在');

  const rawDuo = wrapped.project.compositions!.find(row => row.id === duo.definition.id)!.content;
  const modified = saveCompositionContent(wrapped.project, duo.definition.id, { ...rawDuo,
    layers: rawDuo.layers.map(row => row.id === partnerLayerId ? { ...row, opacity: 0.62 } : row),
  });
  const published = packLibraryResource(modified, { kind: 'composition', id: wrapped.definition.id }, randomUUID(), when);
  const newVersionId = randomUUID();
  const staged = prepareImport(published, reopened, wrapped.definition.id);
  const upgraded = upgradeNativeLibraryDefinition(reopened, staged.candidate, staged.selection, { entryId: entry.entryId, versionId: newVersionId }, binding.id, published);
  expect(upgraded.libraryInstallations![0]?.versionId).toBe(newVersionId);
  const upgradedRoot = upgraded.compositions!.find(row => row.id === imported.id)!;
  const upgradedInstance = upgradedRoot.content.layers[0]!;
  expect(upgradedInstance.source.kind).toBe('composition');
  if (upgradedInstance.source.kind !== 'composition') throw new Error('Expected nested composition.');
  const upgradedChildId = upgradedInstance.source.compositionId;
  expect(upgraded.compositions!.find(row => row.id === upgradedChildId)?.content.layers[1]?.opacity).toBe(0.62);
  expect(upgraded.shots[0]?.layers.find(row => row.id === withInstance.layer.id)?.source).toEqual(withInstance.layer.source);
  const frozen = editNativeLibraryMode(reopened, binding.id, binding.versionId, 'frozen');
  const independent = editNativeLibraryMode(reopened, binding.id, binding.versionId, 'independent');
  expect(nativeLibraryUpgradeReason(frozen, frozen.libraryInstallations![0]!)).toMatch(/跟随/);
  expect(nativeLibraryUpgradeReason(independent, independent.libraryInstallations![0]!)).toMatch(/跟随/);
  const editedLocally = saveCompositionContent(reopened, shared.id, { ...shared.content, name: 'Local edit' });
  expect(nativeLibraryUpgradeReason(editedLocally, binding)).toMatch(/本地有修改/);
});

it('uses the native frame and clock for a definition and the sound and playback clock of a slowed or reversed instance', async () => {
  const { projectCompositionExport } = await import('../../src/shared/composition-export');
  const { setCompositionCrop, setCompositionTiming } = await import('../../src/domain/services/CompositionService');
  const { resolveExportScope } = await import('../../src/shared/export-types');
  const { saveEditorialSequence } = await import('../../src/domain/services/EditorialSequenceService');
  const { sampleCompositionSource } = await import('../../src/domain/composition-source-time');
  const raw = buildProject();
  const clipId = randomUUID(), otherClipId = randomUUID(), wave = randomUUID();
  const fixture = ProjectSchema.parse({ ...raw,
    assets: [...raw.assets, { id: wave, name: 'Two beats', kind: 'audio', mimeType: 'audio/wav', durationMs: 2000,
      relativePath: 'beats.wav', sha256: 'c'.repeat(64) }],
    shots: raw.shots.map(shot => ({ ...shot, audioClips: [
      { id: clipId, name: 'Inside', assetId: wave, startMs: 200, endMs: 1000, offsetMs: 100, role: 'sfx', volume: 1 },
      { id: otherClipId, name: 'Outside', assetId: wave, startMs: 100, endMs: 500, offsetMs: 0, role: 'sfx', volume: 1 },
    ] })),
  });
  const sealed = sealComposition(fixture, IDS.shot, { name: 'Native performance', layerIds: [IDS.layerChar], audioClipIds: [clipId] });
  const cropped = setCompositionCrop(sealed.project, sealed.definition.id, { x: 10, y: 12, width: 640, height: 480 });
  const localTiming = setCompositionTiming(cropped, IDS.shot, sealed.instance.id, { startMs: 200, firstFrame: 0, endFrameExclusive: 24,
    rate: 2, reverse: true, loop: false, endBehavior: 'release' });
  const secondShot = { ...localTiming.shots[0]!, id: randomUUID(), layers: [], audioClips: [], backgroundLayerId: null };
  const sequenceId = randomUUID();
  const timed = saveEditorialSequence({ ...localTiming, shots: [...localTiming.shots, secondShot] }, {
    id: sequenceId, name: '完整序列', occurrences: [localTiming.shots[0]!, secondShot].map(shot => ({
      id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
    })),
  });
  const definition = projectCompositionExport(timed, { kind: 'definition', compositionId: sealed.definition.id });
  const instance = projectCompositionExport(timed, { kind: 'instance', shotId: IDS.shot, layerId: sealed.instance.id });
  expect(definition.project.editorialSequences).toBeUndefined();
  expect(instance.project.editorialSequences).toBeUndefined();
  expect(timed.editorialSequences?.[0]?.occurrences.map(row => row.shotId)).toEqual([IDS.shot, secondShot.id]);
  expect(definition.stageSize).toEqual({ width: 640, height: 480 });
  expect(instance.stageSize).toBeUndefined();
  expect(resolveExportScope(definition.project, definition.scope).durationMs).toBe(sealed.definition.content.durationMs);
  expect(resolveExportScope(instance.project, instance.scope)).toMatchObject({ startMs: 200, endMs: 700, durationMs: 500 });
  const preserved = definition.project.shots[0]!.layers[0]!;
  const reversed = instance.project.shots[0]!.layers.find(row => row.id === sealed.instance.id)!;
  expect(preserved).toMatchObject({ x: (sealed.definition.width / 2) - 10, y: (sealed.definition.height / 2) - 12 });
  expect(sampleCompositionSource(sealed.definition.content.durationMs, timed.fps, 0, preserved.compositionTiming)?.frameIndex).toBe(0);
  expect(sampleCompositionSource(sealed.definition.content.durationMs, timed.fps, 200, reversed.compositionTiming)?.frameIndex).toBe(23);
  const forwardSound = collectCompositionAudioOccurrences(definition.project, definition.project.shots[0]!);
  const actualSound = collectCompositionAudioOccurrences(instance.project, instance.project.shots[0]!);
  expect(forwardSound).toMatchObject([{ name: 'Inside', startMs: 200, endMs: 1000, offsetMs: 100 }]);
  expect(actualSound).toMatchObject([{ name: 'Inside', startMs: 200, endMs: 600, offsetMs: 100, sourceEndMs: 900, reverse: true, playbackRate: 2 }]);
  expect(instance.project.shots[0]?.layers.find(layer => layer.id === IDS.layerBg)?.visible).toBe(false);
  expect(timed.shots[0]?.audioClips.map(row => row.id)).toEqual([otherClipId]);
});

it('keeps a sibling composition’s private media out of an isolated export preflight', async () => {
  const { projectCompositionExport } = await import('../../src/shared/composition-export');
  const { collectExportPreparationMedia } = await import('../../src/domain/export-preparation');
  const raw = buildProject();
  const assetLayer = raw.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)!;
  if (assetLayer.source.kind !== 'asset') throw new Error('Expected a prop');
  const sourceAssetId = assetLayer.source.assetId;
  const media = raw.assets.find(asset => asset.id === sourceAssetId)!;
  const unique = { ...media, id: randomUUID(), relativePath: 'offline-sibling.png' };
  const duplicate = { ...assetLayer, id: randomUUID(), source: { ...assetLayer.source, assetId: unique.id },
    zIndex: Math.max(...raw.shots[0]!.layers.map(layer => layer.zIndex)) + 1 };
  const shot = { ...raw.shots[0]!, layers: [...raw.shots[0]!.layers, duplicate] };
  const first = sealComposition({ ...raw, assets: [...raw.assets, unique], shots: [shot] }, IDS.shot,
    { name: 'Isolated A', layerIds: [assetLayer.id] });
  const both = sealComposition(first.project, IDS.shot, { name: 'Offline B', layerIds: [duplicate.id] });
  const a = projectCompositionExport(both.project, { kind: 'instance', shotId: IDS.shot, layerId: first.instance.id });
  const b = projectCompositionExport(both.project, { kind: 'instance', shotId: IDS.shot, layerId: both.instance.id });
  const deps = (project: Project) => collectExportPreparationMedia(project).map(row => row.asset.id);
  expect(deps(a.project)).toContain(media.id);
  expect(deps(a.project)).not.toContain(unique.id);
  expect(deps(b.project)).toContain(unique.id);
});

it('ships the effects graph as a native library preset and nudges one nested reversed occurrence without changing its sibling', async () => {
  const { nudgeCompositionAudio } = await import('../../src/domain/services/CompositionParameterService');
  const { setParticleEmitter } = await import('../../src/domain/services/ParticleEmitterService');
  const { DEFAULT_PARTICLE_EMITTER } = await import('../../src/domain/models/particleEmitter');
  const { orderedEffectDefaults } = await import('../../src/domain/models/layerEffectStack');
  const { editLayerEffectStack } = await import('../../src/domain/services/LayerEffectStackService');
  const { setAdjustmentLayer } = await import('../../src/domain/services/AdjustmentLayerService');
  const { setCompositionTiming } = await import('../../src/domain/services/CompositionService');
  const { projectCompositionExport } = await import('../../src/shared/composition-export');
  const { EditorProjectStore } = await import('../../src/renderer/stores/EditorProjectStore');
  const raw = buildProject();
  const audioId = randomUUID(), clipId = randomUUID();
  const source = ProjectSchema.parse({ ...raw,
    assets: [...raw.assets, { id: audioId, kind: 'audio', name: 'Landing', relativePath: 'landing.wav',
      mimeType: 'audio/wav', durationMs: 400, sha256: 'c'.repeat(64) }],
    shots: raw.shots.map(shot => ({ ...shot,
      audioClips: [{ id: clipId, assetId: audioId, name: 'Landing', role: 'sfx', startMs: 900, endMs: 1160, offsetMs: 0, volume: 1 }],
      timelineEvents: [{ id: randomUUID(), type: 'move', layerId: IDS.layerChar, startMs: 200, endMs: 1250,
        from: { x: 620, y: 600 }, to: { x: 900, y: 600 }, easing: 'linear' }],
    })),
  });
  const emitted = setParticleEmitter(source, IDS.shot, { layerId: IDS.layerAsset, emitter: {
    ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous', speed: 30, durationMs: 1800, seed: 83, space: 'world',
    anchor: { layerId: IDS.layerChar, target: { kind: 'object' } },
    appearance: { kind: 'disc', color: '#aaaaaa' }, frequencyKeys: [{ time: 0, value: 7, interpolation: 'linear' }],
  } });
  const trailed = editLayerEffectStack(emitted.project, IDS.shot, [IDS.layerChar], { kind: 'add', settings: orderedEffectDefaults.trail });
  const adjusted = setAdjustmentLayer(trailed, IDS.shot, { title: 'Just the actor',
    adjustment: { enabled: true, scope: { kind: 'objects', layerIds: [IDS.layerChar] } },
    effectStack: [{ id: randomUUID(), settings: orderedEffectDefaults.grade, enabled: true }],
  });
  const inner = sealComposition(adjusted.project, IDS.shot, { name: 'Landing effect',
    layerIds: [IDS.layerAsset, IDS.layerChar, adjusted.layer.id], audioClipIds: [clipId] });
  const actor = exposeCompositionParameter(inner.project, inner.definition.id, 'Actor', { kind: 'actor', layerId: IDS.layerChar });
  const color = exposeCompositionParameter(actor.project, inner.definition.id, 'Smoke color', { kind: 'emitter-color', layerId: IDS.layerAsset });
  const delay = exposeCompositionParameter(color.project, inner.definition.id, 'Landing timing', { kind: 'audio-delay', clipId });
  const outer = sealComposition(delay.project, IDS.shot, { name: 'Reusable effect preset', layerIds: [inner.instance.id] });
  const rootColor = exposeCompositionParameter(outer.project, outer.definition.id, 'Smoke color slot', {
    kind: 'relay', layerId: inner.instance.id, parameterId: color.parameter.id, valueKind: 'emitter-color',
  });
  const rootDelay = exposeCompositionParameter(rootColor.project, outer.definition.id, 'Landing timing slot', {
    kind: 'relay', layerId: inner.instance.id, parameterId: delay.parameter.id, valueKind: 'audio-delay',
  });
  const packed = packLibraryResource(rootDelay.project, { kind: 'composition', id: outer.definition.id }, randomUUID(), when);
  const target = { ...buildProject(), id: randomUUID() };
  const imported = prepareImport(packed, target, outer.definition.id);
  const installed = installNativeLibraryDefinition(target, imported.candidate, 'composition', imported.selection,
    { entryId: randomUUID(), versionId: randomUUID(), mode: 'follow' }, packed);
  const root = installed.compositions!.find(row => row.id === installed.libraryInstallations?.[0]?.targetId)!;
  const childSource = root.content.layers[0]!.source;
  if (childSource.kind !== 'composition') throw new Error('Expected a native nested effect.');
  const innerId = childSource.compositionId;
  const importedInner = installed.compositions!.find(row => row.id === innerId)!;
  expect(importedInner.content.layers.find(row => row.id === IDS.layerAsset)?.particleEmitter).toMatchObject({ seed: 83, frequencyKeys: [{ value: 7 }] });
  expect(importedInner.content.layers.find(row => row.id === IDS.layerChar)?.effectStack?.[0]?.settings.kind).toBe('trail');
  expect(importedInner.content.layers.find(row => row.adjustment)?.adjustment?.scope).toEqual({ kind: 'objects', layerIds: [IDS.layerChar] });

  const one = addCompositionInstance(installed, IDS.shot, root.id);
  const two = addCompositionInstance(one.project, IDS.shot, root.id);
  const reversed = setCompositionTiming(two.project, IDS.shot, two.layer.id, {
    startMs: 0, firstFrame: 0, endFrameExclusive: 72, rate: 1, reverse: true, loop: false, endBehavior: 'release',
  });
  const colored = setCompositionParameterOverride(reversed, IDS.shot, two.layer.id, rootColor.parameter.id, { kind: 'emitter-color', color: '#33ccff' });
  const sourceAt = (project: Project, layerId: string) => collectCompositionAudioOccurrences(project, project.shots[0]!)
    .find(clip => clip.instancePath?.[0]?.layerId === layerId)!;
  const firstMs = sourceAt(colored, one.layer.id).startMs;
  const secondMs = sourceAt(colored, two.layer.id).startMs;
  const editor = new EditorProjectStore();
  editor.open('effect-preset-next-episode', colored);
  const changed = editor.editProject(project => nudgeCompositionAudio(project, {
    shotId: IDS.shot, layerId: two.layer.id, parameterId: rootDelay.parameter.id, parentFrames: 2,
  }).project, 'Nudge landing');
  expect(sourceAt(changed, one.layer.id).startMs).toBe(firstMs);
  expect(sourceAt(changed, two.layer.id).startMs).toBe(secondMs + 83);
  expect(changed.compositions).toEqual(colored.compositions);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(changed)));
  const actualRoot = reopened.compositions!.find(row => row.id === root.id)!;
  const secondPlacement = reopened.shots[0]!.layers.find(row => row.id === two.layer.id)!;
  const nested = effectiveCompositionContent(reopened, actualRoot, secondPlacement).content.layers[0]!;
  const applied = effectiveCompositionContent(reopened, importedInner, nested).content;
  expect(applied.layers.find(row => row.id === IDS.layerAsset)?.particleEmitter?.colorKeys?.[0]?.color).toBe('#33ccff');
  expect(sourceAt(reopened, one.layer.id).startMs).toBe(firstMs);
  expect(projectCompositionExport(reopened, { kind: 'instance', shotId: IDS.shot, layerId: two.layer.id }).project.shots).toHaveLength(1);
  expect(editor.undo()).toBe(true);
  expect(sourceAt(editor.getSnapshot()!.project, two.layer.id).startMs).toBe(secondMs);
  expect(editor.redo()).toBe(true);
  expect(sourceAt(editor.getSnapshot()!.project, two.layer.id).startMs).toBe(secondMs + 83);
});

it('preserves rounded Timeline endpoints in an editable delivery', () => {
  const project = buildProject();
  const deliver = (startMs: number, endMs: number) => copyCompositionPerformanceRange(project, IDS.shot, {
    name: '短段', layerIds: [IDS.layerAsset], startMs, endMs,
  });
  for (const [start, end, first, endExclusive, durationMs] of [[42, 542, 1, 14, 541], [958, 1500, 23, 37, 583], [42, 83, 1, 3, 83]] as const) {
    const result = deliver(start, end);
    expect(result).toMatchObject({ firstFrame: first, endFrameExclusive: endExclusive, durationMs });
    const restored = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    const outer = restored.compositions?.find(item => item.id === result.compositionId);
    const inner = restored.compositions?.find(item => item.id === result.sourceCompositionId);
    if (!outer || !inner) throw new Error('Delivery compositions missing after reopen');
    const timing = outer.content.layers[0]?.compositionTiming;
    expect(sampleCompositionSource(inner.content.durationMs, project.fps, 0, timing)?.frameIndex).toBe(first);
    const lastTime = (endExclusive - first - 1) * 1000 / project.fps;
    expect(sampleCompositionSource(inner.content.durationMs, project.fps, lastTime, timing)?.frameIndex).toBe(endExclusive - 1);
  }
});

it('keeps the source shot independent while packaging an editable baked performance time window for the next episode', () => {
  const raw = buildProject();
  const controllerId = randomUUID();
  const source = new LayerService().setProceduralMotion(raw, IDS.shot, IDS.layerChar, [
    { kind: 'spring', id: controllerId, enabled: true, strength: 1, startMs: 400, endMs: 1_300,
      displacement: { x: 22, y: -80 }, cycles: 1.25, decay: 1.5 },
  ]);
  const baked = bakeLayerMotionRange(source, { shotId: IDS.shot, layerId: IDS.layerChar, startMs: 500, endMs: 1_000, proceduralIds: [controllerId] });
  const delivery = copyCompositionPerformanceRange(baked.project, IDS.shot, { name: 'Landing handoff',
    layerIds: [IDS.layerChar], startMs: 500, endMs: 1_000 });
  expect(delivery.project.shots).toEqual(baked.project.shots);
  expect(delivery.durationMs).toBeLessThan(raw.shots[0]!.durationMs);
  const packed = packLibraryResource(delivery.project, { kind: 'composition', id: delivery.compositionId }, randomUUID(), when);
  expect(packed.compositions).toHaveLength(2);
  const target = { ...buildProject(), id: randomUUID() };
  const { candidate, selection } = prepareImport(packed, target, delivery.compositionId);
  const installed = installNativeLibraryDefinition(target, candidate, 'composition', selection,
    { entryId: randomUUID(), versionId: randomUUID(), mode: 'independent' }, packed);
  const root = installed.compositions!.find(row => row.id === installed.libraryInstallations![0]!.targetId)!;
  const instance = root.content.layers[0]!;
  if (instance.source.kind !== 'composition') throw new Error('Missing copied source composition.');
  const editableId = instance.source.compositionId;
  const editable = installed.compositions!.find(row => row.id === editableId)!;
  expect(sampleCompositionSource(editable.content.durationMs, installed.fps, 0, instance.compositionTiming)?.sourceTimeMs).toBeCloseTo(500);
  const layer = editable.content.layers.find(row => row.id === IDS.layerChar)!;
  const range = layer.proceduralMotion![0]!.bakedRanges![0]!;
  expect(range.keys[0]?.timeMs).toBe(500);
  const original = packed.compositions!.find(row => row.id === delivery.sourceCompositionId)!;
  const changed = saveCompositionContent(installed, editable.id, {
    ...editable.content, layers: editable.content.layers.map(row => row.id !== layer.id ? row : { ...row,
      proceduralMotion: [{ ...layer.proceduralMotion![0]!, bakedRanges: [{ ...range, keys: range.keys.map((key, index) =>
        index === 0 ? { ...key, x: key.x + 4 } : key) }] }],
    }),
  });
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(changed))).compositions!.find(row => row.id === editable.id)?.content.layers[0]
    ?.proceduralMotion?.[0]?.bakedRanges?.[0]?.keys[0]?.x).toBeCloseTo(range.keys[0]!.x + 4);
  expect(original.content.layers[0]!.proceduralMotion![0]!.bakedRanges![0]!.keys[0]!.x).toBe(range.keys[0]!.x);
});
