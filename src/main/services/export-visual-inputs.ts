import { hasVerifiedEffectCues } from '../../domain/models/effectCue';
import { hasAudioDrivenParticleClock } from '../../domain/models/particleEmitter';
import { collectExportPreparationMedia } from '../../domain/export-preparation';
import { editorialSpeechTimings } from '../../domain/selectors/editorialSpeech';
import { editorialSequence } from '../../domain/selectors/editorialClock';
import { crosscutCaptionVisualInputs } from '../../domain/services/EditorialPresentationService';
import { createHash, randomUUID } from 'node:crypto';
import type { Project, Shot } from '../../domain/models';
import type { FrozenExportInput } from './ExportPreparationService';
import { isFrozenStill } from './export-still-shot';

// Without a verified font environment, only trust subtitles in this process.
export const localFontSession = randomUUID();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The MP4 mix switch never reaches the painter. Keep the normal profile's
 * shape so the same encoded pictures can also supply a muted edition. */
export function pictureSettings(settings: FrozenExportInput['candidate']['renderSettings']) {
  return 'format' in settings && settings.format === 'mp4' && 'audio' in settings && !settings.audio
    ? { ...settings, audio: true } : settings;
}

/** Shared visual dependencies for a frozen video. Preparation already
 * verified each media digest. A mixed soundtrack never bypasses that step. */
export function frozenVisualInputs(input: FrozenExportInput, shots: Project['shots'], fontEnvironment?: string) {
  const { candidate, media } = input;
  const visual = visualManifest(candidate, shots, fontEnvironment, input.allowFrozenDraftReuse);
  if (visual.reason) return visual;
  const images = media.filter(item => item.kind === 'image');
  if (new Set(images.map(item => item.assetId)).size !== visual.images.size || media.some(item => item.kind === 'video') ||
      images.some(item => visual.images.get(item.assetId)?.[0] !== item.mimeType || !isFrozenStill(item))) {
    return { reason: 'unverified-still' } as const;
  }
  return visual;
}

/** Frozen transport handles are created afresh even for identical saved
 * media. Cache identity retains the source reference, verified bytes, kind,
 * MIME, usages and any future evidence fields, not staging destinations. */
export function stableFrozenMediaManifest(candidate: FrozenExportInput['candidate']) {
  return candidate.mediaManifest.map(entry => {
    const stable = { ...entry };
    Reflect.deleteProperty(stable, 'contentHandleId');
    Reflect.deleteProperty(stable, 'contentRelativePath');
    return stable;
  });
}

function visualCatalog(project: Project) {
  const catalog = { ...project };
  // Session and cache ownership are verified separately. A local copy of
  // an episode can have a new root, project identity and creation time.
  Reflect.deleteProperty(catalog, 'assets');
  Reflect.deleteProperty(catalog, 'id');
  Reflect.deleteProperty(catalog, 'createdAt');
  Reflect.deleteProperty(catalog, 'shots');
  Reflect.deleteProperty(catalog, 'shotTakes');
  Reflect.deleteProperty(catalog, 'shotFinals');
  Reflect.deleteProperty(catalog, 'shotSplitReceipts');
  Reflect.deleteProperty(catalog, 'editorialSequences');
  Reflect.deleteProperty(catalog, 'updatedAt');
  Reflect.deleteProperty(catalog, 'name');
  return catalog;
}

/** Per-shot visual dependencies for independent segments so an unrelated shot's
 * image, dialogue, or silence map in another scope cannot invalidate this shot. */
