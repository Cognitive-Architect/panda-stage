import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isNarratorDialogue } from '../../domain/models/dialogue';
import type { Asset, Project, Shot } from '../../domain/models';
import { evaluatePreparedShotAtTime } from '../../domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../domain/layer-parent-space';
import { prepareShot } from '../../domain/prepared-shot';
import { editorialClock, editorialSequence, editorialView } from '../../domain/selectors/editorialClock';
import { editorialSourceTime, editorialTimeForSource } from '../../domain/selectors/editorialTiming';
import { resolveLayerVisualParts } from '../../domain/selectors/visualParts';
import { assessCastingAudition } from '../../domain/services/CastingAuditionEvidence';
import { borrowedActionContentHash } from '../../domain/services/BorrowedCharacterAction';
import { collectProjectResourceClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import type { AssemblyActionTrial, AssemblyComparison, AssemblyPart, AssemblyProjection, AssemblySelection } from '../../shared/series-assembly-api';
import { HashService } from '../services/HashService';
import { resolveProjectAssetPath } from '../services/project-asset-path';

export const assemblyHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hasher = new HashService();
type RetirementLookup = (entryId: string, versionId: string) => 'available' | 'retired' | 'unknown';

export function savedAssemblyEvidence(project: Project, shot: Shot) {
  const closure = collectProjectResourceClosure(project, [{ kind: 'whole-shot', id: shot.id }]);
  return assemblyHash({ shot, assetVersions: closure.assets.map(asset => [asset.id, asset.sha256]),
    characters: closure.characters, animations: closure.animations, voiceProfiles: closure.voiceProfiles,
    compositions: project.compositions?.filter(row => closure.compositionIds?.includes(row.id)),
    sharedScenes: project.sharedScenes?.filter(row => closure.sharedSceneIds?.includes(row.id)) });
}

export async function matchesManagedBytes(root: string, asset: Asset) {
  const abs = asset.sha256 && await resolveProjectAssetPath(root, asset.relativePath);
  if (!abs) return false;
  try {
    const file = await stat(abs);
    return file.isFile() && file.size <= 128 * 1024 * 1024 && (await hasher.hashFile(abs)).hex === asset.sha256;
  } catch { return false; }
}

export async function verifySavedAssemblyMedia(project: Project, root: string, shotId: string) {
  const closure = collectProjectResourceClosure(project, [{ kind: 'whole-shot', id: shotId }]);
  if (closure.issues.length || closure.assets.length > 128) return false;
  for (const asset of closure.assets) if (!await matchesManagedBytes(root, asset)) return false;
  return true;
}

export function locateSavedAssembly(project: Project, choice: AssemblySelection, timeMs = choice.contactMs) {
  const shot = project.shots.find(row => row.id === choice.shotId);
  if (!shot || choice.endMs > shot.durationMs || timeMs < choice.startMs || timeMs >= choice.endMs ||
      !shot.layers.some(row => row.id === choice.actorLayerId && row.source.kind === 'character') ||
      !shot.layers.some(row => row.id === choice.propLayerId && row.id !== shot.backgroundLayerId)) return undefined;
  const local = { shotId: shot.id, shotName: shot.name, actorLayerId: choice.actorLayerId, propLayerId: choice.propLayerId,
    startMs: choice.startMs, endMs: choice.endMs, timeMs };
  const pin = choice.occurrence;
  if (!pin) return { ...local, clock: 'shot-local' as const };
  if (!editorialSequence(project, pin.sequenceId)) return undefined;
  const span = editorialClock(editorialView(project, pin.sequenceId)).spans.find(row => row.occurrence?.id === pin.occurrenceId);
  // Assembly evidence currently samples the base Shot. An inactive Take must
  // never be described as that same performance.
  if (!span || span.shot !== shot || choice.startMs < span.sourceInMs || choice.endMs > span.sourceOutMs) return undefined;
  const projected = editorialTimeForSource(span, timeMs);
  const projectTimeMs = projected < span.endMs && editorialSourceTime(span, projected) === timeMs ? projected : null;
  return { ...local, clock: 'shot-local' as const, occurrence: { ...pin, projectTimeMs } };
}

export async function inspectSavedAssembly(project: Project, root: string, choice: AssemblySelection, library: RetirementLookup) {
  if (!locateSavedAssembly(project, choice)) return null;
  const shot = project.shots.find(row => row.id === choice.shotId);
  const actorLayer = shot?.layers.find(row => row.id === choice.actorLayerId);
  const prop = shot?.layers.find(row => row.id === choice.propLayerId);
  const scene = shot?.layers.find(row => row.id === shot.backgroundLayerId);
  const event = shot?.timelineEvents.find(row => row.type === 'character-action' && row.id === choice.eventId &&
    row.layerId === actorLayer?.id && row.startMs <= choice.startMs && row.endMs >= choice.endMs);
  const dialogue = shot?.dialogues.find(row => row.id === choice.dialogueId && row.speakerLayerId === actorLayer?.id);
  const clip = shot?.audioClips.find(row => row.id === dialogue?.audioClipId && row.role === 'dialogue' && !row.muted && row.volume > 0);
  const actorId = actorLayer?.source.kind === 'character' ? actorLayer.source.characterId : null;
  const actor = project.characters.find(row => row.id === actorId);
  const action = event?.type === 'character-action' ? actor?.actions?.find(row => row.id === event.actionId) : undefined;
  const voice = project.voiceProfiles.find(row => row.id === dialogue?.voiceProfileId);
  if (!shot || !actorLayer || !prop || prop.id === scene?.id || actorLayer.id === prop.id ||
    !scene || prop.source.kind === 'character' || prop.source.kind === 'control' || !action || event?.type !== 'character-action' || !actor ||
    !dialogue || isNarratorDialogue(dialogue) || dialogue.characterId !== actor.id || !voice || voice.characterId !== actor.id || !clip || choice.endMs > shot.durationMs || choice.endMs - choice.startMs > 5000)
    return null;
  const audio = project.assets.find(row => row.id === clip.assetId && row.kind === 'audio');
  if (audio?.kind !== 'audio' || !audio.durationMs || audio.metadata?.status === 'error') return null;
  const sharedStart = Math.max(choice.startMs, dialogue.startMs, clip.startMs);
  const sharedEnd = Math.min(choice.endMs, dialogue.endMs, clip.endMs, clip.startMs + audio.durationMs - clip.offsetMs);
  if (sharedStart >= sharedEnd) return null;

  const assetMemo = new Map<string, Promise<AssemblyPart['medium'][number]>>();
  async function medium(asset: Asset): Promise<AssemblyPart['medium'][number]> {
    const image = asset.kind === 'image' ? readImageSourceEvidence(project, asset.id, 'project-use') : undefined;
    const bytes = await matchesManagedBytes(root, asset);
    const entry = image?.library;
    const catalog = entry ? library(entry.entryId, entry.versionId) : 'available';
    return { id: asset.id, version: asset.sha256 ?? assemblyHash(null), bytes,
      ...(image?.source ? { source: JSON.stringify(image.source) } : {}),
      use: catalog === 'retired' ? 'restricted' : catalog === 'unknown' || !bytes ? 'unknown' : image?.status ?? 'unknown',
      ...(catalog !== 'available' ? { conditions: catalog === 'retired' ? '资源库版本已停用' : '找不到现有资源库版本状态' } :
        image?.evidence?.declaration.conditions ? { conditions: image.evidence.declaration.conditions } : {}),
    };
  }
  function locate(asset: Asset) {
    if (!assetMemo.has(asset.id)) assetMemo.set(asset.id, medium(asset));
    return assetMemo.get(asset.id)!;
  }
  const layers = [actorLayer, scene, prop];
  const pictures = new Map(layers.map(layer => [layer.id, new Set<string>()]));
  const unreliable = new Set<string>();
  const prepared = prepareShot(project, shot);
  const times = new Set([choice.startMs, choice.contactMs]);
  for (let frame = Math.ceil(choice.startMs * project.fps / 1000); frame * 1000 / project.fps < choice.endMs; frame++) {
    const time = Math.round(frame * 1000 / project.fps);
    if (time < choice.endMs) times.add(time);
  }
  const fit: unknown[] = [];
  const looks = new Map(layers.map(layer => [layer.id, new Set<string>()]));
  const allBounds = new Map<string, [number, number, number, number]>();
  for (const time of times) {
    const evaluated = evaluatePreparedShotAtTime(prepared, time);
    for (const layer of layers) {
      const sample = evaluated.layers.find(row => row.id === layer.id);
      if (!sample?.visible || sample.opacity <= 0 || sample.parentSpaceUnavailable || sample.parentAttachmentFallback) {
        unreliable.add(layer.id);
        continue;
      }
      looks.get(layer.id)!.add(JSON.stringify([sample.activeSkinId, sample.currentExpressionId]));
      const visual = resolveLayerVisualParts(project, shot, sample, time, undefined, { omitTemporalEffects: true });
      for (const part of visual.parts.filter(part => part.visible !== false && (part.opacity ?? 1) > 0)) {
        if (part.nestedGroup || part.particleBatch || part.flaGraphic || !part.assetId) unreliable.add(layer.id);
        for (const id of part.flaGraphic?.resourceAssetIds ?? (part.assetId ? [part.assetId] : [])) pictures.get(layer.id)!.add(id);
      }
      if (time !== choice.contactMs || layer.id === scene.id) continue;
      const { x, y, width, height } = visual.combinedLocalBounds;
      const { a, b, c, d, tx, ty } = evaluatedLayerWorldMatrix({ ...sample, ...visual.ownerTransform });
      const corners = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]]
        .map(([u = 0, v = 0]) => [a * u + c * v + tx, b * u + d * v + ty]);
      const xs = corners.map(row => row[0]!); const ys = corners.map(row => row[1]!);
      if (![...xs, ...ys].every(Number.isFinite) || width <= 0 || height <= 0 || (sample.effectiveCameraSpace ?? 'world') !== 'world') {
        unreliable.add(layer.id);
        continue;
      }
      allBounds.set(layer.id, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      fit.push({ matrix: [a, b, c, d, tx, ty], depth: sample.effectiveDepth ?? 0, marks: layer.contactMarks,
        bounds: allBounds.get(layer.id) });
    }
  }
  async function visual(kind: 'actor' | 'scene' | 'prop', layer: NonNullable<typeof prop>, id: string, label: string, definition: unknown): Promise<AssemblyPart> {
    const ids = pictures.get(layer.id)!;
    const assets = [...ids].map(assetId => project.assets.find(item => item.id === assetId));
    const unknown = unreliable.has(layer.id) || !assets.length || assets.length > 127 || assets.some(item => item?.kind !== 'image');
    const assetRows = await Promise.all(assets.slice(0, 127).flatMap(item => item ? [locate(item)] : []));
    if (unknown) assetRows.push({ id: layer.id, version: assemblyHash(null), bytes: false, use: 'unknown' });
    return { kind, id, label, version: assemblyHash({ definition, assets: assetRows.map(row => [row.source ?? row.id, row.version]) }), medium: assetRows };
  }
  const actorOrigin = actor.importProvenance;
  const { id: _actorId, name: _actorName, defaultVoiceProfileId: _voiceId, actions: _actions, importProvenance: _origin, ...rig } = actor;
  const { id: _clipId, name: _clipName, assetId: _audio, startMs: clipStart, endMs: clipEnd, ...playback } = clip;
  const { id: _profile, name: _profileName, characterId: _owner, ...voiceDefinition } = voice;
  const { id: _eventId, layerId: _eventLayer, actionId: _eventAction, startMs, endMs, ...actionPlayback } = event;
  void [_actorId, _actorName, _voiceId, _actions, _origin, _clipId, _clipName, _audio, _profile, _profileName, _owner,
    _eventId, _eventLayer, _eventAction];
  const audioEvidence = await locate(audio);
  const substitutions = new Map([
    ...Object.entries(actorOrigin?.partIdMap ?? {}).map(([source, local]) => [local, source] as const),
    ...project.assets.flatMap(asset => asset.kind === 'image' && asset.importedImageOrigin ?
      [[asset.id, asset.importedImageOrigin.assetId] as const] : []),
  ]);
  // Only native recorded ID correspondences are canonicalized; unknown rig
  // bindings deliberately compare different rather than guessing by shape/name.
  const normalizeRig = (value: unknown): unknown => {
    if (typeof value === 'string') return substitutions.get(value) ?? value;
    if (Array.isArray(value)) return value.map(normalizeRig);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      .map(([key, child]) => [substitutions.get(key) ?? key, normalizeRig(child)]));
    return value;
  };
  const libraryPin = actorOrigin?.library;
  const actorPart = await visual('actor', actorLayer, actor.id, actor.name, {
    identity: actorOrigin ? [actorOrigin.sourceProjectId, actorOrigin.sourceDefinitionId] : [project.id, actor.id],
    version: libraryPin?.versionId, rig: normalizeRig(rig),
    looks: [...looks.get(actorLayer.id)!], overrides: normalizeRig(actorLayer.characterPartOverrides),
  });
  if (libraryPin) {
    const catalog = library(libraryPin.entryId, libraryPin.versionId);
    if (catalog !== 'available') actorPart.medium.push({
      id: actor.id, version: assemblyHash(libraryPin.versionId), bytes: true,
      use: catalog === 'retired' ? 'restricted' : 'unknown',
      conditions: catalog === 'retired' ? '演员装配的资源库版本已停用' : '无法核对演员装配的资源库版本状态',
    });
  }
  const parts: AssemblyPart[] = [
    actorPart,
    await visual('scene', scene, scene.id, scene.name, { source: scene.source.kind, shared: shot.sharedSceneLink?.sharedSceneId }),
    await visual('prop', prop, prop.id, prop.name, prop.source.kind),
    { kind: 'action', id: action.id, label: action.name,
      version: assemblyHash({ action: borrowedActionContentHash(action), playback: actionPlayback,
        duration: endMs - startMs, start: choice.startMs - startMs, end: choice.endMs - startMs, beat: choice.contactMs - startMs,
        ...(choice.calibration ? { calibration: { kind: choice.calibration.kind,
          partId: normalizeRig(choice.calibration.partId), markId: choice.calibration.markId,
          humanConfirmed: choice.calibration.humanConfirmed } } : {}) }), medium: [] },
    { kind: 'voice', id: voice.id, label: voice.name,
      version: assemblyHash({ version: audioEvidence.version, playback, duration: clipEnd - clipStart, audibleSource: [sharedStart - clipStart + clip.offsetMs,
        sharedEnd - clipStart + clip.offsetMs], voice: voiceDefinition, text: dialogue.text }), medium: [audioEvidence] },
  ];
  const projection: AssemblyProjection = { parts, evidenceHash: savedAssemblyEvidence(project, shot), fitHash: assemblyHash(fit),
    stageBounds: allBounds.get(prop.id), projectId: project.id };
  return projection;
}

