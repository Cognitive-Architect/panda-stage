import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { addCompositionInstance, saveCompositionContent, sealComposition } from '../../src/domain/services/CompositionService';
import { effectiveCompositionContent, exposeCompositionParameter, setCompositionParameterOverride } from '../../src/domain/services/CompositionParameterService';
import { buildImportedProjectCandidate, collectEffectiveImportScope, collectProjectResourceClosure } from '../../src/domain/services/ProjectResourceImportPlanner';
import { editNativeLibraryMode } from '../../src/domain/services/NativeResourceLibraryInstallation';
import { packLibraryResource } from '../../src/domain/services/ResourceLibraryCharacterPackage';
import { installNativeLibraryDefinition, nativeLibraryUpgradeReason, upgradeNativeLibraryDefinition } from '../../src/main/services/NativeLibraryInstallationService';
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
  const timed = setCompositionTiming(cropped, IDS.shot, sealed.instance.id, { startMs: 200, firstFrame: 0, endFrameExclusive: 24,
    rate: 2, reverse: true, loop: false, endBehavior: 'release' });
  const definition = projectCompositionExport(timed, { kind: 'definition', compositionId: sealed.definition.id });
  const instance = projectCompositionExport(timed, { kind: 'instance', shotId: IDS.shot, layerId: sealed.instance.id });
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