export function shotVisualInputs(
  candidate: FrozenExportInput['candidate'],
  visual: Extract<ReturnType<typeof visualManifest>, { common: string }>,
  shot: Shot,
) {
  const { project } = candidate;
  if (editorialSequence(project)) return undefined;
  // Collect skin image assets explicitly for characters used in this shot so
  // skinned/layered characters keep shot-scoped segment cache keys instead of
  // falling back to whole-project invalidation.
  const charactersById = new Map(project.characters.map(character => [character.id, character]));
  if (shot.dialogues.some(dialogue => !dialogue.audioClipId && Boolean(dialogue.audioDurationMode) && !dialogue.autoSpeechDisabled)) {
    return undefined;
  }
  const sources = collectExportPreparationMedia({ ...project, shots: [shot] }, undefined, undefined, []);
  const shotImageIds = new Set<string>();
  for (const entry of sources) {
    if (entry.asset.kind !== 'image') continue;
    if (!visual.images.has(entry.asset.id)) {
      if (entry.optionalExpression) continue;
      return undefined;
    }
    shotImageIds.add(entry.asset.id);
  }
  // Collect image assets for skins actually active in this shot so skinned/layered
  // characters keep shot-scoped segment cache keys without cross-shot over-invalidation.
  for (const layer of shot.layers) {
    if (layer.source.kind !== 'character') continue;
    const character = charactersById.get(layer.source.characterId);
    const skins = character && 'skins' in character ? character.skins : undefined;
    if (!character || !skins?.length) continue;
    const activeSkinIds = new Set<string>();
    const defaultSkinId = 'defaultSkinId' in character ? character.defaultSkinId : undefined;
    if (typeof defaultSkinId === 'string' && defaultSkinId) activeSkinIds.add(defaultSkinId);
    if (layer.characterAppearance?.skinId) activeSkinIds.add(layer.characterAppearance.skinId);
    for (const ev of shot.timelineEvents ?? []) {
      if (ev.type === 'character-skin' && ev.layerId === layer.id && ev.skinId) {
        activeSkinIds.add(ev.skinId);
      }
    }
    const activeSkins = skins.filter((skin) => activeSkinIds.has(skin.id));
    const addSkinAsset = (entry: string | { readonly assetId?: string } | undefined, optional = false) => {
      const assetId = typeof entry === 'string' ? entry : entry?.assetId;
      if (!assetId) return true;
      if (!visual.images.has(assetId)) return optional;
      shotImageIds.add(assetId);
      return true;
    };
    const shotHasDialogue = shot.dialogues.some((d) => d.characterId === character.id);
    for (const skin of activeSkins) {
      if (!addSkinAsset(skin.whole?.assetId, false)) return undefined;
      if (!addSkinAsset(skin.mouthOpenAssetId, !shotHasDialogue)) return undefined;
      for (const entry of Object.values(skin.partImages ?? {})) {
        if (!addSkinAsset(entry, false)) return undefined;
      }
      for (const entry of Object.values(skin.expressionImages ?? {})) {
        if (!addSkinAsset(entry, true)) return undefined;
      }
      for (const entry of Object.values(skin.poseImages ?? {})) {
        if (!addSkinAsset(entry, true)) return undefined;
      }
    }
  }
  const sortedIds = [...shotImageIds].sort((a, b) => a.localeCompare(b));
  const assetsById = new Map(project.assets.map(asset => [asset.id, asset]));
  const shotAssets = sortedIds.map(id => assetsById.get(id)).filter(Boolean);
  const shotImages = sortedIds.map(id => [id, visual.images.get(id)!] as const);
  const hasDialogue = shot.dialogues.length > 0;
  const common = digest([
    'shot-visual-inputs-v1', visualCatalog(project), candidate.cameraMode,
    hasDialogue ? visual.fontSession : null,
    shotAssets,
    shotImages,
  ]);
  return { common, imageIds: sortedIds };
}

export function shotVisualCommon(...args: Parameters<typeof shotVisualInputs>) {
  return shotVisualInputs(...args)?.common;
}

/** Metadata alone suffices for an estimate. Formal restoration always goes
 * through frozenVisualInputs and verifies the actual media and cached bytes. */