export function compareAssembly(source: AssemblyProjection, target: AssemblyProjection, recommended: boolean): AssemblyComparison {
  const sourceActor = source.parts.find(row => row.kind === 'actor');
  const actor = target.parts.find(row => row.kind === 'actor');
  return target.parts.map(current => {
    const prior = source.parts.find(row => row.kind === current.kind);
    const rights = [...current.medium, ...(prior?.medium ?? [])];
    const result = (status: AssemblyComparison[number]['status'], reason: string) => ({ kind: current.kind, status, reason });
    if (rights.some(row => row.use === 'restricted')) return result('replace', '此项素材受限或停用，原作品不变。');
    if (current.medium.some(row => !row.bytes)) return result('retest', '此项当前原件或精确部件无法核对。');
    if (current.kind !== 'voice' && rights.some(row => row.use === 'unknown' || row.conditions))
      return result('check-rights', '只检查此项在本工程的用途、版本或附带条件。');
    if (!prior || prior.version !== current.version) return result('retest', '此项定义、内容或版本已变化，只重试此项。');
    if (current.kind === 'action' && target.parts.some(row => (row.kind === 'actor' || row.kind === 'prop') &&
        row.medium.some(asset => !asset.bytes || asset.use !== 'allowed' || asset.conditions)))
      return result('retest', '待演员与道具原件、权限核对后，只重试接触动作。');
    if (current.kind === 'action' && (!source.stageBounds || !target.stageBounds || source.fitHash !== target.fitHash || sourceActor?.version !== actor?.version))
      return result('retest', '桌椅尺寸、触点、演员装配或舞台空间不一致，重试接触动作；演员和录音不随之更换。');
    if (!recommended) return result('retest', '只读历史，没有当前认可，不主动推荐。');
    if (current.kind === 'voice') return result('retain', '当前工程已有同版本可核对录音；这不授予复制、改作或外发许可。');
    return result('retain', '可继续核对本工程中已存在的对应项。');
  });
}