export function visualManifest(candidate: FrozenExportInput['candidate'], shots: Project['shots'], fontSession: string = localFontSession,
  allowFrozenDraftReuse = false, decodedVideos?: ReadonlySet<string>) {
  const { project } = candidate;
  if ((candidate.dirtyAtCapture !== false && !allowFrozenDraftReuse) || !candidate.projectRoot || candidate.projectId !== project.id ||
      !Array.isArray(candidate.mediaManifest) || !shots.length) return { reason: 'snapshot-ineligible' } as const;
  if (shots.some(shot => shot.sharedSceneLink)) return { reason: 'shared-scene' } as const;
  if (shots.some(shot => shot.layers.some(layer =>
    layer.source.kind !== 'asset' && layer.source.kind !== 'character' && layer.source.kind !== 'control' &&
    !(layer.source.kind === 'video' && decodedVideos?.has(layer.source.assetId))
  ))) return { reason: 'unsupported-layer' } as const;

  const manifest = new Map(candidate.mediaManifest.map(item => [item.assetId, item]));
  const images = new Map<string, [string, string]>();
  for (const item of manifest.values()) {
    if (item.kind === 'audio') continue;
    if (item.kind === 'video' && decodedVideos?.has(item.assetId)) continue;
    if (item.kind !== 'image' || !['image/png', 'image/jpeg'].includes(item.mimeType) ||
        !/^[0-9a-f]{64}$/u.test(item.sha256)) return { reason: 'unverified-still' } as const;
    images.set(item.assetId, [item.mimeType, item.sha256]);
  }
  if (shots.some(shot => shot.layers.some(layer => layer.source.kind === 'asset' && !images.has(layer.source.assetId)))) {
    return { reason: 'unverified-still' } as const;
  }

  const { assets } = project;
  const catalog = visualCatalog(project);
  const sequence = editorialSequence(project);
  const speechTiming = sequence ? editorialSpeechTimings(project) : undefined;
  const visualSequence = sequence ? { id: sequence.id, subtitleCues: sequence.subtitleCues, subtitleViewport: sequence.subtitleViewport,
    crosscutCaptions: crosscutCaptionVisualInputs(project), speechTiming: speechTiming?.size ? [...speechTiming] : undefined, occurrences: sequence.occurrences.map(row => ({
    // The scoped Shot list already contains the resolved takes in occurrence order.
    // Take identity alone (e.g. an isolated SFX version) cannot change those pixels.
    id: row.id, shotId: row.shotId, sourceInMs: row.sourceInMs, sourceOutMs: row.sourceOutMs,
    rate: row.rate, reverse: row.reverse, transitionIn: row.transitionIn,
  })), range: candidate.scope?.kind === 'sequence' && candidate.scope.selectedRange ? sequence.range : undefined } : undefined;
  // The formal dialogue renderer consumes source timing and verified silence
  // windows, not the waveform, filename or asset UUID. Keep that evidence
  // on each clip so a changed voice cannot invalidate unrelated shot spans.
  const audioAssets = new Map(assets.filter(asset => asset.kind === 'audio').map(asset => [asset.id, asset]));
  const voicePictures = new Map<string, string>();
  const voicePicture = (id: string) => {
    const known = voicePictures.get(id);
    if (known) return known;
    const asset = audioAssets.get(id);
    if (!asset) return id; // Keep unresolved legacy references conservative.
    const analysis = candidate.dialogueSilence?.[id];
    // A stale or unverifiable silence map cannot establish visual equivalence
    // with an unanalysed dub. Keep this uncertainty local to its voice clip.
    const intervals = analysis && analysis.sha256 !== asset.sha256
      ? { unverified: analysis, id, assetHash: asset.sha256 }
      : analysis?.intervals ?? [];
    const key = digest([asset.durationMs, intervals]);
    voicePictures.set(id, key);
    return key;
  };
  let hasVoiceClips = false;
  const visualShots = shots.map(shot => {
    const referenced = new Set(shot.dialogues.map(line => line.audioClipId));
    const spliced = new Set(shot.dialogues.flatMap(line => line.voiceSplice?.clips.map(clip => clip.id) ?? []));
    const audioClips = shot.audioClips.filter(clip => clip.role === 'dialogue' || referenced.has(clip.id) || spliced.has(clip.id));
    hasVoiceClips ||= audioClips.length > 0;
    return { ...shot, name: '', reviewMarks: undefined, layers: shot.layers.map(layer => ({ ...layer, name: '', locked: false })),
      audioClips: audioClips.map(clip => ({ ...clip, assetId: voicePicture(clip.assetId),
        // Mixer gain is invisible except zero volume disables a spliced voice's visual performance.
        volume: spliced.has(clip.id) && clip.volume === 0 ? 0 : 1,
      })) };
  });
  const hasDialogue = !!sequence?.subtitleCues?.length || shots.some(shot => shot.dialogues.length > 0);
  const common = digest([
    hasVoiceClips ? 'visual-inputs-v7' : 'visual-inputs-v6', catalog, visualSequence, candidate.cameraMode,
    hasVoiceClips ? undefined : candidate.dialogueSilence,
    hasDialogue ? fontSession : null,
    assets.filter(asset => asset.kind !== 'audio' &&
      (!decodedVideos || asset.kind !== 'video' || manifest.has(asset.id))),
    [...images].sort(([a], [b]) => a.localeCompare(b)),
    ...(candidate.actorDelivery?.crop ? [candidate.actorDelivery.crop] : []),
  ]);
  return { common, visualShots, images, fontSession, complex: hasDialogue || shots.some(shot =>
    shot.layers.some(layer => layer.source.kind !== 'asset')) };
}