export function retryAssemblyContact(project: Project, choice: AssemblySelection): AssemblyActionTrial {
  const shot = project.shots.find(row => row.id === choice.shotId);
  const layer = shot?.layers.find(row => row.id === choice.actorLayerId);
  const event = shot?.timelineEvents.find(row => row.id === choice.eventId && row.layerId === choice.actorLayerId);
  const calibration = choice.calibration;
  if (!shot || layer?.source.kind !== 'character' || event?.type !== 'character-action' || !calibration)
    return { status: 'not-tried', reason: '请指定实际道具标记和已人工校准的演员部件，再核对接触。' };
  const candidate = { characterId: layer.source.characterId, try: [{ kind: calibration.kind, actionId: event.actionId,
    partId: calibration.partId, pointConfirmed: true as const }] };
  const neutral = { ...project, shots: project.shots.map(row => row.id === shot.id ?
    { ...row, timelineEvents: row.timelineEvents.filter(item => item.id !== event.id) } : row) };
  const requiredBeats = [{ kind: calibration.kind, startMs: choice.startMs, contactMs: choice.contactMs, endMs: choice.endMs,
    target: { layerId: choice.propLayerId, markId: calibration.markId } }];
  const frame = assessCastingAudition(project, neutral, shot, { shotId: shot.id, actorLayerId: layer.id,
    candidates: [candidate], requiredBeats }, candidate, new Map([[calibration.kind, { eventId: event.id }]]))[0] as
    (AssemblyActionTrial | undefined);
  return frame ? { status: frame.status, reason: frame.reason, samples: frame.samples,
    withoutTrialActionGapPx: frame.withoutTrialActionGapPx } : { status: 'not-tried', reason: '此范围的接触状态没有可重验结果。' };
}