/** A full resolved editorial picture identity for settled sound edits.
 * In addition to the effective Take, keep the original Shot: the formal
 * Stage's visual-part resolver also looks up the source Shot by ID. This is
 * deliberately not an occurrence-local pose equivalence proof. All authored
 * visual data (including complex layers, followers, camera and captions),
 * the formal catalog and verified image bytes remain part of the identity.
 */
export function resolvedEditorialPictureInputs(candidate: FrozenExportInput['candidate'],
  view: Project, resolved: readonly Shot[], fontEnvironment?: string, occurrenceId?: string, decodedVideos?: ReadonlySet<string>) {
  const sequence = editorialSequence(view);
  if (!sequence || resolved.length !== sequence.occurrences.length ||
      sequence.occurrences.some(row => row.takeId && !view.shotTakes?.some(set =>
        set.shotId === row.shotId && set.takes.some(take => take.id === row.takeId)))) return;
  const selectedIndex = occurrenceId === undefined ? -1 : sequence.occurrences.findIndex(row => row.id === occurrenceId);
  if (occurrenceId !== undefined && selectedIndex < 0) return;
  const sourceIds = new Set(sequence.occurrences.map(row => row.shotId));
  const sources = view.shots.filter(shot => sourceIds.has(shot.id));
  if (sources.length !== sourceIds.size) return;
  const allShots = [...sources, ...resolved];
  if (allShots.some(shot => shot.sharedSceneLink || shot.projectedCompositionId ||
      shot.retainedBeyondDuration || shot.recurringRules?.length || !hasVerifiedEffectCues(shot) ||
      shot.effectCues?.some(cue => cue.driver.kind === 'audio') ||
      // A bitmap particle layer may read the clip's start/end directly via
      // sampleAttachedParticles, even without an EffectCue or any dialogue.
      hasAudioDrivenParticleClock(shot))) return;

  // The existing formal visual manifest verifies the supported still-media
  // contract and evaluates the actual source/occurrence speech and caption
  // projection. The full resolved fallback below also retains the raw
  // protected voice and declaration inputs rather than treating a waveform
  // change as inherently invisible.
  let shots = allShots;
  let scopedCandidate = candidate;
  let isolatedCut = false;
  if (selectedIndex >= 0) {
    // A cut samples the original Shot and this resolved Take. Keep the
    // sequence clocks, and fall back for speech/captions that cross the cut.
    if ((sequence.subtitleCues !== undefined && allShots.some(shot => shot.dialogues.length)) || sequence.subtitleViewport ||
        sequence.occurrences.some(row => row.dialogueOffsetMs !== undefined)) return;
    shots = [sources.find(shot => shot.id === sequence.occurrences[selectedIndex]!.shotId)!, resolved[selectedIndex]!];
    const complex = allShots.some(shot => shot.dialogues.length) || shots.some(shot => shot.camera || shot.audioClips.some(clip => clip.role !== 'sfx' && clip.role !== 'bgm') ||
        shot.layers.some(layer => (layer.source.kind !== 'asset' &&
          !(layer.source.kind === 'video' && decodedVideos?.has(layer.source.assetId))) || layer.visualPlaceholder ||
          layer.parentLayerId || layer.parentKeys?.length || layer.parentAttachment || layer.animationTimeLink ||
          layer.maskTargets?.length || layer.visualEffects || layer.effectStack?.length || layer.adjustment ||
          layer.pinWarp || layer.particleEmitter || layer.proceduralMotion || layer.contactMarks ||
          layer.contactPasses?.length || layer.endEffectorLocks || layer.controllerTracks?.length ||
          layer.shotMotion) ||
        !shot.timelineEvents.every(event => ['visibility', 'flip', 'move'].includes(event.type)));
    if (complex) {
      // Native acting, parenting and camera keys are shot-local on a hard
      // cut. Keep ALL frozen images (including alternate faces and mouths),
      // protected voices, font and actor catalog in the proof below.
      if (candidate.presentationId || sequence.cameraCut || sequence.occurrences.some(row => row.transitionIn) ||
          shots.some(shot => shot.layers.some(layer => layer.visualPlaceholder || layer.parentAttachment ||
            layer.animationTimeLink || layer.particleEmitter || layer.contactPasses?.length))) return;
    } else {
      const ids = new Set(shots.flatMap(shot =>
        collectExportPreparationMedia({ ...view, shots: [shot] }, undefined, undefined, [])
          .filter(row => row.asset.kind !== 'audio').map(row => row.asset.id)));
      const mediaManifest = candidate.mediaManifest.filter(row => row.kind === 'audio' || ids.has(row.assetId));
      if ([...ids].some(id => !mediaManifest.some(row => row.assetId === id && row.kind !== 'audio'))) return;
      scopedCandidate = { ...candidate, mediaManifest };
      isolatedCut = !candidate.presentationId && !sequence.cameraCut &&
        sequence.occurrences.every(row => !row.transitionIn && !row.exchange?.gap);
    }
  }
  if (decodedVideos && selectedIndex >= 0) {
    const videoIds = new Set(shots.flatMap(shot => shot.layers.flatMap(layer =>
      layer.source.kind === 'video' ? [layer.source.assetId] : [])));
    scopedCandidate = { ...scopedCandidate,
      mediaManifest: scopedCandidate.mediaManifest.filter(row => row.kind !== 'video' || videoIds.has(row.assetId)) };
  }
  // planEditorialSegmentQualification binds the actual captions to each
  // output range. An explicit empty track still suppresses native dialogue.
  // A plain hard cut has no neighbours in its picture. The segment clock
  // still carries the exact global and local times, trim, speed and direction.
  const pictureSequence = { ...sequence,
    ...(sequence.subtitleCues && { subtitleCues: [] }),
    ...(isolatedCut && { occurrences: [sequence.occurrences[selectedIndex]!] }),
  };
  const localIds = isolatedCut && new Set(scopedCandidate.mediaManifest.map(row => row.assetId));
  const pictureView = { ...view,
    assets: localIds ? view.assets.filter(asset => asset.kind === 'audio' || localIds.has(asset.id)) : view.assets,
    editorialSequences: view.editorialSequences?.map(row => row.id === sequence.id ? pictureSequence : row) };
  const visual = visualManifest({ ...scopedCandidate, project: pictureView }, shots, fontEnvironment, false, decodedVideos);
  if (visual.reason) return;
  const protectedAudioAssets = new Set<string>();
  const projectPictureShot = (shot: Shot) => {
    const voiceIds = new Set(shot.dialogues.flatMap(line =>
      [line.audioClipId, ...(line.voiceSplice?.clips.map(clip => clip.id) ?? [])]));
    const audibleOnly = new Set(shot.audioClips.filter(row =>
      (row.role === 'sfx' || row.role === 'bgm') && !voiceIds.has(row.id)).map(row => row.id));
    const audioClips = shot.audioClips.filter(row => !audibleOnly.has(row.id));
    audioClips.forEach(row => protectedAudioAssets.add(row.assetId));
    return { ...shot, audioClips,
      // These offsets adjust only already-bound non-voice recordings. Keep
      // every cue's driver, live anchor, visual targets and all other fields,
      // including binding membership, so visual cue edits still invalidate.
      effectCues: shot.effectCues?.map(cue => {
        const protectedOffsets = cue.audioSyncOffsets?.filter(row => !audibleOnly.has(row.clipId));
        return { ...cue, audioSyncOffsets: protectedOffsets?.length ? protectedOffsets : undefined };
      }) };
  };
  const pictureShots = shots.map(projectPictureShot);
  const sequenceInputs = { ...pictureSequence, range: undefined, occurrences: pictureSequence.occurrences.map(row => ({
    ...row, takeId: undefined,
    // The selection receipt controls later explicit transaction reversal,
    // not drawing. The actual changed source/Take and clock remain bound.
    ...(selectedIndex >= 0 ? { cueRetimeSelection: undefined } : {}),
  })) };
  return [visual.common, pictureShots, sequenceInputs,
    ...(sequence.subtitleCues ? [visual.fontSession] : []),
    view.assets.filter(asset => protectedAudioAssets.has(asset.id)),
    stableFrozenMediaManifest(scopedCandidate).filter(row => protectedAudioAssets.has(row.assetId)),
    candidate.dialogueSilence, candidate.presentationId, candidate.cameraMode, candidate.audioBus, candidate.mutedRoles];
}
