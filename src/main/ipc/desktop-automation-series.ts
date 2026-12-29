import { savedDeliveryProjectDigest } from '../services/delivery-provenance';
import { resolveCharacterPartAttachmentAtTime } from '../../domain/character-part-instance';
import { planAssemblyHandRepair } from '../../domain/services/AssemblyHandRepairService';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { matchesManagedBytes } from './desktop-automation-series-assembly';
import { habitScopeRank, resolveHabitPrecedence } from '../../domain/services/SeriesHabitPrecedence';
import { suggestCharacterMotionMapping, suggestCharacterBoneMotionMapping } from '../../domain/services/CharacterMotionMappingService';
import { ProjectResourceImportSelectionSchema } from '../../shared/project-resource-import-api';
import { shotApproval } from '../../domain/services/ShotFinalService';
import { buildHistoricalFlashbackSource } from '../../domain/services/HistoricalFlashbackService';
import type { ProjectResourceImportService } from '../services/ProjectResourceImportService';
import type { MuseHistorySelection } from '../../shared/muse-search-api';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { CharacterAction, CharacterActionEvent, Project } from '../../domain/models';
import { borrowedActionContentHash } from '../../domain/services/BorrowedCharacterAction';
import { collectPerformanceAppearanceSources, collectProjectResourceClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { collectPerformanceActionMix } from '../../domain/services/CharacterPerformanceEvidence';
import { evaluatePreparedShotAtTime, evaluateShotAtTime, type EvaluatedShot } from '../../domain/evaluate-shot-at-time';
import { prepareShot } from '../../domain/prepared-shot';
import { evaluateManualCamera } from '../../domain/shot-camera';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime, snapToFrame } from '../../domain/timeline/frame-grid';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../domain/layer-parent-space';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import {
  DesktopSeriesCommandSchema, SeriesRepetitionSchema, type SeriesRepetition, SeriesStyleDecisionSchema, SeriesMethodEvidenceLinkSchema, SeriesVoiceRecordSchema, WorkbenchVoiceAuditionSchema, SeriesBindingSchema, SeriesEpisodeSchema, SeriesEvidenceSchema, SeriesFactContextSchema, SeriesResourceSchema,
  type DesktopSeriesCommand, type SeriesRecommendationEcho, type SeriesRecommendationAdjustmentCost, type SeriesRecommendationTarget, type SeriesPerformanceHandoffRef, type SeriesPerformanceSearchRow, type SeriesRetainedMethod, type SeriesMethodEvidenceLink, type SeriesStyleDecision, type SeriesStyleDecisionView, type SeriesStyleHistoryEvidence, type SeriesStyleSuggestion, type WorkbenchPerformanceScope,
} from '../../shared/desktop-automation-series-api';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';
import { PathService } from '../services/PathService';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { inspectGenesisAsset, type GenesisAssetHealth } from '../services/genesis-asset-health';
import { ProjectService } from '../services/ProjectService';
import { createSavedProjectAssetGraph } from '../services/saved-project-asset-graph';
import { handleSeriesVoice, isVoiceOperation, type SeriesVoiceOperation, type SeriesVoiceAuditionRenderer } from './desktop-automation-series-voice';
import { openingShotFacts, observePairContinuity, suggestOpeningEdits, type LiveSeriesSnapshot } from './desktop-automation-series-opening';
import { SeriesAssemblyRecordSchema } from '../../shared/series-assembly-api';
import { bindSavedArsenalResultDirectory } from '../services/arsenal-storage';
import { LocalResourceLibraryService } from '../services/LocalResourceLibraryService';
import { assemblyHash, compareAssembly, inspectSavedAssembly, locateSavedAssembly, retryAssemblyContact, savedAssemblyEvidence, verifySavedAssemblyMedia } from './desktop-automation-series-assembly';
import { matchingCharacterBindings } from './desktop-automation-series-identity';
import type { createDesktopFrameObservationJobs } from './desktop-automation-frame-observation';

const ProjectionSchema = z.strictObject({
  assetId: z.string(), expressionId: z.string().nullable(), x: z.number(), y: z.number(),
  scaleX: z.number(), scaleY: z.number(), visible: z.boolean(), parentLayerId: z.string().nullable(),
});
const FactSchema = z.strictObject({
  id: z.string(), context: SeriesFactContextSchema,
  identityReview: z.strictObject({
    alternativeIds: z.array(z.string()).min(2).max(2), labels: z.record(z.string(), z.string()).optional(),
  }).optional(),
  historicalIdentityLabel: z.string().optional(),
  state: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('engineering-fact'), evidence: SeriesEvidenceSchema, projection: ProjectionSchema }),
    z.strictObject({ kind: z.literal('story-declaration'), declaredBy: z.string(), value: z.string() }),
    z.strictObject({ kind: z.literal('creative-inference'), declaredBy: z.string(), value: z.string() }),
  ]),
});
const SeriesStoreSchema = z.strictObject({
  version: z.literal(1),
  series: z.array(z.strictObject({
    id: z.string(), episodes: z.array(SeriesEpisodeSchema), bindings: z.array(SeriesBindingSchema),
    facts: z.array(FactSchema), resources: z.array(SeriesResourceSchema).default([]), voices: z.array(SeriesVoiceRecordSchema).max(100).default([]),
    assemblies: z.array(SeriesAssemblyRecordSchema).max(128).optional(),
    repetitionChoices: z.array(z.strictObject({
      episodeId: z.string(), resourceRecordId: z.string(), version: z.hash('sha256'), preference: SeriesRepetitionSchema,
    })).optional(),
    styleDecisions: z.array(SeriesStyleDecisionSchema).max(128).optional(),
    closeoutDismissals: z.array(z.strictObject({ token: z.hash('sha256'), episodeId: z.string(), shotId: z.uuid(), recordedBy: z.string().min(1).max(256) })).max(512).optional(),
    methodEvidenceLinks: z.array(SeriesMethodEvidenceLinkSchema).max(128).optional(),
    styleRejections: z.array(z.strictObject({
      key: z.string().regex(/^[0-9a-f]{64}$/u), witnesses: z.array(z.string().regex(/^[0-9a-f]{64}$/u)),
    })).optional(),
  })),
});
// Local continuity backup, deliberately not an export/handoff or a new approval owner.
const StyleBackupStoreSchema = z.strictObject({ version: z.literal(1), backups: z.array(z.strictObject({
  id: z.uuid(), seriesId: z.string(), episode: SeriesEpisodeSchema,
  decisions: z.array(SeriesStyleDecisionSchema).min(1).max(24),
  titles: z.array(z.string().trim().min(1).max(80)).min(1).max(24).optional(),
}).refine(row => !row.titles || (row.titles.length === row.decisions.length && new Set(row.titles).size === row.titles.length))).max(16) });
type Store = z.infer<typeof SeriesStoreSchema>;
type Series = Store['series'][number];
type Binding = Series['bindings'][number];
type Fact = Series['facts'][number];
type Episode = Series['episodes'][number];
// Recipients retain their exact episode IDs; only display ambiguous names
// with the already unique production order, across all three director entry
// points (approval, packet preparation, withdrawal).
function handoffRecipients(episodes: readonly Episode[], source?: string) {
  const recipients = episodes.filter(episode => episode.episodeId !== source);
  const counts = new Map<string, number>();
  for (const episode of recipients) counts.set(episode.label, (counts.get(episode.label) ?? 0) + 1);
  const ordered = (episode: Episode) => episode.label + ' · 制作顺序 ' + episode.productionOrder;
  const labels = recipients.map(row => (counts.get(row.label) ?? 0) > 1 ? ordered(row) : row.label);
  // An actual title can itself look like a disambiguated one. In this
  // case a unique final production order for every recipient avoids chains.
  const collision = new Set(labels).size !== labels.length;
  return recipients.map((row, i) => ({ episodeId: row.episodeId, label: collision ? ordered(row) : labels[i]! }));
}


const MAX_STORE_BYTES = 4 * 1024 * 1024;
const MAX_APPROVED_CAMERA_PROJECT_BYTES = 64 * 1024 * 1024;
const projectPath = new PathService();
const samePath = (left: string, right: string) =>
  projectPath.comparisonKey(left) === projectPath.comparisonKey(right);
const ok = (data: Record<string, unknown>): DesktopAutomationResult => ({ ok: true, data });
const reject = (message: string): DesktopAutomationResult => ({ ok: false, code: 'INVALID_REQUEST', message });

function matchesLayer(project: Project, binding: Binding, shot: Project['shots'][number],
  layer: Project['shots'][number]['layers'][number]) {
  switch (binding.kind) {
    case 'character': return layer.source.kind === 'character' &&
      (binding.objectId === layer.id || binding.objectId === layer.source.characterId);
    case 'prop': return shot.backgroundLayerId !== layer.id && layer.source.kind === 'asset' &&
      (binding.objectId === layer.id || binding.objectId === layer.source.assetId);
    case 'scene': return (layer.id === shot.backgroundLayerId && layer.id === binding.objectId) ||
      (shot.sharedSceneLink?.sharedSceneId === binding.objectId && layer.id === shot.backgroundLayerId &&
        project.sharedScenes?.some(item => item.id === binding.objectId));
  }
}
function bindingExists(project: Project, binding: Binding): boolean {
  return (binding.kind === 'character' && project.characters.some(item => item.id === binding.objectId)) ||
    (binding.kind === 'scene' && Boolean(project.sharedScenes?.some(item => item.id === binding.objectId))) ||
    project.shots.some(shot => shot.layers.some(layer => matchesLayer(project, binding, shot, layer)));
}
function sample(project: Project, binding: Binding, evidence: z.infer<typeof SeriesEvidenceSchema>, frame?: EvaluatedShot) {
  const shot = project.shots.find(item => item.id === evidence.shotId);
  const layer = shot?.layers.find(item => item.id === evidence.layerId);
  if (!shot || !layer || !matchesLayer(project, binding, shot, layer) || evidence.timeMs >= shot.durationMs) return null;
  const evaluated = (frame ?? evaluateShotAtTime(shot, evidence.timeMs, project)).layers.find(item => item.id === layer.id);
  if (!evaluated || evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback) return null;
  const world = evaluatedLayerWorldMatrix(evaluated);
  return {
    assetId: evaluated.assetId, expressionId: evaluated.currentExpressionId ?? null,
    x: world.tx, y: world.ty, scaleX: evaluated.scaleX, scaleY: evaluated.scaleY,
    visible: evaluated.visible, parentLayerId: resolveLayerParentBindingAtTime(layer, evidence.timeMs)?.parentLayerId ?? null,
  };
}
function matchingLayerBindings(project: Project, bindings: readonly Binding[], episodeId: string,
  shot: Project['shots'][number], layer: Project['shots'][number]['layers'][number]) {
  if (layer.source.kind === 'character')
    return matchingCharacterBindings(bindings, episodeId, layer.source.characterId, layer.id);
  return bindings.filter(binding => binding.episodeId === episodeId && matchesLayer(project, binding, shot, layer));
}

function matchingEvidenceBinding(project: Project, bindings: readonly Binding[], episodeId: string, identityId: string,
  evidence: z.infer<typeof SeriesEvidenceSchema>) {
  const shot = project.shots.find(row => row.id === evidence.shotId);
  const layer = shot?.layers.find(row => row.id === evidence.layerId);
  return shot && layer && matchingLayerBindings(project, bindings, episodeId, shot, layer)
    .find(binding => binding.identityId === identityId);
}

function exactHabitActor(project: Project, bindings: readonly Binding[], episodeId: string, identityId: string,
  selection: { shotId: string; layerId: string }) {
  const shot = project.shots.find(row => row.id === selection.shotId);
  const layer = shot?.layers.find(row => row.id === selection.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') return false;
  const ids = new Set(matchingLayerBindings(project, bindings, episodeId, shot, layer).map(row => row.identityId));
  return ids.size === 1 && ids.has(identityId);
}

function overlappingCharacterBinding(project: Project, left: Binding, right: Binding) {
  return left.kind === 'character' && right.kind === 'character' && left.episodeId === right.episodeId &&
    (left.objectId === right.objectId || project.shots.some(shot => shot.layers.some(layer =>
      matchesLayer(project, left, shot, layer) && matchesLayer(project, right, shot, layer))));
}

function isIdentityOperation(command: DesktopSeriesCommand): command is Extract<DesktopSeriesCommand, {
  action: 'identity-list' | 'bind-appearance' | 'preview-identity-split' | 'apply-identity-split' | 'resolve-identity-fact';
}> {
  return command.action === 'identity-list' || command.action === 'bind-appearance' ||
    command.action === 'preview-identity-split' || command.action === 'apply-identity-split' || command.action === 'resolve-identity-fact';
}

type EngineeringFact = Fact & { state: Extract<Fact['state'], { kind: 'engineering-fact' }> };
type Projection = z.infer<typeof ProjectionSchema>;
type EvidenceStatus = 'declared' | 'inferred' | 'verified' | 'stale' | 'unavailable' | 'mismatched';
type EngineeringEvidence = { status: Exclude<EvidenceStatus, 'declared' | 'inferred'>; project?: Project };
type Comparison = { changes: string[]; gaps: string[] };

function isEngineering(fact: Fact): fact is EngineeringFact {
  return fact.state.kind === 'engineering-fact';
}

/** Use one topic key for lookup, peer grouping and projection selection, without changing authored labels. */
function canonicalTopic(topic: string): string {
  const normalized = topic.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
  switch (normalized) {
    case '站位': return 'position';
    case '姿态': return 'pose';
    case '可见性': return 'visibility';
    case '比例': return 'scale';
    case 'attachment': case '父子关系': return 'parent';
    case '外观': return 'appearance';
    case '画风': case '美术风格': case 'art-style': return 'visual-style';
    default: return normalized;
  }
}

function peerKey(fact: Fact): string {
  return JSON.stringify([fact.context.identityId, canonicalTopic(fact.context.topic), fact.state.kind]);
}

function compareProjections(series: Series,
  left: { context: Fact['context']; project: Project; projection: Projection; evidence: z.infer<typeof SeriesEvidenceSchema> },
  right: typeof left,
): Comparison {
  const changes: string[] = [];
  const gaps: string[] = [];
  const a = left.projection, b = right.projection;
  const close = (l: number, r: number) => Math.abs(l - r) <= 1e-6;
  const positions = () => {
    if (left.project.width !== right.project.width || left.project.height !== right.project.height) {
      gaps.push('different-canvas');
    } else {
      if (!close(a.x, b.x)) changes.push('x');
      if (!close(a.y, b.y)) changes.push('y');
    }
  };
  const scales = () => {
    if (!close(a.scaleX, b.scaleX)) changes.push('scaleX');
    if (!close(a.scaleY, b.scaleY)) changes.push('scaleY');
  };
  const visibility = () => { if (a.visible !== b.visible) changes.push('visible'); };
  const parents = () => {
    if (!a.parentLayerId || !b.parentLayerId || left.project.id === right.project.id) {
      if (a.parentLayerId !== b.parentLayerId) changes.push('parent');
      return;
    }
    const mapParent = (side: typeof left) => {
      const shot = side.project.shots.find(item => item.id === side.evidence.shotId);
      const layer = shot?.layers.find(item => item.id === side.projection.parentLayerId);
      if (!shot || !layer) return undefined;
      const matches = new Set(matchingLayerBindings(side.project, series.bindings, side.context.episodeId,
        shot, layer).map(item => item.identityId));
      return matches.size === 1 ? matches.values().next().value : undefined;
    };
    const leftParent = mapParent(left), rightParent = mapParent(right);
    if (!leftParent || !rightParent) gaps.push('unbound-parent-identity');
    else if (leftParent !== rightParent) changes.push('parent');
  };
  const appearance = () => {
    if (left.project.id === right.project.id) {
      if (a.assetId !== b.assetId) changes.push('asset');
      if (a.expressionId !== b.expressionId) changes.push('expression');
      return;
    }
    const hash = (project: Project, assetId: string) =>
      project.assets.find(item => item.id === assetId)?.sha256;
    const l = hash(left.project, a.assetId), r = hash(right.project, b.assetId);
    // Identical bound actor and known bitmap digest prove this observation's visible source only.
    // Different/missing digests or local expression IDs do not determine fictional costume or mood.
    if (!l || l !== r) gaps.push('cross-project-appearance-unverified');
  };
  switch (canonicalTopic(left.context.topic)) {
    case 'position': positions(); break;
    case 'pose': positions(); scales(); visibility(); break;
    case 'visibility': visibility(); break;
    case 'scale': scales(); break;
    case 'parent': parents(); break;
    case 'appearance': appearance(); break;
    default: gaps.push('unsupported-engineering-topic');
  }
  return { changes, gaps };
}

function withFact(series: Series, fact: Fact): void {
  const index = series.facts.findIndex(item => item.id === fact.id);
  if (index >= 0) series.facts[index] = fact;
  else series.facts.push(fact);
}

function findResource(project: Project, record: Pick<Series['resources'][number], 'kind' | 'resourceId'>) {
  const items = record.kind === 'recipe' ? project.actionRecipes : record.kind === 'animation-segment' ? project.animationSegments
    : record.kind === 'motion-preset' ? project.userMotionPresets : record.kind === 'whole-shot' ? project.shots
      : record.kind === 'character-action' ? project.characters.flatMap(character =>
        (character.actions ?? []).filter(action => !('instanceScope' in action && action.instanceScope)))
      : record.kind === 'character' ? project.characters
      : record.kind === 'character-skin' ? project.characters.flatMap(character => character.mode === 'composite' ? [] : character.skins ?? [])
      : record.kind === 'image' || record.kind === 'audio' ? project.assets.filter(asset => asset.kind === record.kind)
      : record.kind === 'shared-scene' ? project.sharedScenes : project.shotTemplates;
  const matches = items?.filter(item => item.id === record.resourceId);
  return matches?.length === 1 ? matches[0] : undefined;
}

type Resource = Series['resources'][number];
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type CloseoutPart = { kind: Resource['kind']; resourceId: string; name: string; shotId: string; timeMs: number; definitionHash: string };
type CloseoutScan = { remaining: number; detailedRemaining: number; partial: boolean };
const newCloseoutScan = (): CloseoutScan => ({ remaining: 1024, detailedRemaining: 256, partial: false });

/** Probe actual formal Timeline frames, without enumerating an arbitrarily
 * long Shot. Linear/standard ease opacity and fade windows first become
 * positive at their first interior sample (step at its end); their authored
 * boundaries, plus the following frame, suffice. Custom curve windows
 * and source-release may expose other inputs mid-window: sample these within
 * the review budget and explicitly leave any unexamined span unresolved. */
function* closeoutVisualTimes(shot: Project['shots'][number], fps: number, scan: CloseoutScan) {
  const firstFrame = (timeMs: number) => {
    const index = frameIndexForTimeMs(timeMs, fps);
    return frameTimeMs(index, fps) < timeMs ? index + 1 : index;
  };
  const lastFrame = firstFrame(shot.durationMs) - 1;
  const frames = new Set<number>();
  const detail: { first: number; last: number }[] = [];
  const add = (frame: number) => {
    if (frame < 0 || frame > lastFrame || frames.has(frame)) return true;
    if (frames.size >= scan.remaining) { scan.partial = true; return false; }
    frames.add(frame);
    return true;
  };
  const sample = (time: number) => {
    const frame = firstFrame(time);
    add(frame);
    // An event may start on a zero-opacity/weight sample; the first
    // strictly later frame is the earliest possible visible sample.
    if (frameTimeMs(frame, fps) === time) add(frame + 1);
  };
  const detailed = (start: number, end: number) => {
    const first = firstFrame(start), last = Math.min(lastFrame, firstFrame(end));
    if (first <= last) detail.push({ first, last });
  };
  add(0);
  for (const event of shot.timelineEvents) {
    if (event.type !== 'visibility' && event.type !== 'opacity' &&
        event.type !== 'character-skin' && event.type !== 'character-action') continue;
    sample(event.startMs); sample(event.endMs);
    if (event.type === 'opacity' && event.from !== event.to && event.curveToNext)
      detailed(event.startMs, event.endMs);
    if (event.type === 'character-action') {
      if (event.fadeInMs) {
        const end = Math.min(event.endMs, event.startMs + event.fadeInMs);
        sample(end);
        if (event.fadeInCurve?.curve) detailed(event.startMs, end);
      }
      if (event.fadeOutMs) {
        const start = Math.max(event.startMs, event.endMs - event.fadeOutMs);
        sample(start);
        if (event.fadeOutCurve?.curve) detailed(start, event.endMs);
      }
      if (event.sourceEndBehavior === 'release') detailed(event.startMs, event.endMs);
    }
  }
  // Prioritize the event boundaries even after a long custom ramp. A later
  // known clothing/action boundary must not vanish behind its prefix.
  let scannedThrough = -1;
  for (const range of detail.sort((a, b) => a.first - b.first)) {
    const first = Math.max(scannedThrough + 1, range.first);
    for (let frame = first; frame <= range.last; frame++) {
      if (!frames.has(frame)) {
        if (!scan.detailedRemaining || !add(frame)) { scan.partial = true; break; }
        scan.detailedRemaining--;
      }
      scannedThrough = frame;
    }
  }
  scan.remaining -= frames.size;
  for (const frame of [...frames].sort((a, b) => a - b)) yield frameTimeMs(frame, fps);
}

/** Authoring inputs of approved final shots, never an assertion about
 * composited pixels or audibility. One exact formal resource per episode. */
function closeoutParts(project: Project, at?: { shotId: string; timeMs: number }, scan = newCloseoutScan()): CloseoutPart[] {
  const parts = new Map<string, CloseoutPart>();
  for (const shot of project.shots) {
    if (at && shot.id !== at.shotId || !project.shotFinals?.some(row => row.shotId === shot.id) || shotApproval(project, shot.id)?.status !== 'approved') continue;
    const include = (kind: Resource['kind'], resourceId: string, timeMs = 0) => {
      if (timeMs < 0 || timeMs >= shot.durationMs || at && timeMs !== at.timeMs) return;
      const key = JSON.stringify([kind, resourceId]);
      if (parts.has(key)) return; // Definition is immutable within this snapshot.
      const formal = findResource(project, { kind, resourceId });
      if (!formal) return;
      const definitionHash = fingerprint(formal);
      parts.set(key, { kind, resourceId, name: formal.name, shotId: shot.id, timeMs, definitionHash });
    };
    if (shot.sharedSceneLink) include('shared-scene', shot.sharedSceneLink.sharedSceneId);
    let prepared: ReturnType<typeof prepareShot> | undefined;
    const layers = new Map(shot.layers.map(layer => [layer.id, layer]));
    for (const time of at ? [at.timeMs] : closeoutVisualTimes(shot, project.fps, scan)) {
      if (time < 0 || time >= shot.durationMs) continue;
      const frame = evaluatePreparedShotAtTime(prepared ??= prepareShot(project, shot), time);
      for (const visible of frame.layers) {
        if (!visible.visible || visible.opacity <= 0 || visible.control || visible.coverageMask?.role === 'mask-layer') continue;
        const layer = layers.get(visible.id);
        if (!layer) continue;
        const source = layer.source;
        if (source.kind === 'asset') include('image', source.assetId, time);
        if (source.kind !== 'character') continue;
        include('character', source.characterId, time);
        // Local appearance overrides remain in the whole-shot candidate,
        // not a falsely reusable named skin.
        if (!layer.characterAppearance || Object.keys(layer.characterAppearance).every(key => key === 'skinId')) {
          if (visible.activeSkinId) include('character-skin', visible.activeSkinId, time);
        }
        if (visible.characterAction) include('character-action', visible.characterAction.id, time);
        const layered = visible.layeredCharacterAction;
        if (layered) {
          for (const segment of layered.mix ?? [{ action: layered.action }])
            include('character-action', segment.action.id, time);
        }
      }
    }
    for (const clip of shot.audioClips) if (clip.role === 'sfx' && !clip.muted && clip.volume > 0 && clip.endMs > clip.startMs) {
      include('audio', clip.assetId, clip.startMs);
    }
  }
  return [...parts.values()];
}

function resourceEvidence(project: Project, resource: Resource) {
  const found = findResource(project, resource);
  if (!found) return { status: 'stale' as const };
  const shot = resource.sourcePin?.location && project.shots.find(item => item.id === resource.sourcePin?.location?.shotId);
  if (resource.sourcePin && (resource.sourcePin.projectId !== project.id || resource.sourcePin.definitionHash !== fingerprint(found) ||
    (resource.sourcePin.location && (!shot || resource.sourcePin.location.timeMs >= shot.durationMs)))) return { status: 'stale' as const };
  // A closeout part is evidence of an exact finalized use, not just the
  // continued presence of a similarly named resource somewhere in the file.
  // Keep the retained location; never silently repoint to a later occurrence.
  if (resource.closeoutToken && resource.kind !== 'whole-shot') {
    const location = resource.sourcePin?.location;
    if (!location || !closeoutParts(project, location).some(part => part.kind === resource.kind &&
        part.resourceId === resource.resourceId && part.definitionHash === resource.sourcePin?.definitionHash))
      return { status: 'stale' as const };
  }
  return { status: 'verified' as const, resource: found };
}
function matchingBorrow(project: Project, characterId: string, action: CharacterAction, source: Pick<Project, 'id'>,
  sourceOwnerId: string, resource: Resource, currentSource: CharacterAction, seriesId: string) {
  const stamp = action.borrowedAction;
  if (!stamp || stamp.targetProjectId !== project.id || stamp.targetCharacterId !== characterId ||
    stamp.targetActionId !== action.id || stamp.sourceProjectId !== source.id ||
    stamp.sourceCharacterId !== sourceOwnerId || stamp.sourceActionId !== resource.resourceId ||
    stamp.sourceDefinitionHash !== (resource.sourcePin?.definitionHash ?? fingerprint(currentSource)) ||
    stamp.sourceOccurrence && (stamp.sourceOccurrence.resourceRecordId!==resource.id || stamp.sourceOccurrence.seriesId!==seriesId ||
      resource.selection && (stamp.sourceOccurrence.shotId!==resource.selection.shotId ||
        stamp.sourceOccurrence.layerId!==resource.selection.layerId || stamp.sourceOccurrence.eventId!==resource.selection.eventId ||
        stamp.sourceOccurrence.startMs<resource.selection.startMs || stamp.sourceOccurrence.endMs>resource.selection.endMs))) return undefined;
  return stamp;
}

function matchingScopedOrigin(action: CharacterAction, layerId: string): string | undefined {
  if (!('originActionId' in action) || typeof action.originActionId !== 'string' ||
      !('instanceScope' in action)) return undefined;
  const scope = action.instanceScope;
  return scope && typeof scope === 'object' && 'layerId' in scope && scope.layerId === layerId
    ? action.originActionId : undefined;
}

function occurrencePlayback(event: CharacterActionEvent) {
  const { sourceStartMs, sourceEndMs, loopCount, sourceEndBehavior } = event;
  return { basis: 'authored' as const, playbackRate: event.playbackRate ?? 1, reverse: event.reverse ?? false, loop: event.loop ?? false,
    sourceStartMs, sourceEndMs, loopCount, sourceEndBehavior };
}

/** Compare only actual reviewed source and explicitly selected saved target
 * occurrences. Count adjustment/review categories, never assert person-time,
 * physical motion compatibility, zero work or a successful application. */
function recommendationOccurrence(project: Project, selection: SeriesRecommendationTarget) {
  const shot = project.shots.find(item => item.id === selection.shotId);
  const layer = shot?.layers.find(item => item.id === selection.layerId);
  if (!shot || layer?.source.kind !== 'character') return undefined;
  const actorId = layer.source.characterId;
  const actor = project.characters.find(item => item.id === actorId);
  const event = shot?.timelineEvents.find(item => item.id === selection.eventId);
  if (event?.type !== 'character-action' || event.layerId !== layer.id ||
      selection.startMs < event.startMs || selection.endMs > event.endMs || !actor) return undefined;
  const action = actor.actions?.find(item => item.id === event.actionId);
  return action ? { actor, action, event, shot, layer, durationMs: selection.endMs - selection.startMs } : undefined;
}
function recommendAdjustment(source: Project, selection: SeriesRecommendationTarget,
  target: Project, receiving: SeriesRecommendationTarget): SeriesRecommendationAdjustmentCost['estimate'] {
  const from = recommendationOccurrence(source, selection), to = recommendationOccurrence(target, receiving);
  if (!from || !to) return { status: 'unknown' };
  const steps: Extract<SeriesRecommendationAdjustmentCost['estimate'], { status: 'estimated' }>['steps'] = [{ kind: 'review-conditions' }];
  if (from.durationMs !== to.durationMs) steps.push({ kind: 'fit-duration', differenceMs: to.durationMs - from.durationMs });
  if (fingerprint(occurrencePlayback(from.event)) !== fingerprint(occurrencePlayback(to.event))) steps.push({ kind: 'review-playback' });
  // The raw actor definition does not prove the selected occurrence's
  // effective skin, rig, or mapping at this time. A different occurrence
  // requires the native compatibility review; mapping workload stays unknown.
  if (source.id !== target.id || from.actor.id !== to.actor.id ||
      selection.shotId !== receiving.shotId || selection.layerId !== receiving.layerId ||
      selection.eventId !== receiving.eventId ||
      fingerprint(collectPerformanceAppearanceSources(source, from.actor, from.shot, from.layer, selection.startMs, selection.endMs)
        .schedule.map(row => ({ ...row, at: row.at - selection.startMs }))) !==
      fingerprint(collectPerformanceAppearanceSources(target, to.actor, to.shot, to.layer, receiving.startMs, receiving.endMs)
        .schedule.map(row => ({ ...row, at: row.at - receiving.startMs })))) {
    steps.push({ kind: 'check-actor-compatibility', mapping: 'unknown' });
  }
  steps.push({ kind: 'rehearse' });
  return { status: 'estimated', stepCount: steps.length, steps };
}

function borrowedTarget(project: Project, characterId: string, source: Project, resource: Resource, seriesId: string) {
  if (resource.kind !== 'character-action') return { status: 'not-an-action' };
  const owner = project.characters.find(character => character.id === characterId);
  if (!owner) return { status: 'missing-target' };
  const sourceOwner = source.characters.find(character => character.actions?.some(action => action.id === resource.resourceId));
  const sourceAction = sourceOwner?.actions?.find(action => action.id === resource.resourceId);
  if (!sourceOwner || !sourceAction) return { status: 'source-unavailable' };
  const owned = new Map((owner.actions ?? []).map(action => [action.id, action]));
  const actions = (owner.actions ?? []).flatMap(action => {
    const stamp = matchingBorrow(project, characterId, action, source, sourceOwner.id, resource, sourceAction, seriesId);
    if (!stamp) return [];
    const placements = [];
    for (const shot of project.shots) {
      const matchingLayers = new Set(shot.layers.filter(layer => layer.source.kind === 'character' &&
        layer.source.characterId === characterId).map(layer => layer.id));
      for (const event of shot.timelineEvents) {
        if (event.type !== 'character-action' || !matchingLayers.has(event.layerId)) continue;
        const used = owned.get(event.actionId);
        const derivative = used && matchingScopedOrigin(used, event.layerId) === action.id;
        if (event.actionId === action.id || derivative) placements.push({ shotId: shot.id, layerId: event.layerId,
          eventId: event.id, actionId: event.actionId, startMs: event.startMs, endMs: event.endMs, playback: occurrencePlayback(event),
          ...(derivative ? { adaptation: 'modified' } : {}) });
      }
    }
    return [{ actionId: action.id, characterId, sourceProjectUpdatedAt: stamp.sourceProjectUpdatedAt,
      sourceDefinitionHash: stamp.sourceDefinitionHash, sourceOccurrence: stamp.sourceOccurrence, placements,
      adaptation: borrowedActionContentHash(action) === stamp.importedContentHash ? 'as-imported' : 'modified' }];
  });
  return { status: actions.some(action => action.placements.length) ? 'placed' :
    actions.length ? 'imported-not-placed' : 'not-imported', actions };
}

function savedActionUse(project: Project, source: Project, resource: Resource,
  target: Extract<DesktopSeriesCommand, { action: 'record-resource-use' }>['use'], seriesId: string) {
  if (resource.kind !== 'character-action') return undefined;
  const sourceOwners = source.characters.filter(character => character.actions?.some(action => action.id === resource.resourceId));
  if (sourceOwners.length !== 1) return undefined;
  const shot = project.shots.find(item => item.id === target.shotId);
  const layer = shot?.layers.find(item => item.id === target.layerId);
  if (layer?.source.kind !== 'character') return undefined;
  const characterId = layer.source.characterId;
  const actor = project.characters.find(item => item.id === characterId);
  const event = shot?.timelineEvents.find(item => item.id === target.eventId);
  if (!actor || event?.type !== 'character-action' || event.layerId !== layer.id) return undefined;
  const action = actor.actions?.find(item => item.id === event.actionId);
  if (!action) return undefined;
  const sourceOwner = sourceOwners[0]!;
  const sourceAction = sourceOwner.actions!.find(item => item.id === resource.resourceId)!;
  const scopedOriginId = matchingScopedOrigin(action, layer.id);
  const origin = scopedOriginId ? actor.actions?.find(item => item.id === scopedOriginId) : undefined;
  const stamp = matchingBorrow(project, actor.id, origin || action, source, sourceOwner.id, resource, sourceAction, seriesId);
  const persisted = { ...target, projectId: project.id, actionId: event.actionId, startMs: event.startMs,
    endMs: event.endMs, definitionHash: fingerprint({ action, event }), playback: occurrencePlayback(event) };
  if (stamp) return { ...persisted, characterId: actor.id,
    adaptation: !origin && borrowedActionContentHash(action) === stamp.importedContentHash ? 'as-imported' as const : 'modified' as const,
    sourceProjectId: stamp.sourceProjectId, sourceCharacterId: stamp.sourceCharacterId, sourceActionId: stamp.sourceActionId,
    sourceDefinitionHash: stamp.sourceDefinitionHash, sourceOccurrence: stamp.sourceOccurrence, sourceProjectUpdatedAt: stamp.sourceProjectUpdatedAt,
    // Cross-project transfers do not carry a trusted snapshot of the mutable series location.
  };
  const provenance = actor.importProvenance;
  const expectedActionId = source.id === project.id ? actor.id === sourceOwners[0]!.id ? resource.resourceId : undefined :
    provenance?.sourceProjectId === source.id && provenance.sourceDefinitionId === sourceOwners[0]!.id
      ? provenance.actionIdMap?.[resource.resourceId] : undefined;
  if (!expectedActionId || event.actionId !== expectedActionId) return undefined;
  return persisted;
}
type Approval = NonNullable<Resource['approval']>;
/** Internal Main-only receipt for the exact version and authority that produced a result. */
export type PerformancePresentation = {
  seriesId: string; work: Episode; episode: Episode; resource: Resource;
  saved?: { root: string; version: string };
};
export type ApprovedHistoryRange = {
  root: string; project: Project; episodeId: string; resourceId: string; labels: string[]; presentation: PerformancePresentation;
  occurrence?: Extract<DesktopSeriesCommand, { action: 'observe-performance' }>['occurrence'];
  approvedScene?: { purpose: string; reason: string; conditions: string; scope: 'series' | 'work'; sourceProjectSha256?: string };
};
type HistoricalSearchChoice = { label: string; range: MuseHistorySelection; presentation: PerformancePresentation };
type HistoricalActionPin = {
  seriesId: string; resourceRecordId: string; sourceProjectId: string; sourceRoot: string; sourceProjectUpdatedAt: string;
};
const approvalsOf = (resource: Resource): Approval[] => [
  ...(resource.approval ? [resource.approval] : []), ...(resource.scopedApprovals ?? []),
];
// Clearing audit history is not a grant to publish the old private source.
const motionHandoffRestricted = (resource: Resource) => !!resource.motionHandoffRestricted ||
  [...approvalsOf(resource), ...(resource.approvalHistory ?? [])].some(row => row.scope.kind === 'work-motion');
function archiveApprovals(resource: Resource, approvals: Approval[], outcome: NonNullable<Resource['approvalHistory']>[number]['outcome']) {
  const sourcePin = resource.sourcePin;
  if (!sourcePin || !approvals.length) return resource.approvalHistory;
  return [...(resource.approvalHistory ?? []), ...approvals.map(approval => ({ ...approval, sourcePin, outcome }))];
}
function retainablePerformanceNote(approval: Approval): string | undefined {
  return approval.scope.kind !== 'work-motion' && approval.retainMethodText && approval.note && approval.performance?.usage === 'example' &&
    approval.performance.styleChoice?.motive !== 'constraint' ? approval.note : undefined;
}
function retainedMethodRows(resource: Resource) {
  return [...approvalsOf(resource), ...(resource.approvalHistory ?? []).filter(row => row.outcome !== 'superseded').reverse()]
    .flatMap(row => {
      const text = retainablePerformanceNote(row);
      return text && row.performance ? [{ row, text, methodRef: fingerprint([resource.id, row.scope, text]) }] : [];
    });
}
function samePerformance(left: Resource['selection'], right: Resource['selection']) {
  return left?.shotId === right?.shotId && left?.layerId === right?.layerId && left?.eventId === right?.eventId &&
    left?.startMs === right?.startMs && left?.endMs === right?.endMs;
}
// Suitability on the resource is a mutable review draft. Only the wording
// captured in this exact approval may travel with its saved performance.
function reviewedSuitability(approval: Approval) {
  return approval.performance?.purpose ?? approval.performance?.conditions ?? '';
}
function visibleApprovalForWork<T extends Approval>(approval: T, sourceEpisodeId: string, receiverEpisodeId: string): T {
  if (sourceEpisodeId === receiverEpisodeId) return approval;
  const { finishedEvidence, ...visible } = approval;
  void finishedEvidence;
  return visible as T;
}
const approvalContent = (approval?: Approval) => {
  if (!approval?.performance) return approval ?? null;
  const { comparisonId, ...performance } = approval.performance;
  void comparisonId;
  return { ...approval, performance };
};
const sameScope = (left: Approval['scope'], right: Approval['scope']) =>
  left.kind === right.kind && (left.kind === 'habit' && right.kind === 'habit' ? fingerprint(left) === fingerprint(right) : left.kind === 'series' || ((left.kind === 'work' || left.kind === 'work-motion') && (right.kind === 'work' || right.kind === 'work-motion') ?
    left.episodeId === right.episodeId : left.kind === 'style' && right.kind === 'style' && left.label === right.label));

type StyleReviewCandidate = { key: string; witnesses: string[]; suggestion: SeriesStyleSuggestion;
  representatives: Map<string, { approval: Approval; root: string; version: string }>;
  sources: { episodeId: string; root: string; version: string }[] };

function decisionHabitStatus(series: Series, decision: SeriesStyleDecision) {
  if (!decision.habit) return decision.hadHabit ? 'withdrawn' as const : 'none' as const;
  const resource = series.resources.find(row => row.id === decision.habit?.resourceRecordId);
  const live = resource?.scopedApprovals?.find(row => sameScope(row.scope, decision.habit!.scope) && row.performance?.usage === 'example');
  return !live ? 'withdrawn' as const : fingerprint(live) === decision.habit.approvalHash ? 'recorded' as const : 'changed' as const;
}

function removeDecisionHabit(series: Series, decision: SeriesStyleDecision) {
  if (!decision.habit) return true;
  const resource = series.resources.find(row => row.id === decision.habit?.resourceRecordId);
  if (!resource) return true; // Deleted source already removed its native habit.
  const live = resource.scopedApprovals?.find(row => sameScope(row.scope, decision.habit!.scope) &&
    row.performance?.usage === 'example');
  if (!live) return true;
  if (fingerprint(live) !== decision.habit.approvalHash) return false; // A later manual approval owns this exact scope.
  resource.approvalHistory = archiveApprovals(resource, [live], 'withdrawn');
  resource.scopedApprovals = resource.scopedApprovals?.filter(row => row !== live);
  return true;
}

function matchesRecommendationScope(scope: NonNullable<Resource['approval']>['scope'],
  query: Extract<DesktopSeriesCommand, { action: 'query' | 'set-repetition' }>) {
  return scope.kind === 'series' || (scope.kind === 'work' ? scope.episodeId === query.episodeId :
    scope.kind === 'style' && scope.label === query.recommendationStyle);
}

function performanceEvidence(project: Project, resource: Resource,
  performance: NonNullable<Resource['selection']>, dependencies?: Set<string>) {
  if (resource.kind !== 'character-action') return undefined;
  const shot = project.shots.find(item => item.id === performance.shotId);
  const layer = shot?.layers.find(item => item.id === performance.layerId);
  if (layer?.source.kind !== 'character') return undefined;
  const actorId = layer.source.characterId;
  const actor = project.characters.find(item => item.id === actorId);
  const event = shot?.timelineEvents.find(item => item.id === performance.eventId);
  const action = actor?.actions?.find(item => item.id === resource.resourceId);
  if (event?.type !== 'character-action' || event.layerId !== layer.id || event.actionId !== resource.resourceId ||
    !actor || !action || performance.startMs < event.startMs ||
    performance.endMs > event.endMs) return undefined;
  if (!shot) return undefined;
  const actionMixEvidence = collectPerformanceActionMix(project, actor, shot, layer, event, action, performance);
  const look = collectPerformanceAppearanceSources(project, actor, shot, layer, performance.startMs, performance.endMs);
  const { assets, animations } = collectProjectResourceClosure(project, [
    { kind: 'character-action', id: event.actionId },
    ...[...look.animations].map(id => ({ kind: 'animation' as const, id })),
  ]);
  for (const asset of assets) look.assets.add(asset.id);
  if (dependencies) for (const id of look.assets) dependencies.add(id);
  const versions = new Map(project.assets.filter(asset => look.assets.has(asset.id)).map(asset => [asset.id, asset.sha256]));
  const { actions, importProvenance, name: actorName, ...performer } = actor;
  const { name: layerName, ...occurrence } = layer;
  void actions; void importProvenance; void actorName; void layerName;
  // Pin the selected actor's underlying rig/rest appearance and the layer that
  // evaluates it, without pulling unrelated actors or the actor's other Action definitions.
  return fingerprint({ action, event, performer, occurrence, startMs: performance.startMs, endMs: performance.endMs,
    animations, appearanceSchedule: look.schedule, ...actionMixEvidence, assets: [...look.assets].sort().map(id => ({ id, present: versions.has(id), sha256: versions.get(id) })) });
}

function statusOf(resource: Resource): Resource['status'] {
  return approvalsOf(resource).length || resource.status === 'director-approved' ? 'director-approved' :
    resource.actualUses?.length || resource.status === 'used' ? 'used' : 'unused-candidate';
}

/** App-local continuity metadata; native projects are opened only through the read-only service. */
export function createDesktopAutomationSeries(options: {
  userData: string; projectService?: Pick<ProjectService, 'openReadOnly'>;
  frameObservation?: Pick<ReturnType<typeof createDesktopFrameObservationJobs>, 'requestSaved'> & Partial<Pick<ReturnType<typeof createDesktopFrameObservationJobs>, 'readSavedStill' | 'readSavedFrameWindow' | 'readSavedSoundtrack'>>;
  resourceLibrary?: Pick<LocalResourceLibraryService, 'readKnownEntries'>;
  exportUsesJobId?: (jobId: string) => boolean;
  performanceDeliveryEvidence?: import('../services/ExportQueue').ExportQueue['performanceDeliveryEvidence'];
  voiceAuditionRenderer?: SeriesVoiceAuditionRenderer;
  selectFlashback?: (...args: Parameters<ProjectResourceImportService['selectSourceProject']>) => ReturnType<ProjectResourceImportService['selectSourceProject']>;
  readLiveOpeningSnapshot?: (projectRoot: string) => LiveSeriesSnapshot | null;
}): ((command: DesktopSeriesCommand | SeriesVoiceOperation, workbench?: WorkbenchPerformanceScope) => Promise<DesktopAutomationResult>) & {
  searchFrameProof(selection: MuseHistorySelection, project: Project, currentRoot: string): Promise<string | undefined>;
  authorizeHistoricalAction(request: HistoricalActionPin, selectedActionId: string,
    target: { projectId: string; root: string }): Promise<boolean>;
  prepareSearchRanges(project: Project, currentRoot: string): Promise<HistoricalSearchChoice[]>;
  currentPresentations(records: readonly PerformancePresentation[]): Promise<Set<PerformancePresentation>>;
  searchApprovedRange(selection: MuseHistorySelection, current: Project, currentRoot: string, wholeScene?: boolean, usage?: 'example' | 'counterexample', cameraLocalOnly?: boolean): Promise<ApprovedHistoryRange | null>;
} {
  const projectService = options.projectService ?? new ProjectService();
  const assetGraph = createSavedProjectAssetGraph(options.userData);
  const libraryProjects = new ProjectService();
  const library = options.resourceLibrary ?? {
    readKnownEntries: async (filters: Parameters<LocalResourceLibraryService['readKnownEntries']>[0]) => {
      const selection = new LocalResourceLibraryService(libraryProjects, undefined, undefined, undefined, options.userData);
      const directory = await selection.knownDirectory();
      if (!directory) return { entries: [], assertCurrent() {} };
      const resolve = await bindSavedArsenalResultDirectory(options.userData, directory);
      const reader = new LocalResourceLibraryService(libraryProjects, undefined, undefined, undefined, options.userData, resolve);
      return reader.readKnownEntries(filters);
    },
  };
  const filename = path.join(options.userData, 'creative-studio-continuity.json');
  const styleBackupFile = path.join(options.userData, 'creative-studio-continuity-style-backups.json');
  let tail: Promise<unknown> = Promise.resolve();
  const read = async () => await readBoundedJsonFile(filename, MAX_STORE_BYTES, SeriesStoreSchema, 'Series continuity') ??
    { version: 1 as const, series: [] };
  const verify = async (episode: Episode) => {
    try {
      if (!path.isAbsolute(episode.projectRoot)) return { status: 'unavailable' as const };
      const root = await realpath(episode.projectRoot);
      const document = await projectService.openReadOnly(root);
      return document.project.id !== episode.projectId ? { status: 'mismatched' as const } :
        { status: 'verified' as const, root, project: document.project };
    } catch {
      return { status: 'unavailable' as const };
    }
  };

  const versionOfProjectFile = (stat: BigIntStats) => stat.isFile() ? createHash('sha256')
    .update([stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')).digest('hex') : undefined;
  const projectFileVersion = async (root: string) => versionOfProjectFile(await lstat(path.join(root, 'project.json'), { bigint: true }));
  // An exact approved camera snapshot consumes only project.json, never its
  // media. After the metadata-only Windows availability check, pin one local
  // bounded descriptor and hash the very bytes the formal parser will use.
  const readCameraProject = async (root: string) => {
    const file = path.join(root, 'project.json');
    if (await queryWindowsFileAvailability(file) !== 'local') return undefined;
    let fd: number | undefined;
    try {
      if (!samePath(realpathSync(root), root)) return undefined;
      const before = lstatSync(file, { bigint: true });
      const version = versionOfProjectFile(before);
      if (!version || before.size <= 0n || before.size > BigInt(MAX_APPROVED_CAMERA_PROJECT_BYTES)) return undefined;
      fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      if (versionOfProjectFile(fstatSync(fd, { bigint: true })) !== version) return undefined;
      const bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count <= 0) return undefined;
        offset += count;
      }
      if (versionOfProjectFile(fstatSync(fd, { bigint: true })) !== version ||
        versionOfProjectFile(lstatSync(file, { bigint: true })) !== version || !samePath(realpathSync(root), root)) return undefined;
      return { bytes, version, digest: createHash('sha256').update(bytes).digest('hex') };
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  };

  // Linked episodes persist a real path; a live editor can use a Windows short
  // path or a junction spelling. Project IDs alone do not authorize a scope.
  const canonicalEditorRoot = (root: string) =>
    path.isAbsolute(root) ? realpath(root).catch(() => undefined) : undefined;

  const matchedEditor = (scope: WorkbenchPerformanceScope) => {
    const live = options.readLiveOpeningSnapshot?.(scope.projectRoot);
    return live && live.project.id === scope.projectId && live.revision === scope.revision &&
      live.openInstanceId === scope.openInstanceId ? live : undefined;
  };

  return Object.assign(async (raw: DesktopSeriesCommand | SeriesVoiceOperation, workbench?: WorkbenchPerformanceScope): Promise<DesktopAutomationResult> => {
    const parsed = workbench && raw.action === 'voice-audition' ? WorkbenchVoiceAuditionSchema.safeParse(raw) : DesktopSeriesCommandSchema.safeParse(raw);
    if (!parsed.success) return reject('Invalid series continuity command.');
    const command = parsed.data;
    if (command.action === 'query' || command.action === 'search-performances' || command.action === 'observe-performance' ||
      command.action === 'prepare-performance-handoff' || command.action === 'prepare-flashback' ||
      command.action === 'preview-performance-handoff' || command.action === 'locate-evidence' || command.action === 'locate-resource' ||
      command.action === 'performance-context' || command.action === 'review-performance' || command.action === 'preview-performance-removal' ||
      command.action === 'observe-evidence' || command.action === 'observe-history' || command.action === 'asset-references' ||
      command.action === 'identity-list' || command.action === 'preview-identity-split' ||
      command.action === 'inspect-assembly' || command.action === 'list-assemblies' || command.action === 'observe-assembly' || command.action === 'locate-assembly' || command.action === 'prepare-assembly-hand-repair' ||
      (isVoiceOperation(command) && command.action !== 'voice-approve' && command.action !== 'voice-withdraw' && command.action !== 'voice-audition')) {
      const precedingWrites = tail;
      return precedingWrites.then(() => execute(command, workbench)).catch(() =>
        ({ ok: false, code: 'COMMAND_FAILED', message: 'Unable to read series continuity records.' }));
    }
    const run = tail.then(() => execute(command, workbench)).catch((): DesktopAutomationResult =>
      ({ ok: false, code: 'COMMAND_FAILED', message: 'Unable to update series continuity records.' }));
    tail = run;
    return run;
  }, { searchApprovedRange, prepareSearchRanges, currentPresentations, searchFrameProof, authorizeHistoricalAction });

  async function prepareSearchRanges(current: Project, currentRoot: string) {
    await tail;
    const editorRoot = await canonicalEditorRoot(currentRoot);
    if (!editorRoot) return [];
    const { series } = await read();
    const choices: HistoricalSearchChoice[] = [];
    let remaining = 24;
    for (const entry of series) {
      const work = entry.episodes.find(episode => episode.projectId === current.id && samePath(episode.projectRoot, editorRoot));
      if (!work) continue;
      const sources = new Map(entry.episodes.map(episode => [episode.episodeId, episode]));
      const candidates = entry.resources.flatMap(resource => {
        const episode = sources.get(resource.episodeId);
        if (!episode || episode.projectId === current.id) return [];
        return searchableApprovals(resource, work.episodeId).map(approved => ({ episode, resource, approved }));
      }).slice(0, remaining);
      remaining -= candidates.length;
      const reads = new Map<string, ReturnType<typeof pinnedPerformanceEpisode>>();
      const checked = await Promise.all(candidates.map(async candidate => {
        const { episode, resource, approved } = candidate;
        let pending = reads.get(episode.episodeId);
        if (!pending) reads.set(episode.episodeId, pending = pinnedPerformanceEpisode(episode));
        const pinned = await pending;
        if (pinned.status !== 'verified' || resourceEvidence(pinned.project, resource).status !== 'verified' ||
            performanceEvidence(pinned.project, resource, approved.range) !== approved.hash) return [];
        return [{ ...candidate, root: pinned.root, version: pinned.version }];
      }));
      for (const { episode, resource, approved, root, version } of checked.flat()) {
        const { shotId, layerId, eventId, startMs, endMs } = approved.range;
        choices.push({ label: episode.label + ' · ' + (reviewedSuitability(approved.approval) || approved.approval.note || '已认可表演'),
          range: { seriesId: entry.id, resourceRecordId: resource.id, shotId, layerId, eventId, startMs, endMs },
          presentation: { seriesId: entry.id, work, episode, resource, saved: { root, version } } });
      }
      if (!remaining) break;
    }
    return choices;
  }

  async function searchFrameProof(selection: MuseHistorySelection, current: Project, currentRoot: string) {
    const allowed = await searchApprovedRange(selection, current, currentRoot, true);
    if (!allowed || !await verifySavedAssemblyMedia(allowed.project, allowed.root, selection.shotId)) return undefined;
    const again = await searchApprovedRange(selection, current, currentRoot, true);
    return again?.occurrence?.token === allowed.occurrence?.token ? allowed.occurrence?.token : undefined;
  }

  async function searchApprovedRange(request: MuseHistorySelection, current: Project, currentRoot: string, wholeScene = false, usage: 'example' | 'counterexample' = 'example', cameraLocalOnly = false, recipientOnly = false): Promise<ApprovedHistoryRange | null> {
    const editorRoot = await canonicalEditorRoot(currentRoot);
    if (!editorRoot) return null;
    const series = await latestPerformanceSeries(request.seriesId);
    const resource = series?.resources.find(row => row.id === request.resourceRecordId);
    const episode = series?.episodes.find(row => row.episodeId === resource?.episodeId);
    const work = series?.episodes.find(row => row.projectId === current.id && samePath(row.projectRoot, editorRoot));
    if (!series || !resource || !episode || !work || !resource.sourcePin) return null;
    const approved = searchableApprovals(resource, work.episodeId, usage, recipientOnly).filter(({ approval, range }) =>
      (!wholeScene || approval.sceneContextHash) && range.shotId === request.shotId &&
      range.layerId === request.layerId && range.eventId === request.eventId &&
      range.startMs <= request.startMs && range.endMs >= request.endMs);
    // Never open an episode merely because someone supplied its name/path.
    if (!approved.length) return null;
    const cameraPin = cameraLocalOnly ? await readCameraProject(episode.projectRoot) : undefined;
    if (cameraLocalOnly && !cameraPin) return null;
    const checked = cameraPin
      ? await projectService.openReadOnly(episode.projectRoot, cameraPin.bytes).then(document => ({
        status: document.project.id === episode.projectId ? 'verified' as const : 'mismatched' as const,
        root: episode.projectRoot, project: document.project, version: cameraPin.version,
      })).catch(() => ({ status: 'unavailable' as const }))
      : await pinnedPerformanceEpisode(episode);
    if (checked.status !== 'verified' || resourceEvidence(checked.project, resource).status !== 'verified') return null;
    const shot = checked.project.shots.find(row => row.id === request.shotId);
    const sceneHash = shot && approved.some(row => row.approval.sceneContextHash)
      ? approvedSceneEvidence(checked.project, shot, checked.version) : undefined;
    const matches = (row: SearchableApproval) => performanceEvidence(checked.project, resource, row.range) === row.hash;
    const scene = sceneHash ? approved.find(row => row.approval.sceneContextHash === sceneHash && matches(row)) : undefined;
    const confirmed = scene ?? (wholeScene ? undefined : approved.find(matches));
    if (!confirmed) return null;
    const latest = await latestPerformanceSeries(request.seriesId,
      async () => {
        if (!cameraPin) return checked.version === await projectFileVersion(checked.root).catch(() => undefined);
        const final = await readCameraProject(checked.root);
        return final?.version === cameraPin.version && final.digest === cameraPin.digest;
      });
    if (!latest || !historicalScopeUnchanged(latest, work, episode, resource) ||
        !searchableApprovals(latest.resources.find(row => row.id === resource.id)!, work.episodeId, usage, recipientOnly)
          .some(row => fingerprint(row.approval) === fingerprint(confirmed.approval))) return null;
    const { shotId, layerId, eventId, startMs, endMs } = confirmed.range;
    return { root: checked.root, project: checked.project, episodeId: episode.episodeId,
      occurrence: scene && { sourceEpisodeId: episode.episodeId, resourceRecordId: resource.id, shotId, layerId, eventId, startMs, endMs,
        token: savedPerformanceToken(series, work, episode, resource, scene, checked.version) },
      ...(scene && (confirmed.approval.scope.kind === 'series' || confirmed.approval.scope.kind === 'work') && {
        approvedScene: { purpose: confirmed.range.purpose ?? '', reason: confirmed.approval.note ?? '',
          conditions: confirmed.range.conditions, scope: confirmed.approval.scope.kind,
          ...(cameraPin && { sourceProjectSha256: cameraPin.digest }) },
      }),
      presentation: { seriesId: series.id, work, episode, resource, saved: { root: checked.root, version: checked.version } },
      resourceId: resource.resourceId, labels: [confirmed.range.purpose ?? '', confirmed.approval.note ?? '', confirmed.range.conditions].filter(Boolean) };
  }

  function historicalScopeUnchanged(series: Series, work: Episode, source: Episode, resource: Resource) {
    const linked = (episode: Episode) => series.episodes.some(row => row.episodeId === episode.episodeId &&
      row.projectId === episode.projectId && samePath(row.projectRoot, episode.projectRoot));
    const current = series.resources.find(row => row.id === resource.id && row.episodeId === source.episodeId);
    return linked(work) && linked(source) && !!current && current.resourceId === resource.resourceId &&
      current.kind === resource.kind && fingerprint(current.sourcePin ?? null) === fingerprint(resource.sourcePin ?? null);
  }

  function borrowableAction(project: Project, resource: Resource, targetEpisodeId?: string) {
    if (resource.kind !== 'character-action' || !resource.sourcePin || resourceEvidence(project, resource).status !== 'verified' ||
        resource.recommendationExclusions?.some(scope => scopedApproval(scope, targetEpisodeId))) return false;
    return !!resource.approval && !resource.approval.performance && scopedApproval(resource.approval.scope, targetEpisodeId) ||
      searchableApprovals(resource, targetEpisodeId).some(({ range, hash }) =>
        performanceEvidence(project, resource, range) === hash);
  }

  async function authorizeHistoricalAction(request: HistoricalActionPin,
    selectedActionId: string, target: { projectId: string; root: string }) {
    const editorRoot = await canonicalEditorRoot(target.root);
    if (!editorRoot) return false;
    const series = await latestPerformanceSeries(request.seriesId);
    const work = series?.episodes.find(row => row.projectId === target.projectId && samePath(row.projectRoot, editorRoot));
    const resource = series?.resources.find(row => row.id === request.resourceRecordId);
    const episode = series?.episodes.find(row => row.episodeId === resource?.episodeId);
    if (!work || !resource || !episode || resource.kind !== 'character-action' || resource.resourceId !== selectedActionId ||
        episode.projectId !== request.sourceProjectId || !samePath(episode.projectRoot, request.sourceRoot) ||
        (await verify(work)).status !== 'verified') return false;
    const source = await pinnedPerformanceEpisode(episode);
    if (source.status !== 'verified' || source.project.updatedAt !== request.sourceProjectUpdatedAt) return false;
    const latest = await latestPerformanceSeries(request.seriesId,
      async () => source.version === await projectFileVersion(source.root).catch(() => undefined));
    return !!latest && historicalScopeUnchanged(latest, work, episode, resource) &&
      borrowableAction(source.project, latest.resources.find(row => row.id === resource.id)!, work.episodeId);
  }

  async function execute(command: DesktopSeriesCommand | SeriesVoiceOperation, workbench?: WorkbenchPerformanceScope): Promise<DesktopAutomationResult> {
    const store = await read();
    const editor = workbench && matchedEditor(workbench);
    if (workbench && !editor) return { ok: false, code: 'STALE_SESSION', message: '当前工程已切换或修改，请重新打开表演场记。' };
    const editorRoot = workbench ? await canonicalEditorRoot(workbench.projectRoot) : undefined;
    if (workbench && !matchedEditor(workbench)) {
      return { ok: false, code: 'STALE_SESSION', message: '当前工程已切换或修改，请重新打开表演场记。' };
    }
    const belongs = (episode: Episode, scope: WorkbenchPerformanceScope) =>
      episode.projectId === scope.projectId && !!editorRoot && samePath(episode.projectRoot, editorRoot);
    if (command.action === 'performance-context') {
      if (workbench && command.projectId !== workbench.projectId) return reject('The requested project is not active.');
      const links = store.series.flatMap(row => row.episodes
        .filter(episode => episode.projectId === command.projectId && (!workbench || belongs(episode, workbench)))
        .map(episode => ({ seriesId: row.id, episodeId: episode.episodeId, label: episode.label,
          ...(workbench && { handoffRecipients: handoffRecipients(row.episodes, episode.episodeId),
            habitRecipients: handoffRecipients(row.episodes).map(recipient => ({ ...recipient,
              projectId: row.episodes.find(member => member.episodeId === recipient.episodeId)!.projectId })) }) }))).slice(0, 24);
      return ok({ links, ...(workbench && !links.length && { seriesChoices: store.series.slice(0, 24).map(row => ({ seriesId: row.id })) }) });
    }
    let series = store.series.find(item => item.id === command.seriesId);
    if (workbench && command.action === 'link-episode') {
      // The trusted director can register only this exact, freshly saved
      // open project. Existing episode links remain managed by the formal
      // continuity command; this entry cannot relocate or overwrite one.
      if (editor?.dirty || workbench.episodeId !== undefined || !editorRoot ||
          command.episode.projectId !== workbench.projectId || command.episode.projectRoot !== workbench.projectRoot ||
          store.series.some(row => row.episodes.some(episode => belongs(episode, workbench)))) {
        return reject('仅可关联当前已保存且尚未关联的作品。');
      }
    } else if (workbench) {
      const activeEpisode = series?.episodes.find(episode => episode.episodeId === workbench.episodeId && belongs(episode, workbench));
      if (!activeEpisode) {
        if (command.action === 'observe-performance')
          return { ok: false, code: 'REVISION_CONFLICT', message: '当前工程未绑定到所选分集，旧定位已失效。' };
        return reject('当前工程未绑定到所选分集。');
      }
      const styleDecision = command.action === 'decide-style-suggestion' || command.action === 'withdraw-style-decision' || command.action === 'backup-style-decisions' ||
        command.action === 'list-style-decision-backups' || command.action === 'preview-style-decision-backup' || command.action === 'restore-style-decision-backup';
      const methodEvidence = command.action === 'inspect-method-evidence' || command.action === 'preview-method-evidence' || command.action === 'confirm-method-evidence';
      const closeout = command.action === 'suggest-closeout' || command.action === 'decide-closeout';
      const forTarget = command.action === 'set-repetition' || closeout || styleDecision || methodEvidence || command.action === 'query' || command.action === 'exclude-resource' || command.action === 'reject-style-suggestion';
      const currentScope = ((command.action === 'set-repetition' || closeout || command.action === 'query' || command.action === 'reject-style-suggestion' || styleDecision || methodEvidence) &&
        command.episodeId === activeEpisode.episodeId) ||
        (command.action === 'exclude-resource' && command.scope.kind === 'work' && command.scope.episodeId === activeEpisode.episodeId);
      if (closeout && editor?.dirty) return reject('先保存本集，再核对收工建议。');
      if ((styleDecision || methodEvidence && command.action !== 'inspect-method-evidence') && editor?.dirty) return reject('请先保存当前工程，再决定风格建议。');
      if (forTarget && !currentScope) return reject('只能读取或更改本集推荐范围。');
      if (isVoiceOperation(command)) {
        if (command.episodeId !== activeEpisode.episodeId) return reject('只能从当前工程使用本集声音场记。');
        if (editor?.dirty && (command.action === 'voice-review' || command.action === 'voice-approve' ||
          command.action === 'voice-resolve' || command.action === 'voice-audition' && command.trial)) return reject('请先保存当前工程，再认可或试替本集声音。');
      } else if (isIdentityOperation(command)) {
        if (command.episodeId !== activeEpisode.episodeId) return reject('只能从当前工程检查或更正本集角色绑定。');
        if (editor?.dirty && command.action !== 'identity-list') return reject('请先保存当前工程，再更正系列角色绑定。');
      } else if (command.action === 'inspect-assembly' || command.action === 'list-assemblies' ||
        command.action === 'save-assembly' || command.action === 'withdraw-assembly' || command.action === 'observe-assembly' || command.action === 'locate-assembly' || command.action === 'prepare-assembly-hand-repair') {
        if (command.episodeId !== activeEpisode.episodeId || (editor?.dirty &&
          (command.action === 'inspect-assembly' || command.action === 'save-assembly' || command.action === 'prepare-assembly-hand-repair')))
          return reject('请在当前已保存的分集中核对组合。');
      } else if (command.action === 'search-performances' || command.action === 'observe-performance' || command.action === 'prepare-flashback') {
        if (command.episodeId !== activeEpisode.episodeId) return reject('只能查找当前分集获准访问的表演。');
      } else if (command.action === 'prepare-performance-handoff' || command.action === 'preview-performance-handoff') {
        if (command.episodeId !== activeEpisode.episodeId || editor?.dirty) return reject('请在当前已保存的分集中准备或预览交接。');
      } else if (!forTarget) {
        const recordId = 'resourceRecordId' in command ? command.resourceRecordId : null;
        const resourceEpisode = command.action === 'save-resource' ? command.resource.episodeId :
          series?.resources.find(record => record.id === recordId)?.episodeId;
        if (resourceEpisode !== activeEpisode.episodeId ||
          (command.action === 'record-resource-use' && command.use.episodeId !== activeEpisode.episodeId) ||
          (command.action === 'approve-resource' && (!command.approval.performance ||
            (command.approval.scope.kind === 'work' && command.approval.scope.episodeId !== activeEpisode.episodeId)))) {
          return reject('只能从当前工程记录或认可该集表演。');
        }
        if (editor?.dirty) return reject('请先保存当前项目，再记录表演。');
      }
    }
    if (command.action === 'link-episode') {
      const verified = await verify(command.episode);
      if (verified.status !== 'verified' || (workbench && (!editorRoot || !samePath(verified.root, editorRoot) ||
          !matchedEditor(workbench) || matchedEditor(workbench)?.dirty))) return reject('Select an existing local project with the declared project ID.');
      if (!series) {
        series = { id: command.seriesId, episodes: [], bindings: [], facts: [], resources: [], voices: [] };
        store.series.push(series);
      }
      const prior = series.episodes.find(item => item.episodeId === command.episode.episodeId);
      if (prior && (workbench || prior.projectId !== command.episode.projectId)) return reject('An episode keeps its original native project identity.');
      if (series.episodes.some(item => item.episodeId !== command.episode.episodeId &&
        (item.projectId === command.episode.projectId || samePath(item.projectRoot, verified.root)))) {
        return reject('这个工程或目录已关联系列中的其他作品。');
      }
      if (series.episodes.some(item => item.episodeId !== command.episode.episodeId &&
          item.productionOrder === command.episode.productionOrder)) {
        return reject('制作顺序 ' + command.episode.productionOrder + ' 已占用，请换一个顺序。');
      }
      series.episodes = series.episodes.filter(item => item !== prior);
      series.episodes.push({ ...command.episode, projectRoot: verified.root });
      await save(store, workbench, workbench ? () => {
        const current = matchedEditor(workbench);
        if (!current || current.dirty) throw Error('当前作品已切换或修改，请重新关联。');
      } : undefined);
      return ok({ episodeId: command.episode.episodeId, projectId: command.episode.projectId });
    }
    if (!series) return reject('Link at least one episode before using its continuity.');
    if (command.action === 'set-repetition') {
      const { episodeId, reference, preference } = command;
      const resource = series.resources.find(row => row.id === reference.resourceRecordId);
      const source = series.episodes.find(row => row.episodeId === resource?.episodeId);
      const approval = resource && approvalsOf(resource).find(row =>
        row.performance?.usage === 'example' && row.performance.styleChoice?.motive !== 'constraint' &&
        matchesRecommendationScope(row.scope, command) && fingerprint([resource.sourcePin, row]) === reference.version);
      if (!series.episodes.some(row => row.episodeId === episodeId) || !resource || !source ||
          !approval?.performance || !approval.performanceHash ||
          resource.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, command)))
        return reject('本集已不可用此演法，请刷新场记。');
      const verified = await pinnedPerformanceEpisode(source);
      if (verified.status !== 'verified' || resourceEvidence(verified.project, resource).status !== 'verified' ||
          performanceEvidence(verified.project, resource, approval.performance) !== approval.performanceHash)
        return reject('来源已变化，请重新核对演法。');
      const choices = (series.repetitionChoices ?? []).filter(row => row.episodeId !== episodeId ||
        row.resourceRecordId !== resource.id || row.version !== reference.version);
      if (preference !== 'auto') choices.push({ episodeId, ...reference, preference });
      series.repetitionChoices = choices;
      await save(store, workbench);
      return ok({ reference, preference });
    }
    if (isVoiceOperation(command)) {
      return handleSeriesVoice(command, { series, audioRenderer: options.voiceAuditionRenderer,
        validateEditor: workbench ? () => {
          const current = matchedEditor(workbench);
          return !!current && (command.action !== 'voice-audition' || !command.trial || !current.dirty);
        } : undefined,
        save: () => save(store, workbench), open: async episode => {
        const saved = await verify(episode);
        return saved.status === 'verified' ? saved : undefined;
      } });
    }
    if (isIdentityOperation(command)) return manageIdentity(store, series, command, workbench);
    if (command.action === 'asset-references') {
      const episode = series.episodes.find(item => item.episodeId === command.episodeId);
      if (!episode) return reject('Link the exact saved episode before reading its asset references.');
      const verified = await verify(episode);
      if (verified.status !== 'verified') return { ok: false, code: 'NOT_FOUND',
        message: 'The saved source project is unavailable or has a different identity.' };
      const { edges, indexMode } = await assetGraph.read(verified.root, verified.project);
      const present = new Set(verified.project.assets.map(asset => asset.id));
      const { offset = 0, limit = 5 } = command;
      return ok({ scope: 'saved-project', episodeId: episode.episodeId, projectId: episode.projectId, indexMode,
        items: command.assetIds.map(assetId => {
          if (!present.has(assetId)) return { ok: false, code: 'NOT_FOUND', assetId };
          const uses = edges.get(assetId) ?? [];
          return { ok: true, assetId, referenceCount: uses.length, offset,
            nextOffset: offset + limit < uses.length ? offset + limit : null,
            references: uses.slice(offset, offset + limit),
          };
        }),
      });
    }
    if (command.action === 'inspect-assembly' || command.action === 'list-assemblies' ||
      command.action === 'save-assembly' || command.action === 'withdraw-assembly' || command.action === 'observe-assembly' || command.action === 'locate-assembly' || command.action === 'prepare-assembly-hand-repair') {
      const active = series.episodes.find(row => row.episodeId === command.episodeId);
      if (!active) return reject('当前分集未关联系列。');
      const rows = series.assemblies ?? [];
      const prior = 'recordId' in command ? rows.find(row => row.id === command.recordId) : undefined;
      if (command.action === 'list-assemblies') {
        const used = new Set(rows.map(row => row.episodeId));
        return ok({ assemblies: rows.slice().reverse(), episodeLabels: series.episodes
          .filter(row => used.has(row.episodeId)).map(row => ({ episodeId: row.episodeId, label: row.label })) });
      }
      if (command.action === 'withdraw-assembly') {
        if (!prior || prior.episodeId !== active.episodeId) return reject('只有原分集可撤回这个组合。');
        if (prior.status !== 'withdrawn') {
          prior.status = 'withdrawn';
          await save(store, workbench);
        }
        return ok({ status: prior.status, historicalEvidenceRetained: true });
      }
      const readLibraryLookup = async () => {
        const read = await library.readKnownEntries({ includeRetired: true }).catch(() => ({ entries: [], assertCurrent() {} }));
        return {
          assertCurrent: read.assertCurrent,
          lookup: (id: string, versionId: string) => {
            const entry = read.entries.find(row => row.id === id && row.versions.some(version => version.id === versionId));
            return !entry ? 'unknown' as const : entry.retired ? 'retired' as const : 'available' as const;
          },
        };
      };
      const readPinned = async (episode: Episode) => {
        const root = await realpath(episode.projectRoot).catch(() => undefined);
        const before = root && await projectFileVersion(root).catch(() => undefined);
        const checked = await verify(episode);
        return before && checked.status === 'verified' && checked.root === root && before === await projectFileVersion(root).catch(() => undefined)
          ? { ...checked, version: before } : undefined;
      };
      if (command.action === 'prepare-assembly-hand-repair') {
        if (!prior || prior.episodeId !== active.episodeId || prior.status === 'withdrawn')
          return reject('请选择本集仍有效的替代场记。');
        if (!prior.originalHand) return reject('原场记未冻结借手换件版本，请重新明确记录本处替代手势。');
        const current = await readPinned(active);
        if (!current) return reject('来源工程不可用，原场记保留；请重新打开合法来源。');
        const liveRoot = workbench?.projectRoot ?? active.projectRoot;
        const live = options.readLiveOpeningSnapshot?.(liveRoot);
        if (!live || live.project.id !== current.project.id || live.revision !== command.expectedRevision || live.dirty ||
            await canonicalEditorRoot(liveRoot) !== current.root ||
            JSON.stringify({ ...live.project, updatedAt: current.project.updatedAt }) !== JSON.stringify(current.project))
          return reject('请打开并保存该场记的确切原工程，再核对修改。');
        const shot = current.project.shots.find(row => row.id === prior.selection.shotId);
        const key = shot?.timelineEvents.find(row => row.id === command.attachmentEventId && row.type === 'character-part-attachment');
        if (key?.type !== 'character-part-attachment' || key.attachment.kind !== 'source' || key.attachment.visual.source.kind !== 'image')
          return reject('原借手换件键已不存在；可在准确位置另选合法材料。');
        const original = current.project.assets.find(row => row.id === (key.attachment.kind === 'source' && key.attachment.visual.source.kind === 'image' && key.attachment.visual.source.assetId));
        const replacement = current.project.assets.find(row => row.id === command.replacementAssetId);
        if (!original?.sha256 || !replacement?.sha256 || !await matchesManagedBytes(current.root, original) ||
            !await matchesManagedBytes(current.root, replacement))
          return reject('原件或正式手势的实际文件已缺失／变更；原场记保留，不擅自替用。');
        if (prior.originalHand.attachmentEventId !== key.id || prior.originalHand.assetId !== original.id ||
            prior.originalHand.sha256 !== original.sha256 || prior.originalHand.keyDigest !== assemblyHash(key))
          return reject('原借手换件已被手工修改；保留现有手修，不自动回填。');
        const sourceRights = readImageSourceEvidence(current.project, replacement.id, 'project-use');
        const guard = { selection: prior.selection, attachmentEventId: key.id, originalAssetId: original.id,
          replacementAssetId: replacement.id, originalSha256: original.sha256, replacementSha256: replacement.sha256 };
        let plan: ReturnType<typeof planAssemblyHandRepair>;
        try { plan = planAssemblyHandRepair(current.project, guard); }
        catch (error) { return reject(error instanceof Error ? error.message : '不能安全回填正式手势。'); }
        const { project: candidate, source, target, ...review } = plan;
        void candidate;
        const operation = { name: 'character.part.instance.edit' as const, shotId: target.shotId, layerId: target.layerId,
          partId: target.partId, edit: { kind: 'attachment-key' as const, mode: 'source' as const, timeMs: target.timeMs,
            sizeMode: 'original' as const, source, assemblyRepair: guard } };
        const digest = assemblyHash([prior.id, current.version, command.expectedRevision, operation, review]);
        if (command.expectedDigest && command.expectedDigest !== digest) return reject('原场记、素材或工程版本已变化，请重新核对。');
        // The library is checked after the asynchronous managed-byte reads
        // and synchronous plan, not against the catalog from the start of
        // this command (which might have been retired or relocated meanwhile).
        const libraryRead = sourceRights.library && await readLibraryLookup();
        if (sourceRights.library && libraryRead?.lookup(sourceRights.library.entryId, sourceRights.library.versionId) !== 'available')
          return reject('正式手势关联的资源库版本已退役或无法核对，未采用。');
        const latest = options.readLiveOpeningSnapshot?.(liveRoot);
        if (!latest || latest.dirty || latest.project.id !== live.project.id || latest.revision !== live.revision || latest.openInstanceId !== live.openInstanceId ||
            current.version !== await projectFileVersion(current.root).catch(() => undefined) ||
            workbench && !matchedEditor(workbench))
          return reject('核对期间工程已变化，请重试。');
        try { libraryRead?.assertCurrent(); }
        catch { return reject('正式手势关联的资源库已变化，未采用。'); }
        return ok({ recordId: prior.id, digest, revision: live.revision, shotId: target.shotId,
          operation: { ...operation, edit: { ...operation.edit, assemblyRepair: { ...guard, proof: {
            seriesId: command.seriesId, episodeId: command.episodeId, recordId: prior.id, digest,
            expectedRevision: command.expectedRevision, attachmentEventId: key.id, replacementAssetId: replacement.id,
          } } } }, review });
      }
      if (command.action === 'locate-assembly') {
        const source = prior && series.episodes.find(row => row.episodeId === prior.episodeId);
        const captured = command.alternativeIndex === undefined ? prior : prior?.alternatives[command.alternativeIndex];
        if (!prior || !source || !captured) return reject('找不到所选组合或备选演法。');
        const timeMs = command.timeMs ?? captured.selection.contactMs;
        if (timeMs < captured.selection.startMs || timeMs >= captured.selection.endMs) return reject('请选择场记时段内的回拍位置。');
        const reference = { recordId: prior.id, recordStatus: prior.status, episodeId: source.episodeId, episodeLabel: source.label,
          projectId: source.projectId, standIn: captured.selection.standIn ?? null, reason: captured.reason, wroteProject: false };
        const current = await readPinned(source);
        if (!current) return ok({ ...reference, locationStatus: 'source-unavailable' });
        const location = locateSavedAssembly(current.project, captured.selection, timeMs);
        if (!location) return ok({ ...reference, locationStatus: 'location-unavailable' });
        const shot = current.project.shots.find(row => row.id === location.shotId)!;
        const evidenceStatus = savedAssemblyEvidence(current.project, shot) !== captured.projection.evidenceHash ? 'changed'
          : await verifySavedAssemblyMedia(current.project, current.root, shot.id) ? 'matching' : 'media-unavailable';
        if (current.version !== await projectFileVersion(current.root).catch(() => undefined) || (workbench && !matchedEditor(workbench)))
          return reject('核对期间工程已变更，请重试。');
        return ok({ ...reference, locationStatus: 'located', location, evidenceStatus, requiresMatchingOpenProject: true });
      }
      const { lookup } = await readLibraryLookup();
      if (command.action === 'observe-assembly') {
        const source = prior && series.episodes.find(row => row.episodeId === prior.episodeId);
        const captured = command.alternativeIndex === undefined ? prior : prior?.alternatives[command.alternativeIndex];
        if (!source || !captured || command.timeMs < captured.selection.startMs || command.timeMs >= captured.selection.endMs)
          return reject('请选择保存的实演片段内的时刻。');
        const observed = await observeSaved(source, { jobId: command.jobId, timeMs: command.timeMs, shotId: captured.selection.shotId }, async (project, root) => {
          const current = await inspectSavedAssembly(project, root, captured.selection, lookup);
          return current?.evidenceHash === captured.projection.evidenceHash &&
            await verifySavedAssemblyMedia(project, root, captured.selection.shotId);
        });
        if (!workbench || !observed.ok) return observed;
        const png = await options.frameObservation?.readSavedStill?.(command.jobId);
        if (!matchedEditor(workbench)) return reject('工程已切换，重新打开场记。');
        return png ? ok({ png }) : reject('保存的画面暂不可用，仍可阅读原有场记和否决理由。');
      }
      const checked = await readPinned(active);
      if (!checked) return reject('读取当前已保存的工程失败。');
      const projection = await inspectSavedAssembly(checked.project, checked.root, command.selection, lookup);
      if (!projection) return reject('选择镜头中已保存的演员、布景、独立道具、同一演员的动作和对白录音；试演区间最长 5 秒。');
      const reviewHash = assemblyHash([command.selection, projection, checked.version]);
      if (command.action === 'inspect-assembly') {
        const source = prior && series.episodes.find(row => row.episodeId === prior.episodeId);
        const old = source && await readPinned(source);
        const latest = old && prior && await inspectSavedAssembly(old.project, old.root, prior.selection, lookup);
        const recommendation = prior && compareAssembly(latest ?? prior.projection, projection, prior.status === 'approved' && !!latest);
        if (recommendation && prior && latest) for (const part of recommendation) {
          const then = prior.projection.parts.find(row => row.kind === part.kind);
          const now = latest.parts.find(row => row.kind === part.kind);
          if (part.status === 'retain' && then?.version !== now?.version) {
            part.status = 'retest'; part.reason = '旧认可绑定的确切组件版本已经变化。';
          }
          if (part.status === 'retain' && part.kind === 'action' &&
            (prior.projection.fitHash !== latest.fitHash || !prior.projection.stageBounds)) {
            part.status = 'retest'; part.reason = '原认可绑定的旧场几何或触点已经变化，需重试动作。';
          }
          if (part.status === 'retain' && now?.medium.some(row => !row.bytes)) {
            part.status = 'retest'; part.reason = '旧实演对应的原件已不可核对。';
          }
        }
        if (checked.version !== await projectFileVersion(checked.root).catch(() => undefined) ||
          (old && old.version !== await projectFileVersion(old.root).catch(() => undefined)) ||
          (workbench && !matchedEditor(workbench))) return reject('核对期间工程已变更，请重试。');
        const selectedTrial = !prior || (recommendation?.find(row => row.kind === 'action')?.status === 'retest' &&
          recommendation.every(row => !['actor', 'prop'].includes(row.kind) || row.status === 'retain' ||
            (row.status === 'retest' && projection.parts.find(part => part.kind === row.kind)?.medium.every(media =>
              media.bytes && media.use === 'allowed' && !media.conditions))));
        const trial = selectedTrial ? retryAssemblyContact(checked.project, command.selection) : undefined;
        const conditionsHash = prior?.status === 'approved' && latest ? assemblyHash({
          recordId: prior.id, recordedConditions: prior.conditions, original: prior.projection,
          latest, target: reviewHash, episodeId: active.episodeId,
        }) : undefined;
        if (conditionsHash && command.confirmedConditionsHash !== conditionsHash) {
          for (const part of recommendation ?? []) if (part.status === 'retain') {
            part.status = 'confirm-conditions';
            part.reason = '已有对应项；先明确确认旧场记中的人工条件适用于本工程，不能自动沿用。';
          }
        }
        return ok({ projection, reviewHash, recommendation, historical: prior, conditionsHash, trial, wroteProject: false });
      }
      if (prior || rows.length >= 128 || command.reviewHash !== reviewHash)
        return reject('组合标识已存在、场记已满或工程已变化；请重新核对保存版本。');
      const alternatives = [];
      for (const item of command.alternatives) {
        const other = await inspectSavedAssembly(checked.project, checked.root, item.selection, lookup);
        if (!other) return reject('落选实演必须同样关联到已保存的确切表演。');
        alternatives.push({ ...item, projection: other, trial: item.selection.calibration &&
          retryAssemblyContact(checked.project, item.selection) });
      }
      if (checked.version !== await projectFileVersion(checked.root).catch(() => undefined)) return reject('保存期间工程已变化。');
      const pick = command.selection;
      const nativeShot = checked.project.shots.find(row => row.id === pick.shotId);
      const originalKey = nativeShot && pick.calibration?.kind === 'grip' && (pick.standIn === 'borrow-hand' || pick.standIn === 'repair-part')
        ? resolveCharacterPartAttachmentAtTime(nativeShot.timelineEvents, pick.actorLayerId, pick.calibration.partId, pick.contactMs) : undefined;
      const oldAssetId = originalKey?.attachment.kind === 'source' && originalKey.attachment.visual.source.kind === 'image'
        ? originalKey.attachment.visual.source.assetId : undefined;
      const oldAsset = checked.project.assets.find(row => row.id === oldAssetId);
      const originalHand = originalKey && oldAsset?.sha256 && await matchesManagedBytes(checked.root, oldAsset)
        ? { attachmentEventId: originalKey.id, assetId: oldAsset.id, sha256: oldAsset.sha256, keyDigest: assemblyHash(originalKey) } : undefined;
      if (checked.version !== await projectFileVersion(checked.root).catch(() => undefined)) return reject('保存期间工程已变化。');
      const record = { id: command.recordId, episodeId: active.episodeId, selection: command.selection, projection, originalHand,
        status: command.approve ? 'approved' as const : 'recorded' as const,
        director: command.director, reason: command.reason, conditions: command.conditions, alternatives,
        trial: command.selection.calibration && retryAssemblyContact(checked.project, command.selection) };
      series.assemblies = [...rows, record];
      await save(store, workbench);
      return ok({ record, wroteProject: false });
    }
    if (command.action === 'observe-history') {
      const episode = series.episodes.find(item => item.episodeId === command.episodeId);
      if (!episode) return reject('The historical episode is not linked.');
      return observeSaved(episode, command);
    }
    if (command.action === 'bind') {
      const episode = series.episodes.find(item => item.episodeId === command.binding.episodeId);
      if (!episode) return reject('Episode is not linked.');
      const verified = await verify(episode);
      if (verified.status !== 'verified' || !bindingExists(verified.project, command.binding)) {
        return reject('The saved episode does not contain that exact object and kind.');
      }
      const binding = command.binding;
      const identity = series.bindings.find(item => item.identityId === binding.identityId);
      if (identity && identity.kind !== binding.kind || binding.kind !== 'character' && series.facts.some(fact =>
        fact.context.identityId === binding.identityId && fact.historicalIdentityLabel)) {
        return reject('An existing series identity keeps its object kind.');
      }
      const sameIdentity = series.bindings.filter(item => item.identityId === binding.identityId && item.episodeId === binding.episodeId);
      const prior = sameIdentity.find(item => item.objectId === binding.objectId);
      if (sameIdentity.length && !prior) return reject('An episode identity already has a different binding.');
      if (series.bindings.some(item => item.episodeId === binding.episodeId && item.kind === binding.kind &&
        item.identityId !== binding.identityId && (item.objectId === binding.objectId ||
          overlappingCharacterBinding(verified.project, item, binding)))) {
        return reject('That object is already bound to another series identity in this episode.');
      }
      if (!prior) {
        series.bindings.push(binding);
        await save(store, workbench);
      }
      return ok({ binding: prior ?? binding });
    }
    if (command.action === 'withdraw') {
      const previousCount = series.facts.length;
      series.facts = series.facts.filter(item => item.id !== command.factId);
      if (previousCount !== series.facts.length) await save(store, workbench);
      return ok({ factId: command.factId, withdrawn: previousCount !== series.facts.length });
    }
    if (command.action === 'query') {
      const result = await query(series, workbench && command.habitKey ? {
        ...command, openingSession: { sessionId: randomUUID(), projectId: workbench.projectId,
          expectedRevision: workbench.revision, instanceId: workbench.openInstanceId },
      } : command, undefined, workbench);
      return workbench && !matchedEditor(workbench) ? reject('工程已切换，重新打开场记。') : result;
    }
    if (command.action === 'inspect-method-evidence' || command.action === 'preview-method-evidence' || command.action === 'confirm-method-evidence')
      return methodEvidence(store, series, command, workbench);
    if (command.action === 'backup-style-decisions' || command.action === 'list-style-decision-backups' || command.action === 'preview-style-decision-backup' ||
        command.action === 'restore-style-decision-backup') {
      const episode = series.episodes.find(row => row.episodeId === command.episodeId);
      const proof = episode && await pinnedPerformanceEpisode(episode);
      if (!episode || proof?.status !== 'verified' || !samePath(proof.root, episode.projectRoot))
        return reject('原决定所属作品身份无法核对。');
      const verifyOwner = async () => {
        const latest = await pinnedPerformanceEpisode(episode);
        if (latest.status !== 'verified' || latest.root !== proof.root || !samePath(latest.root, episode.projectRoot) || latest.version !== proof.version ||
            workbench && !matchedEditor(workbench)) throw Error('决定所属作品或编辑范围已变化。');
      };
      const backups = await readBoundedJsonFile(styleBackupFile, MAX_STORE_BYTES, StyleBackupStoreSchema, 'Local style backups') ??
        { version: 1 as const, backups: [] };
      if (command.action === 'backup-style-decisions') {
        const decisions = command.decisionKeys.map(key => series.styleDecisions?.find(row => row.key === key && row.episodeId === episode.episodeId));
        if (decisions.some(row => !row) || backups.backups.length >= 16) return reject('所选决定不存在或本地备份容量已满。');
        const backup = { id: randomUUID(), seriesId: series.id, episode, decisions: decisions.filter(row => row !== undefined),
          ...(command.titles && { titles: command.titles }) };
        await writeDurableJsonFile({ ...backups, backups: [...backups.backups, backup] }, {
          targetPath: styleBackupFile, temporaryPath: path.join(options.userData, `.continuity-backup-${randomUUID()}.tmp`),
          maxBytes: MAX_STORE_BYTES, label: 'Local style backups', afterSync: verifyOwner,
        });
        return ok({ status: 'backed-up', backupId: backup.id, decisionKeys: command.decisionKeys, affectsSavedProjects: false });
      }
      const ownedBackups = backups.backups.filter(row => row.seriesId === series.id &&
        row.episode.episodeId === episode.episodeId && row.episode.projectId === episode.projectId &&
        samePath(row.episode.projectRoot, proof.root));
      if (command.action === 'list-style-decision-backups') {
        await verifyOwner();
        return ok({ backups: ownedBackups.map((row, i) => ({ backupId: row.id, ordinal: i + 1, count: row.decisions.length })), affectsSavedProjects: false });
      }
      const backup = ownedBackups.find(row => row.id === command.backupId);
      if (!backup) return reject('备份不属于当前作品或已不可用。');
      const status = (row: SeriesStyleDecision) =>
        row.episodeId !== episode.episodeId || row.state === 'discarded' || series.styleRejections?.some(rejection => rejection.key === row.key)
          ? 'denied' : series.styleDecisions?.some(current => current.key === row.key && current.episodeId === episode.episodeId)
            ? 'already-recorded' : 'held-only';
      // Preview is metadata only; no source examples, private methods, or approval grants cross this boundary.
      const rows = backup.decisions.map((row, index) => ({ key: row.key, style: row.style, originalState: row.state, restoreStatus: status(row),
        ...(backup.titles && { title: backup.titles[index] }),
        token: fingerprint([backup.id, episode.projectId, row, status(row), backup.titles?.[index] ?? null]) }));
      await verifyOwner();
      if (command.action === 'preview-style-decision-backup') return ok({ status: 'preview', backupId: backup.id, rows, affectsSavedProjects: false });
      const selected = backup.decisions.find(row => row.key === command.decisionKey);
      const receipt = rows.find(row => row.key === command.decisionKey);
      if (!selected || receipt?.token !== command.expectedToken || status(selected) !== 'held-only' ||
          (series.styleDecisions?.length ?? 0) >= 128) return reject('所选历史决定不可恢复，请重新核对。');
      const { habit, ...historical } = selected;
      const restored = SeriesStyleDecisionSchema.parse({ ...historical, state: 'held',
        ...((habit || selected.hadHabit) && { hadHabit: true }) });
      series.styleDecisions = [...(series.styleDecisions ?? []), restored];
      // No scoped approval is inserted or updated: even a previously active habit
      // returns only as an inert history decision, never as a recommendation.
      await save(store, workbench, verifyOwner);
      return ok({ status: 'restored-held', decisionKey: restored.key, affectsSavedProjects: false });
    }
    if (command.action === 'withdraw-style-decision') {
      const decision = series.styleDecisions?.find(row => row.key === command.decisionKey &&
        row.episodeId === command.episodeId && row.reviewToken === command.expectedReviewToken && fingerprint(row) === command.expectedDispositionHash);
      if (!decision) return reject('此建议决定已变化，请刷新。');
      if (!removeDecisionHabit(series, decision)) return reject('此认可后来已手工修改，请先核对原习惯。');
      decision.state = 'discarded';
      if (decision.habit) decision.hadHabit = true;
      delete decision.habit;
      const rejections = series.styleRejections ??= [];
      const rejected = rejections.find(row => row.key === decision.key);
      if (rejected) rejected.witnesses = [...new Set([...rejected.witnesses, ...decision.witnesses])];
      else rejections.push({ key: decision.key, witnesses: decision.witnesses });
      await save(store, workbench, () => {
        if (workbench && !matchedEditor(workbench)) throw Error('工程已切换，重新打开场记。');
      });
      return ok({ status: 'discarded', decision: { key: decision.key, reviewToken: decision.reviewToken, episodeId: decision.episodeId,
        style: decision.style, state: decision.state, director: decision.director, method: decision.method, hadHabit: !!decision.hadHabit }, affectsSavedProjects: false });
    }
    if (command.action === 'reject-style-suggestion' || command.action === 'decide-style-suggestion') {
      const candidates = new Map<string, StyleReviewCandidate>();
      const checked = await query(series, { name: command.name, action: 'query', seriesId: series.id,
        episodeId: command.episodeId, recommendResources: true, recommendationStyle: command.recommendationStyle, limit: 24 }, candidates);
      const candidate = candidates.get(command.reviewToken);
      if (!checked.ok || !candidate) return reject('建议或证据已变化，请刷新后再决定。');
      const markRejected = () => {
        const rejections = series.styleRejections ??= [];
        const prior = rejections.find(({ key }) => key === candidate.key);
        if (prior) prior.witnesses = [...new Set([...prior.witnesses, ...candidate.witnesses])];
        else rejections.push({ key: candidate.key, witnesses: candidate.witnesses });
      };
      if (command.action === 'reject-style-suggestion') {
        markRejected();
        await save(store, workbench);
        return ok({ status: 'rejected', episodeId: command.episodeId, affectsSavedProjects: false });
      }
      const target = series.episodes.find(row => row.episodeId === command.episodeId);
      const targetSaved = target && await pinnedPerformanceEpisode(target);
      if (!target || targetSaved?.status !== 'verified') return reject('当前分集已失效，请重新核对。');
      const prior = series.styleDecisions?.find(row => row.key === candidate.key && row.episodeId === command.episodeId);
      if ((prior && fingerprint(prior)) !== command.expectedDispositionHash) return reject('建议的决定后来有变化，请刷新。');
      if (candidate.witnesses.length > 4096 || (!prior && (series.styleDecisions?.length ?? 0) >= 128))
        return reject('风格决定已达到留存上限。');
      let selected: { resource: Resource; approval: Approval } | undefined;
      const scope = command.habitScope;
      if (scope && command.representativeResourceId) {
        const representative = candidate.representatives.get(command.representativeResourceId);
        const resource = series.resources.find(row => row.id === command.representativeResourceId);
        if (!representative || !resource || !representative.approval.performance ||
            !candidate.suggestion.examples.some(row => row.resourceRecordId === resource.id))
          return reject('须选择本建议已核对的代表正例，不能使用反例或受限选择。');
        const destination = scope.target;
        if (command.decision === 'local-approve' && ((destination.kind !== 'work' && destination.kind !== 'shot') ||
              destination.episodeId !== target.episodeId || destination.kind === 'shot' &&
              !targetSaved.project.shots.some(row => row.id === destination.shotId)) ||
            command.decision === 'activate' && destination.kind !== 'series' && destination.kind !== 'character')
          return reject('明确限定当前集/镜头或长期系列/角色范围。');
        const sourceEp = series.episodes.find(row => row.episodeId === resource.episodeId);
        const source = sourceEp && await pinnedPerformanceEpisode(sourceEp);
        if (source?.status !== 'verified' || source.root !== representative.root || source.version !== representative.version ||
            destination.kind === 'character' && !exactHabitActor(source.project, series.bindings, resource.episodeId,
              destination.identityId, representative.approval.performance)) return reject('代表片段或角色身份已改变。');
        const original = representative.approval;
        const { styleChoice: _choice, comparisonId: _comparison, ...performance } = original.performance!;
        void _choice; void _comparison;
        const approval: Approval = { director: command.director, scope, note: command.method,
          performance: { ...performance, reasonAuthor: command.director },
          performanceHash: original.performanceHash };
        // A suggestion must not silently replace an independently authored existing habit.
        const conflicting = resource.scopedApprovals?.find(row => sameScope(row.scope, scope) && row.performance?.usage === 'example');
        if (conflicting && (!prior?.habit || prior.habit.resourceRecordId !== resource.id ||
            prior.habit.approvalHash !== fingerprint(conflicting))) return reject('该范围已有独立认可，请先核对原习惯。');
        selected = { resource, approval };
      }
      const assertCurrentDecisionEvidence = async () => {
        const sourceStillCurrent = await Promise.all([...candidate.sources, { episodeId: target.episodeId, root: targetSaved.root, version: targetSaved.version }]
          .map(async proof => {
            const linked = series.episodes.find(row => row.episodeId === proof.episodeId);
            if (!linked || await realpath(linked.projectRoot).catch(() => undefined) !== proof.root) return false;
            return await projectFileVersion(proof.root).catch(() => undefined) === proof.version;
          }));
        const finalEditor = workbench && matchedEditor(workbench);
        if (sourceStillCurrent.some(value => !value) || workbench && (!finalEditor || finalEditor.dirty)) throw Error('建议来源或当前分集已变化。');
      };
      if (prior && !removeDecisionHabit(series, prior)) return reject('此认可后来已手工修改，请先核对原习惯。');
      if (selected) selected.resource.scopedApprovals = [...(selected.resource.scopedApprovals ?? []), selected.approval];
      const decision = SeriesStyleDecisionSchema.parse({ key: candidate.key, reviewToken: command.reviewToken,
        episodeId: command.episodeId, style: candidate.suggestion.style, purpose: candidate.suggestion.purpose,
        conditions: candidate.suggestion.conditions, state: command.decision === 'hold' ? 'held' :
          command.decision === 'local-approve' ? 'local-approved' : command.decision === 'activate' ? 'activated' : 'discarded',
        director: command.director, method: command.method, witnesses: candidate.witnesses,
        examples: candidate.suggestion.examples, counterexamples: candidate.suggestion.counterexamples,
        constraints: candidate.suggestion.constraints, ...((selected || prior?.habit || prior?.hadHabit) && { hadHabit: true }), ...(selected && { habit: { resourceRecordId: selected.resource.id,
          scope: selected.approval.scope, approvalHash: fingerprint(selected.approval) } }) });
      series.styleDecisions = [...(series.styleDecisions ?? []).filter(row => row !== prior), decision];
      if (command.decision === 'discard') markRejected();
      await save(store, workbench, assertCurrentDecisionEvidence);
      return ok({ status: decision.state, decision, affectsSavedProjects: false });
    }
    if (command.action === 'search-performances') {
      const result = await searchPerformances(series, command);
      return workbench && !matchedEditor(workbench) ? reject('工程已切换，重新打开场记。') : result;
    }
    if (command.action === 'observe-performance') return observePerformance(series, command, workbench);
    if (command.action === 'prepare-flashback') return prepareFlashback(series, command, workbench);
    if (command.action === 'prepare-performance-handoff' || command.action === 'preview-performance-handoff')
      return performanceHandoff(series, command);
    if (command.action === 'locate-evidence' || command.action === 'observe-evidence') {
      const fact = series.facts.find(item => item.id === command.factId);
      if (!fact || fact.identityReview || !isEngineering(fact)) return reject('No resolved formal saved observation belongs to this fact.');
      const episode = series.episodes.find(item => item.episodeId === fact.context.episodeId)!;
      const verified = await verify(episode);
      if (verified.status !== 'verified') return command.action === 'observe-evidence'
        ? { ok: false, code: 'NOT_FOUND', message: 'The saved source project is unavailable or has a different identity.' }
        : ok({ evidenceStatus: verified.status });
      const binding = matchingEvidenceBinding(verified.project, series.bindings, episode.episodeId, fact.context.identityId, fact.state.evidence);
      const projection = binding && sample(verified.project, binding, fact.state.evidence);
      if (JSON.stringify(projection) !== JSON.stringify(fact.state.projection)) return command.action === 'observe-evidence'
        ? { ok: false, code: 'REVISION_CONFLICT', message: 'Saved frame evidence is stale; recapture it explicitly before observing.' }
        : ok({ evidenceStatus: 'stale' });
      const { shotId, timeMs } = fact.state.evidence;
      if (command.action === 'observe-evidence') {
        return observeSaved(episode, { jobId: command.jobId, shotId, timeMs }, project =>
          Boolean(binding && JSON.stringify(sample(project, binding, fact.state.evidence)) === JSON.stringify(fact.state.projection)));
      }
      return ok({ evidenceStatus: 'verified', projectId: episode.projectId, projectRoot: verified.root, shotId, timeMs,
        observe: { name: 'observe.frames', shotId, samples: { kind: 'times', timesMs: [timeMs] } },
        requiresMatchingOpenProject: true });
    }
    if (command.action === 'locate-resource') {
      const resource = series.resources.find(item => item.id === command.resourceRecordId);
      if (!resource) return reject('The selected resource provenance record was not found.');
      const episode = series.episodes.find(item => item.episodeId === resource.episodeId)!;
      const pinned = resource.kind === 'character-action' ? await pinnedPerformanceEpisode(episode) : undefined;
      const verified = pinned ?? await verify(episode);
      if (verified.status !== 'verified') return ok({ evidenceStatus: verified.status });
      if (resourceEvidence(verified.project, resource).status !== 'verified') return ok({ evidenceStatus: 'stale' });
      const targetEpisode = command.target && series.episodes.find(item => item.episodeId === command.target!.episodeId);
      const targetCheck = targetEpisode && (targetEpisode === episode ? verified : await verify(targetEpisode));
      if (resource.kind === 'character-action') {
        if (pinned?.status !== 'verified' || command.target && targetCheck?.status !== 'verified') return ok({ evidenceStatus: 'not-approved' });
        const current = await latestPerformanceSeries(command.seriesId,
          async () => pinned.version === await projectFileVersion(pinned.root).catch(() => undefined));
        const record = current?.resources.find(row => row.id === resource.id && row.episodeId === episode.episodeId);
        if (!current || !record || !historicalScopeUnchanged(current, targetEpisode ?? episode, episode, resource) ||
            !borrowableAction(verified.project, record, targetEpisode?.episodeId)) return ok({ evidenceStatus: 'not-approved' });
      }
      const target = command.target && (targetCheck && targetCheck.status === 'verified'
        ? borrowedTarget(targetCheck.project, command.target.characterId, verified.project, resource, command.seriesId)
        : { status: targetCheck?.status ?? 'unavailable' });
      return ok({ evidenceStatus: 'verified', projectId: episode.projectId,
        ...(target ? { target } : {}),
        source: { name: 'resource.source', sourceRoot: verified.root },
        resources: [{ kind: resource.kind === 'recipe' ? 'action-recipe' : resource.kind, id: resource.resourceId }],
        historicalUseSource: { seriesId: command.seriesId, sourceProjectId: episode.projectId, sourceRoot: verified.root,
          sourceProjectUpdatedAt: verified.project.updatedAt, resourceRecordId: resource.id, episodeId: episode.episodeId,
          ...(resource.kind === 'character-action' || resource.kind === 'character-skin' ? { requiresExplicitActionTarget: true } : {}) },
        ...(resource.sourcePin?.location ? { sourceLocation: resource.sourcePin.location } : {}),
        ...(resource.sourcePin ? { sourceVersion: resource.sourcePin.projectUpdatedAt } : {}),
        next: resource.kind === 'character-skin' ? ['resource.source'] : ['resource.source', 'resource.preview', 'resource.apply'],
      });
    }
    if (command.action === 'suggest-closeout' || command.action === 'decide-closeout') {
      const currentSeries = series;
      const episode = currentSeries.episodes.find(row => row.episodeId === command.episodeId);
      const saved = episode && await pinnedPerformanceEpisode(episode);
      if (!episode || saved?.status !== 'verified') return reject('请先核对本集已保存的工程。');
      const rows = saved.project.shots.flatMap(shot => {
        const final = saved.project.shotFinals?.find(row => row.shotId === shot.id);
        if (!final || shotApproval(saved.project, shot.id)?.status !== 'approved') return [];
        const definitionHash = fingerprint(shot);
        const token = fingerprint([currentSeries.id, episode.episodeId, episode.projectId, final, definitionHash]);
        const existing = currentSeries.resources.filter(row => row.episodeId === episode.episodeId && row.kind === 'whole-shot' && row.resourceId === shot.id);
        const exact = existing.find(row => row.closeoutToken === token && row.sourcePin?.definitionHash === definitionHash && row.sourcePin.projectId === episode.projectId);
        const dismissed = currentSeries.closeoutDismissals?.some(row => row.token === token && row.episodeId === episode.episodeId && row.shotId === shot.id);
        const status = exact ? 'retained' : dismissed ? 'dismissed' : existing.length ? 'existing-other-version' : 'suggested';
        return [{ shotId: shot.id, name: shot.name, token, definitionHash, kind: 'whole-shot' as const, resourceId: shot.id, timeMs: 0, status: status as 'retained' | 'dismissed' | 'existing-other-version' | 'suggested',
          ...(exact ? { resourceRecordId: exact.id } : {}) }];
      });
      const componentRows = (project: Project, scan: CloseoutScan) => closeoutParts(project, undefined, scan).map(part => {
        const token = fingerprint([currentSeries.id, episode.episodeId, episode.projectId, part.kind, part.resourceId, part.definitionHash]);
        const existing = currentSeries.resources.filter(row => row.episodeId === episode.episodeId && row.kind === part.kind && row.resourceId === part.resourceId);
        const exact = existing.find(row => row.closeoutToken === token && row.sourcePin?.definitionHash === part.definitionHash && row.sourcePin.projectId === episode.projectId);
        const dismissed = currentSeries.closeoutDismissals?.some(row => row.token === token && row.episodeId === episode.episodeId);
        const status = exact ? 'retained' : dismissed ? 'dismissed' : existing.length ? 'existing-other-version' : 'suggested';
        return { ...part, token, status: status as 'retained' | 'dismissed' | 'existing-other-version' | 'suggested', ...(exact ? { resourceRecordId: exact.id } : {}) };
      });
      const componentScan = newCloseoutScan();
      const components = componentRows(saved.project, componentScan);
      // Durable retain/dismiss identity deliberately deduplicates by resource
      // definition. The decision token additionally binds the displayed use
      // and finalized Shot, so a stale suggestion cannot adopt a new use.
      const decisionToken = (row: { kind: Resource['kind']; token: string; shotId: string; timeMs: number }) =>
        row.kind === 'whole-shot' ? row.token :
          fingerprint([row.token, row.shotId, row.timeMs, rows.find(shot => shot.shotId === row.shotId)?.token]);
      const editorMatchesSaved = () => {
        if (!workbench) return true;
        const live = matchedEditor(workbench);
        if (!live || live.dirty) return false;
        // A clean editor revision can lag a native/external save. Recompute
        // exactly the same finalized Shot and dependency token on both sides.
        const localTokens = live.project.shots.flatMap(shot => {
          const final = live.project.shotFinals?.find(row => row.shotId === shot.id);
          return final && shotApproval(live.project, shot.id)?.status === 'approved'
            ? [fingerprint([currentSeries.id, episode.episodeId, episode.projectId, final, fingerprint(shot)])] : [];
        }).sort();
        const localScan = newCloseoutScan();
        return JSON.stringify(localTokens) === JSON.stringify(rows.map(row => row.token).sort()) &&
          JSON.stringify(componentRows(live.project, localScan).map(row => [row.token, row.shotId, row.timeMs])) ===
          JSON.stringify(components.map(row => [row.token, row.shotId, row.timeMs])) && localScan.partial === componentScan.partial;
      };
      const stillCurrent = async () => await realpath(episode.projectRoot).catch(() => undefined) === saved.root &&
        await projectFileVersion(saved.root).catch(() => undefined) === saved.version && editorMatchesSaved();
      if (command.action === 'suggest-closeout') {
        if (!await stillCurrent()) return reject('已保存的镜头版本或当前工程发生变化。');
        // Existing and rejected entries are separately counted, not silently
        // promoted to approval. This is authored-input evidence, not film QA.
        const candidates = rows.filter(row => row.status === 'suggested');
        const componentCandidates = components.filter(row => row.status === 'suggested');
        return ok({ scope: 'saved-finalized-shot-inputs', suggestions: candidates.slice(0, 8), omitted: Math.max(0, candidates.length - 8),
          componentScan: componentScan.partial ? 'partial' : 'complete',
          componentSuggestions: componentCandidates.slice(0, 12).map(row => ({ ...row, token: decisionToken(row) })), componentOmitted: Math.max(0, componentCandidates.length - 12),
          componentRetained: components.filter(row => row.status === 'retained').length,
          componentDismissed: components.filter(row => row.status === 'dismissed').length,
          componentOtherVersion: components.filter(row => row.status === 'existing-other-version').length,
          retained: rows.filter(row => row.status === 'retained').length, dismissed: rows.filter(row => row.status === 'dismissed').length,
          otherVersion: rows.filter(row => row.status === 'existing-other-version').length });
      }
      const row = [...rows, ...components].find(row => row.shotId === command.shotId && decisionToken(row) === command.token);
      if (!row || !await stillCurrent()) return reject('收工建议来源已变化，请重新检查。');
      if (row.status !== 'suggested') return ok({ status: row.status, affectsSavedProjects: false, resourceRecordId: row.resourceRecordId });
      if (command.decision === 'dismiss') {
        const dismissals = currentSeries.closeoutDismissals ??= [];
        if (dismissals.length >= 512) return reject('本系列收工建议记录已达到上限。');
        dismissals.push({ token: row.token, episodeId: episode.episodeId, shotId: row.shotId, recordedBy: command.recordedBy });
      } else {
        const id = `closeout-${row.token.slice(0, 48)}`;
        if (currentSeries.resources.some(resource => resource.id === id)) return reject('已有同名资源记录，请重新核对。');
        currentSeries.resources.push(SeriesResourceSchema.parse({ id, episodeId: episode.episodeId, resourceId: row.resourceId,
          kind: row.kind, status: 'unused-candidate', recordedBy: command.recordedBy, closeoutToken: row.token,
          suitability: '已定稿镜头的正式输入引用候选；未确认成片观感或对外授权。',
          sourcePin: { projectId: episode.projectId, projectUpdatedAt: saved.project.updatedAt, definitionHash: row.definitionHash,
            location: { shotId: row.shotId, timeMs: row.timeMs } } }));
      }
      await save(store, workbench, async () => { if (!await stillCurrent()) throw Error('收工建议来源已变化，请重新检查。'); });
      return ok({ status: command.decision === 'keep' ? 'retained' : 'dismissed', affectsSavedProjects: false,
        ...(command.decision === 'keep' ? { resourceRecordId: `closeout-${row.token.slice(0, 48)}` } : {}) });
    }
    if (command.action === 'save-resource') {
      const resource = command.resource;
      const episode = series.episodes.find(item => item.episodeId === resource.episodeId);
      if (!episode) return reject('The resource must come from a linked episode.');
      const verified = await verify(episode);
      const formal = verified.status === 'verified' && findResource(verified.project, resource);
      if (verified.status !== 'verified' || !formal) {
        return reject('No formal saved resource matches the chosen episode, kind and resource ID.');
      }
      if (resource.selection && !performanceEvidence(verified.project, resource, resource.selection)) {
        return reject('The selected range does not match a formal saved Action occurrence.');
      }
      const prior = series.resources.find(item => item.id === resource.id);
      if (prior && (prior.resourceId !== resource.resourceId || prior.episodeId !== resource.episodeId || prior.kind !== resource.kind)) {
        return reject('A provenance record keeps its original resource and episode.');
      }
      const location = command.sourceLocation ?? prior?.sourcePin?.location;
      const shot = location && verified.project.shots.find(item => item.id === location.shotId);
      if (location && (!shot || location.timeMs >= shot.durationMs)) return reject('The source location is not inside the saved Shot.');
      // Existing clients keep their explicit status declaration. Caller-supplied
      // evidence/approval fields are never used to promote a record.
      const { sourcePin: _givenPin, actualUses: _givenUses, approval: _givenApproval,
        approvalHistory: _givenHistory, recommendationExclusions: _givenExclusions, scopedApprovals: _givenScopedApprovals,
        closeoutToken: _givenCloseout, motionHandoffRestricted: _givenRestriction, ...declaration } = resource;
      void _givenPin; void _givenUses; void _givenApproval; void _givenHistory; void _givenExclusions; void _givenScopedApprovals; void _givenCloseout; void _givenRestriction;
      const definitionHash = fingerprint(formal);
      const selection = resource.selection ?? prior?.selection;
      const replacedSource = !!prior && (prior.sourcePin?.definitionHash !== definitionHash ||
        !samePerformance(selection, prior.selection) ||
        approvalsOf(prior).some(approval => approval.performance &&
          approval.performanceHash !== performanceEvidence(verified.project, prior, approval.performance)));
      if (replacedSource && declaration.status === 'director-approved') {
        declaration.status = prior.actualUses?.length ? 'used' : 'unused-candidate';
      }
      const sourcePin = { projectId: episode.projectId, projectUpdatedAt: verified.project.updatedAt,
        definitionHash, ...(location ? { location } : {}) };
      if (workbench && (!matchedEditor(workbench) || (selection && (!editor || findResource(editor.project, resource) === undefined ||
          performanceEvidence(editor.project, resource, selection) !== performanceEvidence(verified.project, resource, selection))))) {
        return reject('当前画面与已保存表演不同，请重新查看。');
      }
      series.resources = series.resources.filter(item => item !== prior);
      series.resources.push({ ...declaration, approval: replacedSource ? undefined : prior?.approval, actualUses: prior?.actualUses,
        scopedApprovals: replacedSource ? undefined : prior?.scopedApprovals,
        approvalHistory: replacedSource ? archiveApprovals(prior, approvalsOf(prior), 'source-replaced') : prior?.approvalHistory,
        recommendationExclusions: prior?.recommendationExclusions,
        closeoutToken: replacedSource ? undefined : prior?.closeoutToken,
        ...(prior && motionHandoffRestricted(prior) && { motionHandoffRestricted: true }),
        selection, sourcePin });
      await save(store, workbench);
      return ok({ resourceRecordId: resource.id, sourcePin });
    }
    if (command.action === 'record-resource-use' || command.action === 'review-performance' || command.action === 'approve-resource' || command.action === 'withdraw-approval' || command.action === 'exclude-resource') {
      const resource = series.resources.find(item => item.id === command.resourceRecordId);
      if (!resource) return reject('The selected resource provenance record was not found.');
      if (command.action === 'exclude-resource') {
        const { scope } = command;
        if (scope.kind === 'habit' || scope.kind === 'work-motion') return reject('Withdraw the exact scoped approval instead of a generic exclusion.');
        if (scope.kind === 'work' && !series.episodes.some(item => item.episodeId === scope.episodeId)) return reject('Exclusion must identify a linked work.');
        const exclusions = (resource.recommendationExclusions ?? []).filter(item => JSON.stringify(item) !== JSON.stringify(scope));
        if (command.excluded && exclusions.length >= 32) return reject('This resource has reached its exclusion budget.');
        resource.recommendationExclusions = command.excluded ? [...exclusions, scope] : exclusions;
        await save(store, workbench);
        return ok({ resourceRecordId: resource.id, exclusions: resource.recommendationExclusions });
      }
      if (command.action === 'withdraw-approval') {
        const { approvalScope, performanceUsage } = command;
        const matches = (row: Approval) => !approvalScope ||
          (sameScope(row.scope, approvalScope) && row.performance?.usage === performanceUsage);
        const withdrawnApprovals = approvalsOf(resource).filter(matches);
        const legacy = !approvalScope && resource.status === 'director-approved';
        const withdrawn = !!withdrawnApprovals.length || legacy;
        if (withdrawn) {
          resource.approvalHistory = archiveApprovals(resource, withdrawnApprovals, 'withdrawn');
          if (resource.approval && matches(resource.approval)) delete resource.approval;
          resource.scopedApprovals = resource.scopedApprovals?.filter(row => !matches(row));
          if (legacy) resource.status = resource.actualUses?.length ? 'used' : 'unused-candidate';
          await save(store, workbench);
        }
        return ok({ resourceRecordId: resource.id, withdrawn, actualUseCount: resource.actualUses?.length ?? 0 });
      }
      if (command.action === 'review-performance' || command.action === 'approve-resource') {
        const scope = command.action === 'approve-resource' ? command.approval.scope : undefined;
        if ((scope?.kind === 'work' || scope?.kind === 'work-motion') &&
            !series.episodes.some(item => item.episodeId === scope.episodeId)) return reject('Approval scope must identify a linked work.');
        if (scope?.kind === 'work-motion' && (scope.episodeId === resource.episodeId || resource.kind !== 'character-action' || !resource.selection))
          return reject('请选择另一部已关联作品及本集已记录的动作片段。');
        const episode = series.episodes.find(item => item.episodeId === resource.episodeId);
        const saved = episode && await pinnedPerformanceEpisode(episode);
        const reviewed = command.action === 'review-performance' ? resource.selection : command.approval.performance;
        if (resource.selection && !samePerformance(resource.selection, reviewed)) return reject('Review the exact recorded selection before approving.');
        if (!saved || saved.status !== 'verified' || resourceEvidence(saved.project, resource).status !== 'verified') {
          return reject('The saved source changed. Record and review the current source before approving.');
        }
        const performanceHash = reviewed && performanceEvidence(saved.project, resource, reviewed);
        if ((reviewed && !performanceHash) || (workbench && (!matchedEditor(workbench) || !reviewed ||
          !editor || performanceEvidence(editor.project, resource, reviewed) !== performanceHash))) {
          return reject('The approved occurrence no longer matches the current saved and open performance.');
        }
        if (scope?.kind === 'habit') {
          if (!reviewed || !resource.selection) return reject('Habit requires a formally recorded occurrence.');
          const target = scope.target;
          if ((target.kind === 'shot' || target.kind === 'work') && target.episodeId !== resource.episodeId ||
              target.kind === 'shot' && target.shotId !== reviewed.shotId)
            return reject('Habit local scope must identify the recorded occurrence or its episode.');
          if ((target.kind === 'genre' || target.kind === 'studio') &&
              (resource.kind !== 'character-action' || !target.members.every(member => series.episodes.some(ep =>
                ep.episodeId === member.episodeId && ep.projectId === member.projectId))))
            return reject('题材或工作室经验须明确列出此系列中已关联且身份一致的作品；不会按名称自动授权。');
          if (target.kind === 'character' && !exactHabitActor(saved.project, series.bindings, resource.episodeId, target.identityId, reviewed))
            return reject('Habit character must be the exact bound actor of the reviewed occurrence.');
        }
        const definitionHash = resource.sourcePin?.definitionHash;
        const shot = reviewed && saved.project.shots.find(row => row.id === reviewed.shotId);
        const sceneContextHash = shot && (command.action === 'review-performance' || command.expectedSceneContextHash)
          ? approvedSceneEvidence(saved.project, shot, saved.version) : undefined;
        let finishedEvidence: Approval['finishedEvidence'];
        if (command.finishedJobId) {
          if (!reviewed || !resource.selection || !samePerformance(resource.selection, reviewed) ||
              motionHandoffRestricted(resource) || (workbench && !matchedEditor(workbench)) ||
              !await verifySavedAssemblyMedia(saved.project, saved.root, reviewed.shotId))
            return reject('成片证据必须对应本集已保存、可验证的正式选段。');
          finishedEvidence = await options.performanceDeliveryEvidence?.(command.finishedJobId, saved.root, saved.project, reviewed);
          if (!finishedEvidence || saved.version !== await projectFileVersion(saved.root).catch(() => undefined) ||
              (workbench && !matchedEditor(workbench)))
            return reject('该成片没有可验证的相同版本及完整选段证据。');
          if (command.action === 'approve-resource' && fingerprint(finishedEvidence) !== command.expectedFinishedEvidenceHash)
            return reject('成片证据已变化，请重新查看后认可。');
        }
        if (command.action === 'review-performance') {
          if (!performanceHash || !definitionHash) return reject('Record a formal saved occurrence before reviewing.');
          const { comparisonId, ...position } = reviewed!;
          const privateReview = motionHandoffRestricted(resource) &&
            !(workbench && workbench.episodeId === resource.episodeId && matchedEditor(workbench));
          return ok({ resourceRecordId: resource.id, selection: { ...position, ...(!privateReview && comparisonId && { comparisonId }) },
            definitionHash, performanceHash, sceneContextHash, ...(finishedEvidence && { finishedEvidence, finishedEvidenceHash: fingerprint(finishedEvidence) }) });
        }
        if ((command.expectedDefinitionHash && command.expectedDefinitionHash !== definitionHash) ||
          (reviewed && (command.expectedPerformanceHash !== performanceHash || command.expectedDefinitionHash !== definitionHash))) {
          return reject('The saved resource or occurrence changed since it was reviewed.');
        }
        if (command.expectedSceneContextHash && command.expectedSceneContextHash !== sceneContextHash)
          return reject('整镜上下文已变化，请重新查看后再允许回看。');
        const approval = { ...command.approval, performanceHash, sceneContextHash: command.expectedSceneContextHash, ...(finishedEvidence && { finishedEvidence }) };
        const match = (row: Approval) => sameScope(row.scope, approval.scope) && row.performance?.usage === approval.performance?.usage;
        const prior = approval.performance ? resource.scopedApprovals?.find(match) : resource.approval;
        if (fingerprint(prior ?? null) !== fingerprint(approval)) {
          if (prior && fingerprint(approvalContent(prior)) !== fingerprint(approvalContent(approval))) {
            resource.approvalHistory = archiveApprovals(resource, [prior], 'superseded');
          }
          if (approval.performance) resource.scopedApprovals = [...(resource.scopedApprovals ?? []).filter(row => !match(row)), approval];
          else resource.approval = approval;
          if (approval.scope.kind === 'work-motion') resource.motionHandoffRestricted = true;
          await save(store, workbench);
        }
        return ok({ resourceRecordId: resource.id, approval, actualUseCount: resource.actualUses?.length ?? 0 });
      }
      const sourceEpisode = series.episodes.find(item => item.episodeId === resource.episodeId);
      const targetEpisode = series.episodes.find(item => item.episodeId === command.use.episodeId);
      if (!sourceEpisode || !targetEpisode) return reject('Resource usage must identify linked works.');
      const source = await verify(sourceEpisode);
      if (source.status !== 'verified' || resourceEvidence(source.project, resource).status !== 'verified') return reject('The saved source resource could not be verified.');
      const target = sourceEpisode === targetEpisode ? source : await verify(targetEpisode);
      const use = target.status === 'verified' && savedActionUse(target.project, source.project, resource, command.use, command.seriesId);
      if (!use) return reject('No exact formal saved Action event matches this resource and use.');
      const uses = resource.actualUses ?? [];
      const prior = uses.find(item => item.episodeId === use.episodeId && item.shotId === use.shotId && item.eventId === use.eventId);
      if (prior) return prior.projectId === use.projectId && prior.layerId === use.layerId && prior.definitionHash === use.definitionHash
        ? ok({ resourceRecordId: resource.id, use: prior, status: 'already-recorded' })
        : reject('This use was recorded at a different version; the original observation is preserved.');
      if (uses.length >= 64) return reject('This resource has reached its usage receipt budget.');
      resource.actualUses = [...uses, use];
      await save(store, workbench);
      return ok({ resourceRecordId: resource.id, use, status: 'recorded' });
    }
    if (command.action === 'preview-performance-removal' || command.action === 'clear-performance-history') {
      const resource = series.resources.find(item => item.id === command.resourceRecordId);
      if (!resource) return reject('The selected resource provenance record was not found.');
      const history = resource.approvalHistory ?? [];
      const active = approvalsOf(resource);
      const historyIndex = command.historyIndex;
      const target = historyIndex === undefined ? undefined : history[historyIndex];
      const historyHash = fingerprint({ history, historyIndex, approvals: active, actualUses: resource.actualUses });
      const impact = { resourceRecordId: resource.id, historyHash, historyIndex,
        approvalCount: target ? 1 : historyIndex === undefined ? history.length : 0,
        currentlyApproved: active.length > 0, actualUseCount: resource.actualUses?.length ?? 0,
        canClear: historyIndex === undefined ? !active.length && history.length > 0 : !!target, affectsSavedProjects: false };
      if (command.action === 'preview-performance-removal') return ok(impact);
      if (!impact.canClear || command.expectedHistoryHash !== historyHash) return reject('Review the current removal impact before clearing history.');
      if (motionHandoffRestricted(resource)) resource.motionHandoffRestricted = true;
      const remaining = historyIndex === undefined ? [] : history.filter((_, index) => index !== historyIndex);
      if (remaining.length) resource.approvalHistory = remaining;
      else delete resource.approvalHistory;
      await save(store, workbench);
      return ok({ ...impact, cleared: true });
    }
    if (command.action === 'withdraw-resource') {
      const existing = series.resources.find(item => item.id === command.resourceRecordId);
      if (existing && (approvalsOf(existing).length || existing.actualUses?.length || existing.approvalHistory?.length)) {
        const withdrawn = !!approvalsOf(existing).length || existing.status === 'director-approved';
        if (withdrawn) {
          existing.approvalHistory = archiveApprovals(existing, approvalsOf(existing), 'withdrawn');
          delete existing.approval;
          delete existing.scopedApprovals;
          if (existing.status === 'director-approved') existing.status = existing.actualUses?.length ? 'used' : 'unused-candidate';
          await save(store, workbench);
        }
        return ok({ resourceRecordId: existing.id, withdrawn, actualUseCount: existing.actualUses?.length ?? 0 });
      }
      const previousCount = series.resources.length;
      series.resources = series.resources.filter(item => item.id !== command.resourceRecordId);
      if (series.resources.length !== previousCount) await save(store, workbench);
      return ok({ resourceRecordId: command.resourceRecordId, withdrawn: series.resources.length !== previousCount });
    }
    const context = command.context;
    const episode = series.episodes.find(item => item.episodeId === context.episodeId);
    const binding = series.bindings.find(item => item.episodeId === context.episodeId && item.identityId === context.identityId);
    if (!episode || !binding) return reject('The fact must refer to an explicitly bound identity in a linked episode.');
    const existing = series.facts.find(item => item.id === command.factId);
    if (existing && (existing.identityReview || existing.context.episodeId !== context.episodeId || existing.context.identityId !== context.identityId)) {
      return reject('A fact ID cannot overwrite evidence for a different episode or object.');
    }
    if (command.action === 'record') {
      withFact(series, { id: command.factId, context,
        ...(existing?.historicalIdentityLabel ? { historicalIdentityLabel: existing.historicalIdentityLabel } : {}), state: {
        kind: command.kind, declaredBy: command.declaredBy, value: command.value,
      } });
    } else {
      const verified = await verify(episode);
      if (verified.status !== 'verified') return reject('The source project could not be verified.');
      const shot = verified.project.shots.find(item => item.id === command.evidence.shotId);
      if (!shot || command.evidence.timeMs >= shot.durationMs) return reject('Evidence must fall within the saved shot.');
      const evidence = { ...command.evidence,
        timeMs: Math.min(lastValidFrameTime(shot.durationMs - 1), snapToFrame(command.evidence.timeMs)),
      };
      const selectedBinding = matchingEvidenceBinding(verified.project, series.bindings, episode.episodeId, context.identityId, evidence);
      const projection = selectedBinding && sample(verified.project, selectedBinding, evidence);
      if (!projection) return reject('No formal pose was found for the bound object at that time.');
      withFact(series, { id: command.factId, context, state: { kind: 'engineering-fact', evidence, projection } });
    }
    await save(store, workbench);
    return ok({ factId: command.factId });
  }

  async function observeSaved(episode: Episode, request: { jobId: string; shotId: string; timeMs: number; frameWindow?: { startFrame: number; count: number; startMs: number; endMs: number; sound?: 'approved-range' | 'none' } },
    matchEvidence?: (project: Project, root: string) => boolean | Promise<boolean>, authorizationKey?: string): Promise<DesktopAutomationResult> {
    if (!options.frameObservation) {
      return { ok: false, code: 'UNAVAILABLE', message: 'The formal frame renderer is unavailable.' };
    }
    const root = await realpath(episode.projectRoot).catch(() => undefined);
    if (!root) return { ok: false, code: 'NOT_FOUND', message: 'The saved source project is unavailable.' };
    const version = await projectFileVersion(root).catch(() => undefined);
    const pinned = await verify(episode);
    if (pinned.status !== 'verified') {
      return { ok: false, code: 'NOT_FOUND', message: 'The saved source project is unavailable or has a different identity.' };
    }
    if (pinned.root !== root || !version || version !== await projectFileVersion(root).catch(() => undefined)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'The saved project changed while loading the historical frame.' };
    }
    const shot = pinned.project.shots.find(item => item.id === request.shotId);
    if (!shot || request.timeMs >= shot.durationMs) return authorizationKey
      ? { ok: false, code: 'REVISION_CONFLICT', message: '已认可的保存位置已变化，请重新查找。' }
      : reject('Choose a shot and time inside the saved episode.');
    const window = request.frameWindow;
    const frameIndexes = window && Array.from({ length: window.count }, (_, index) => window.startFrame + index);
    if (frameIndexes && (!authorizationKey || !matchEvidence || frameIndexes.some(frame => {
      const time = frameTimeMs(frame, pinned.project.fps);
      return time < window!.startMs || time >= window!.endMs || time >= shot.durationMs;
    }) || request.timeMs !== frameTimeMs(frameIndexes[0]!, pinned.project.fps))) {
      return reject('仅可读取获准半开区间中的连续原生画格。');
    }
    if (window?.sound === 'approved-range') {
      let first = frameIndexForTimeMs(window.startMs, pinned.project.fps);
      if (frameTimeMs(first, pinned.project.fps) < window.startMs) first++;
      if (window.startFrame !== first) return reject('整段同期声只能从第一个获准原生画格读取。');
    }
    if (matchEvidence && !await matchEvidence(pinned.project, root)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'Saved frame evidence is stale; recapture it explicitly before observing.' };
    }
    if (version !== await projectFileVersion(root).catch(() => undefined)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: '画面核对期间工程发生变化。' };
    }
    if (options.exportUsesJobId?.(request.jobId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'This jobId belongs to another command.' };
    }
    return options.frameObservation.requestSaved({ project: pinned.project, root, sourceVersion: version,
      jobId: request.jobId, shotId: request.shotId, timeMs: request.timeMs, ...(frameIndexes && { frameIndexes, approvedEndMs: window!.endMs, ...(window!.sound && { soundScope: window!.sound }) }),
      ...(authorizationKey && matchEvidence && { authorization: { key: authorizationKey,
        isCurrent: async () => {
          const current = await pinnedPerformanceEpisode(episode);
          return current.status === 'verified' && samePath(current.root, root) && current.version === version &&
            await matchEvidence(current.project, root);
        } } }) });
  }

  function approvedSceneEvidence(project: Project, shot: Project['shots'][number], version: string) {
    return fingerprint([version, savedAssemblyEvidence(project, shot)]);
  }

  function scopedApproval(scope: Approval['scope'], targetId?: string) {
    return scope.kind === 'series' || scope.kind === 'work' && scope.episodeId === targetId;
  }

  function searchableApprovals(resource: Resource, targetId?: string, usage: 'example' | 'counterexample' = 'example',
    recipientOnly = false) {
    if (!resource.sourcePin || resource.kind !== 'character-action' ||
        resource.recommendationExclusions?.some(scope => scopedApproval(scope, targetId))) return [];
    return approvalsOf(resource).flatMap(approval => {
      const range = approval.performance;
      const hash = approval.performanceHash;
      return range?.usage === usage && hash && (recipientOnly
        ? approval.scope.kind === 'work-motion' && approval.scope.episodeId === targetId &&
          !approval.sceneContextHash && !approval.retainMethodText && range.usage === 'example'
        : scopedApproval(approval.scope, targetId))
        ? [{ approval, range, hash }] : [];
    });
  }
  type SearchableApproval = ReturnType<typeof searchableApprovals>[number];

  function savedPerformanceToken(inSeries: Series, target: Episode, episode: Episode, resource: Resource,
    approved: SearchableApproval, version: string) {
    return fingerprint([inSeries.id, target.episodeId, target.projectId, episode.episodeId, episode.projectId,
      resource.id, resource.sourcePin, approvalContent(approved.approval), version]);
  }

  function handoffPerformanceToken(inSeries: Series, target: Episode, episode: Episode, resource: Resource,
    approved: SearchableApproval, version: string, ref?: SeriesPerformanceHandoffRef) {
    const token = savedPerformanceToken(inSeries, target, episode, resource, approved, version);
    // A bound motion-only packet never mints an ordinary whole-shot borrowing
    // or source-observation token, even with the same underlying local approval.
    return ref?.recipientRef ? fingerprint(['recipient-motion-only', token, ref]) : token;
  }

  async function pinnedPerformanceEpisode(episode: Episode) {
    const root = await realpath(episode.projectRoot).catch(() => undefined);
    const before = root && await projectFileVersion(root).catch(() => undefined);
    const verified = await verify(episode);
    if (verified.status !== 'verified') return verified;
    return before && verified.root === root && before === await projectFileVersion(root).catch(() => undefined)
      ? { ...verified, version: before } : { status: 'unavailable' as const };
  }

  /** Check the exact evidence of all returned rows together after their reads, not per source in isolation. */
  async function currentPresentationSnapshot(records: readonly PerformancePresentation[], extraRoots: readonly string[] = []) {
    const sources = new Set([...records.flatMap(row => row.saved ? [row.saved.root] : []), ...extraRoots]);
    const check = async () => {
      const precedingWrites = tail;
      await precedingWrites;
      const latest = await read();
      const versions = new Map(await Promise.all([...sources].map(async root =>
        [root, await (extraRoots.includes(root) ? realpath(root).then(canonical => canonical === root ? projectFileVersion(root) : undefined)
          : projectFileVersion(root)).catch(() => undefined)] as const)));
      return tail === precedingWrites ? { latest, versions } : undefined;
    };
    const settled = await check() ?? await check();
    if (!settled) return undefined;
    const { latest, versions } = settled;
    const series = new Map(latest.series.map(row => [row.id, row]));
    const valid = new Set(records.filter(({ seriesId, work, episode, resource, saved }) => {
      if (saved && versions.get(saved.root) !== saved.version) return false;
      const current = series.get(seriesId);
      const linked = (expected: Episode) => current?.episodes.some(row => row.episodeId === expected.episodeId &&
        row.projectId === expected.projectId && samePath(row.projectRoot, expected.projectRoot) && row.label === expected.label);
      const record = current?.resources.find(row => row.id === resource.id && row.episodeId === episode.episodeId);
      return !!record && linked(work) && linked(episode) && fingerprint(record) === fingerprint(resource);
    }));
    return { latest, versions, valid };
  }

  async function currentPresentations(records: readonly PerformancePresentation[]) {
    if (!records.length) return new Set<PerformancePresentation>();
    return (await currentPresentationSnapshot(records))?.valid ?? new Set<PerformancePresentation>();
  }

  async function latestPerformanceSeries(seriesId: string, sourceStillCurrent?: () => Promise<boolean>) {
    const precedingWrites = tail;
    await precedingWrites;
    const latest = await read();
    if (sourceStillCurrent && !await sourceStillCurrent()) return undefined;
    return tail === precedingWrites ? latest.series.find(item => item.id === seriesId) : undefined;
  }

  async function searchPerformances(inSeries: Series, command: Extract<DesktopSeriesCommand, { action: 'search-performances' }>): Promise<DesktopAutomationResult> {
    const target = inSeries.episodes.find(row => row.episodeId === command.episodeId);
    if (!target || (await verify(target)).status !== 'verified') return reject('请选择可核对的已关联分集。');
    const fold = (text: string) => text.normalize('NFKC').toLowerCase();
    const terms = command.terms.map(fold);
    const matches = (labels: string[], dialogueTerms: ReadonlySet<string>) =>
      terms.every(term => dialogueTerms.has(term) || labels.some(value => fold(value).includes(term)));
    const byEpisode = new Map(inSeries.episodes.map(episode => [episode.episodeId, episode]));
    const authorized = inSeries.resources.flatMap(resource => {
      const episode = byEpisode.get(resource.episodeId);
      const approvals = searchableApprovals(resource, target.episodeId, command.performanceUsage);
      return episode && approvals.length && (command.storyTime === undefined ||
        episode.story.start <= command.storyTime && command.storyTime < episode.story.end) ? [{ episode, resource, approvals }] : [];
    });
    const sourceOffset = command.sourceOffset ?? 0;
    const sourceIds = [...new Set(authorized.map(row => row.episode.episodeId))].sort();
    const window = new Set(sourceIds.slice(sourceOffset, sourceOffset + 24));
    const nextSourceOffset = sourceOffset + window.size < sourceIds.length ? sourceOffset + window.size : null;
    const pins = new Map<string, ReturnType<typeof pinnedPerformanceEpisode>>();
    const rows: SeriesPerformanceSearchRow[] = [];
    const offset = command.offset ?? 0;
    const pageSize = 12;
    let found = 0;
    const shown: PerformancePresentation[] = [];
    const finish = async (nextOffset: number | null) => {
      const allowed = await currentPresentations(shown);
      return ok({ rows: rows.filter((_, index) => allowed.has(shown[index]!)), nextOffset, sourceOffset, nextSourceOffset });
    };
    for (const { episode, resource, approvals } of authorized) {
      if (!window.has(episode.episodeId)) continue;
      let pending = pins.get(episode.episodeId);
      if (!pending) {
        pending = pinnedPerformanceEpisode(episode);
        pins.set(episode.episodeId, pending);
      }
      const verified = await pending;
      for (const approved of approvals) {
        const { approval, range, hash } = approved;
        const baseRow = { sourceEpisodeId: episode.episodeId, episodeLabel: episode.label, projectId: episode.projectId,
          resourceRecordId: resource.id, sourceRecordedAt: resource.sourcePin!.projectUpdatedAt, story: episode.story,
          scope: approval.scope.kind === 'series' ? 'series' as const : 'work' as const,
          ...(range.usage === 'counterexample' && { performanceUsage: 'counterexample' as const }) };
        const labels = [episode.label];
        const dialogueTerms = new Set<string>();
        let status: SeriesPerformanceSearchRow['status'] = verified.status;
        let source: SeriesPerformanceSearchRow['source'];
        if (verified.status === 'verified' && 'project' in verified) {
          const { project } = verified;
          const shot = project.shots.find(item => item.id === range.shotId);
          const layer = shot?.layers.find(item => item.id === range.layerId);
          const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
          const actor = project.characters.find(item => item.id === actorId);
          const action = actor?.actions?.find(item => item.id === resource.resourceId);
          if (!shot || !layer || !actor || !action ||
              resourceEvidence(project, resource).status !== 'verified' || performanceEvidence(project, resource, range) !== hash) status = 'stale';
          else {
            const identities = matchingCharacterBindings(inSeries.bindings, episode.episodeId, actor.id, layer.id)
              .map(({ identityId, label }) => ({ identityId, label }));
            labels.push(shot.name, layer.name, actor.name, action.name, ...identities.map(item => item.label));
            const { shotId, layerId, eventId, startMs, endMs } = range;
            source = { currentSavedAt: project.updatedAt, shotName: shot.name, layerName: layer.name, actorName: actor.name, characterId: actor.id,
              actionName: action.name, identities, startMs, endMs,
              ...((range.usage === 'example' || approval.allowCounterexampleBorrow) && { borrowOccurrence: {
                sourceEpisodeId: episode.episodeId, resourceRecordId: resource.id, shotId, layerId, eventId, startMs, endMs,
                ...(range.usage === 'counterexample' && { performanceUsage: 'counterexample' as const }),
                token: savedPerformanceToken(inSeries, target, episode, resource, approved, verified.version) } }),
              expressionEventCount: shot.timelineEvents.filter(event => event.type === 'expression' && event.layerId === layer.id &&
                event.startMs < endMs && event.endMs > startMs).length };
            if (approval.sceneContextHash && approval.sceneContextHash === approvedSceneEvidence(project, shot, verified.version)) {
              // A partially overlapping line has no verified word-to-frame map.
              // Do not disclose its whole text as if all words lay inside the approved interval.
              const lines = shot.dialogues.filter(line => line.startMs >= startMs && line.endMs <= endMs);
              // Match the entire permitted interval independently of the
              // response cap. Reserve a representative for every matched term
              // before filling the page, so a frequent earlier term cannot
              // crowd out the unique later line that made this query match.
              const representatives = new Map<string, number>();
              const matching: number[] = [], pageLimit = 24;
              for (const [index, line] of lines.entries()) {
                const folded = fold(line.text);
                const found = terms.filter(term => folded.includes(term));
                if (!found.length) continue;
                if (matching.length < pageLimit) matching.push(index);
                for (const term of found) {
                  dialogueTerms.add(term);
                  if (!representatives.has(term)) representatives.set(term, index);
                }
              }
              const selected = new Set(representatives.values());
              for (const index of matching) if (selected.size < pageLimit) selected.add(index);
              for (let index = 0; index < lines.length && selected.size < pageLimit; index++) selected.add(index);
              source.dialogueEvidence = [...selected].map(index => {
                const line = lines[index]!;
                return { text: line.text, startMs: line.startMs, endMs: line.endMs };
              });
              if (lines.length > selected.size) source.dialogueEvidenceOmitted = lines.length - selected.size;
              let firstFrame = frameIndexForTimeMs(startMs, project.fps), lastFrame = frameIndexForTimeMs(endMs, project.fps);
              if (frameTimeMs(firstFrame, project.fps) < startMs) firstFrame++;
              if (frameTimeMs(lastFrame, project.fps) >= endMs) lastFrame--;
              source.context = { ...(lastFrame >= firstFrame && { frameWindow: { startFrame: firstFrame, endFrame: lastFrame, fps: project.fps } }), manualCameraAtStart: evaluateManualCamera(shot, startMs),
                authoredAudio: shot.audioClips.filter(clip => clip.startMs < endMs && clip.endMs > startMs).slice(0, 12)
                  .map(clip => ({ clipId: clip.id, name: clip.name, role: clip.role, muted: !!clip.muted || clip.volume === 0 })),
                occurrence: { sourceEpisodeId: episode.episodeId, resourceRecordId: resource.id, shotId, layerId, eventId, startMs, endMs,
                  ...(range.usage === 'counterexample' && { performanceUsage: 'counterexample' as const }),
                  token: savedPerformanceToken(inSeries, target, episode, resource, approved, verified.version) } };
            }
          }
        }
        // A failed occurrence may only contribute the explicitly retained
        // method text, never the old source's purpose, conditions or locators.
        const purpose = status === 'verified' ? range.purpose ?? '' : '';
        const conditions = status === 'verified' ? range.conditions : '';
        const reason = (status === 'verified' ? approval.note :
          range.usage === 'counterexample' && approval.retainCounterexampleEvidence ? approval.note : retainablePerformanceNote(approval)) ?? '';
        if (status !== 'verified' && !reason) continue;
        if (!matches([...labels, purpose, reason, conditions], dialogueTerms)) continue;
        if (found++ < offset) continue;
        if (rows.length >= pageSize) return finish(offset + pageSize);
        shown.push({ seriesId: inSeries.id, work: target, episode, resource,
          ...(source && verified.status === 'verified' && { saved: { root: verified.root, version: verified.version } }) });
        rows.push({ ...baseRow, purpose, reason, conditions, status, ...(source ? { source } : {}) });
      }
    }
    return finish(null);
  }

  // For an exact handoff, present nonempty legacy bytes are not proof of
  // the bytes covered by the historical approval. Ordinary legacy reads
  // retain their established health semantics.
  async function inspectHandoffMedia(root: string, asset: Project['assets'][number] | undefined) {
    if (!asset) return { health: 'missing' as const };
    const health = await inspectGenesisAsset(root, asset);
    return health === 'ready' && !asset.sha256
      ? { health: 'unavailable' as const, reasonCode: 'missing-historical-digest' as const }
      : { health };
  }

  async function prepareFlashback(inSeries: Series, command: Extract<DesktopSeriesCommand,{action:'prepare-flashback'}>, workbench?: WorkbenchPerformanceScope) {
    const selected=command.occurrence;
    const target=inSeries.episodes.find(row=>row.episodeId===command.episodeId);
    const source=inSeries.episodes.find(row=>row.episodeId===selected.sourceEpisodeId);
    if(!target || !source || source.episodeId===target.episodeId || !options.selectFlashback)
      return reject('请选择另一集的已认可旧出场。');
    // The series stores a real path; an opened editor may retain an alias.
    // Use the authorized editor spelling for its importer token/transaction.
    const editorScopeRoot=workbench?.projectRoot ?? target.projectRoot;
    const editor=workbench?matchedEditor(workbench):options.readLiveOpeningSnapshot?.(editorScopeRoot);
    if(!editor || editor.project.id!==target.projectId || editor.openInstanceId==null || editor.dirty)
      return reject('请先打开并保存接收回忆的当前集。');
    const range={seriesId:inSeries.id,resourceRecordId:selected.resourceRecordId,shotId:selected.shotId,
      layerId:selected.layerId,eventId:selected.eventId,startMs:selected.startMs,endMs:selected.endMs};
    const check=async()=>{
      const physicalRoot=await canonicalEditorRoot(editorScopeRoot);
      if(!physicalRoot || !samePath(target.projectRoot,physicalRoot))return undefined;
      const checked=await searchApprovedRange(range,editor.project,target.projectRoot,false,selected.performanceUsage,false,!!command.handoffReference?.recipientRef);
      if(!checked || checked.episodeId!==source.episodeId || checked.project.id!==source.projectId || !checked.presentation.saved) return undefined;
      const current=await latestPerformanceSeries(inSeries.id);
      const record=current?.resources.find(row=>row.id===range.resourceRecordId && row.episodeId===source.episodeId);
      const approved=current && record && historicalScopeUnchanged(current,target,source,checked.presentation.resource) && searchableApprovals(record,target.episodeId,selected.performanceUsage,!!command.handoffReference?.recipientRef).find(row=>
        (row.range.usage !== 'counterexample' || row.approval.allowCounterexampleBorrow && !!command.currentCharacterId && !!command.counterexampleIntent) &&
        row.range.shotId===range.shotId && row.range.layerId===range.layerId && row.range.eventId===range.eventId &&
        row.range.startMs===range.startMs && row.range.endMs===range.endMs &&
        handoffPerformanceToken(current!,target,source,record,row,checked.presentation.saved!.version,command.handoffReference)===selected.token);
      if (command.handoffReference) {
        const ref = command.handoffReference;
        const dependencies = new Set<string>();
        if (!current || !record || !approved || !handoffScope(approved.approval.scope, target.episodeId, !!ref.recipientRef) ||
            JSON.stringify(handoffRefFor(current, checked.project, source, record, target.episodeId, dependencies, !!ref.recipientRef)) !== JSON.stringify(ref)) return undefined;
        const assets = new Map(checked.project.assets.map(asset => [asset.id, asset]));
        // The existing series write tail must stay unchanged throughout all
        // asynchronous media checks, including the importer's final authorize.
        const final = await latestPerformanceSeries(inSeries.id, async () => {
          for (const id of dependencies) if ((await inspectHandoffMedia(checked.root, assets.get(id))).health !== 'ready') return false;
          return checked.presentation.saved!.version === await projectFileVersion(checked.root).catch(() => undefined);
        });
        const finalRecord = final?.resources.find(row => row.id === record.id && row.episodeId === source.episodeId);
        if (!final || !finalRecord || !historicalScopeUnchanged(final, target, source, checked.presentation.resource) ||
            fingerprint(finalRecord) !== fingerprint(record) || fingerprint(final.bindings) !== fingerprint(current.bindings) ||
            JSON.stringify(handoffRefFor(final, checked.project, source, finalRecord, target.episodeId, undefined, !!ref.recipientRef)) !== JSON.stringify(ref)) return undefined;
        const receivers = handoffTargetCharacters(final, editor.project, target.episodeId, ref.identityRef);
        if (receivers.size !== 1 || !command.currentCharacterId || !receivers.has(command.currentCharacterId)) return undefined;
      }
      return approved ? checked : undefined;
    };
    const checked=await check();
    if(!checked)return {ok:false as const,code:'REVISION_CONFLICT' as const,message:'回忆出场、原版或许可已变，请重新查找。'};
    try{
      const recipientOnly = !!command.handoffReference?.recipientRef;
      const projection=buildHistoricalFlashbackSource(checked.project,range,recipientOnly ? '获准动作' : source.label,randomUUID);
      const actor=projection.project.characters[0];
      const action=actor?.actions?.[0];
      const receiver=editor.project.characters.find(row=>row.id===command.currentCharacterId);
      let selection=ProjectResourceImportSelectionSchema.parse({kind:'whole-shot',id:projection.shotId});
      if(command.currentCharacterId){
        if(actor?.mode!=='adaptive-parts' || receiver?.mode!=='adaptive-parts' || !action || !('kind' in action))
          return reject('请选择本集兼容分件角色，只借动作不更换现时造型。');
        const partMap=Object.fromEntries(suggestCharacterMotionMapping(actor,action,receiver).flatMap(row=>{
          const id=receiver.parts.some(part=>part.partId===row.sourcePartId)?row.sourcePartId:row.targetPartId;
          return id?[[row.sourcePartId,id]]:[];
        }));
        const boneMap=Object.fromEntries(suggestCharacterBoneMotionMapping(actor,action,receiver).flatMap(row=>{
          const id=receiver.bones?.some(bone=>bone.id===row.sourceBoneId)?row.sourceBoneId:row.targetBoneId;
          return id?[[row.sourceBoneId,id]]:[];
        }));
        if(action.tracks.some(row=>!partMap[row.partId]) || action.boneTracks?.some(row=>!boneMap[row.boneId]))
          return reject('现时角色有动作部件未匹配，请先在正式角色动作映射中校准。');
        selection=ProjectResourceImportSelectionSchema.parse({kind:'character-action',id:action.id,
          ...(recipientOnly && { motionOnly: true }), actionTarget:{characterId:receiver.id,partMap,boneMap}});
        if (recipientOnly) {
          const closure = collectProjectResourceClosure(projection.project, [selection]);
          if (closure.issues.length || closure.assets.length || closure.animations.length || closure.characters.length ||
              closure.voiceProfiles.length || closure.subtitleStyles.length)
            return reject('该动作仍依赖原件，不能作为仅动作交接。');
        }
      }
      // Mapping above uses real authored semantic names. Only after that,
      // replace presentation labels in the private projection, because the
      // native import owner also publishes its project/action names in receipts.
      const sourceProjection: Project = recipientOnly ? { ...projection.project, name: '获准动作交接',
        characters: projection.project.characters.map(character => character.mode !== 'adaptive-parts' ? character : {
          ...character, name: '来源角色', actions: character.actions?.map(action => ({ ...action, name: '获准动作' })),
          parts: character.parts.map((part, index) => ({ ...part, displayName: '部件 ' + (index + 1) })),
          bones: character.bones?.map((bone, index) => ({ ...bone, name: '骨骼 ' + (index + 1) })),
        }),
        shots: projection.project.shots.map(shot => ({ ...shot, name: '获准片段',
          layers: shot.layers.map(layer => ({ ...layer, name: '来源图层' })),
          timelineMarkers: shot.timelineMarkers?.map((marker, index) => ({ ...marker, name: '来源位置 ' + (index + 1) })) })),
      } : projection.project;
      const result=await options.selectFlashback({projectRoot:editorScopeRoot,project:editor.project,baseRevision:editor.revision,
        openInstanceId:editor.openInstanceId},checked.root,!!command.currentCharacterId,true,undefined,{
          original:checked.project,projection:sourceProjection,selection,occurrence:range,authorize:async()=>!!await check()});
      if(!result.ok || result.status!=='selected')return reject('回忆来源暂不可用。');
      if (recipientOnly) return ok({ sourceToken: result.sourceToken, selection, shotId: projection.shotId,
        sourceRange: projection.sourceRange, durationMs: projection.durationMs, note: '仅借获准动作，不转交原件或私人说明。',
        items: result.items.map(({ id, kind, supported }) => ({ id, kind, supported })) });
      return ok({sourceToken:result.sourceToken,selection,shotId:projection.shotId,sourceEpisode:source.label,
        sourceSkinName:projection.sourceSkinName,sourceRange:projection.sourceRange,durationMs:projection.durationMs,
        note:selected.performanceUsage === 'counterexample' ? '仅为明确新用途“' + command.counterexampleIntent + '”借反例区间，原否决状态不变。' : command.currentCharacterId?'仅借获准的动作片段，当前造型和已有镜头不变；可将新动作用于新镜。':
          '从已认可片段独立复制旧造型和动作。原集机位、其他演员及声音不导入；在新镜录音、调整停顿。',items:result.items});
    }catch(error){return reject(command.handoffReference?.recipientRef ? '仅动作交接来源暂不可用。' : error instanceof Error?error.message:'回忆来源暂不可用。');}
  }

  async function observePerformance(inSeries: Series, command: Extract<DesktopSeriesCommand, { action: 'observe-performance' }>,
    workbench?: WorkbenchPerformanceScope): Promise<DesktopAutomationResult> {
    const selected = command.occurrence;
    const seriesId = inSeries.id;
    if (command.frameWindow && !options.frameObservation?.readSavedFrameWindow)
      return { ok: false, code: 'UNAVAILABLE', message: '当前观察服务不支持获准连续画格；仍可逐帧核对。' };
    if (command.timeMs < selected.startMs || command.timeMs >= selected.endMs)
      return reject('请选择保存片段范围内的时刻。');
    const target = inSeries.episodes.find(item => item.episodeId === command.episodeId);
    const episode = inSeries.episodes.find(item => item.episodeId === selected.sourceEpisodeId);
    if (!target || !episode || (await verify(target)).status !== 'verified')
      return { ok: false, code: 'REVISION_CONFLICT', message: '已关联分集或保存来源已变化，请重新查找。' };
    const matchSavedApproval = async (project: Project, root: string) => {
      if (workbench && !matchedEditor(workbench)) return false;
      const version = await projectFileVersion(root).catch(() => undefined);
      const shot = project.shots.find(row => row.id === selected.shotId);
      if (!version || !shot || !await verifySavedAssemblyMedia(project, root, selected.shotId)) return false;
      // Read the latest authority after the media check. Workbench still reads
      // can wait; previous approval must not outlive an intervening withdrawal.
      const current = await latestPerformanceSeries(seriesId,
        async () => version === await projectFileVersion(root).catch(() => undefined));
      const currentTarget = current?.episodes.find(item => item.episodeId === target.episodeId);
      const currentSource = current?.episodes.find(item => item.episodeId === episode.episodeId);
      const resource = current?.resources.find(item => item.id === selected.resourceRecordId && item.episodeId === episode.episodeId);
      if (!current || !currentTarget || currentTarget.projectId !== target.projectId || !samePath(currentTarget.projectRoot, target.projectRoot) ||
          !currentSource || currentSource.projectId !== episode.projectId || !samePath(currentSource.projectRoot, root) || !resource ||
          (workbench && !matchedEditor(workbench)) || resourceEvidence(project, resource).status !== 'verified') return false;
      const sceneContextHash = approvedSceneEvidence(project, shot, version);
      return searchableApprovals(resource, currentTarget.episodeId, selected.performanceUsage).some(approved =>
        approved.approval.sceneContextHash === sceneContextHash && samePerformance(approved.range, selected) &&
        performanceEvidence(project, resource, approved.range) === approved.hash &&
        savedPerformanceToken(current, currentTarget, currentSource, resource, approved, version) === selected.token);
    };
    const observed = await observeSaved(episode, { shotId: selected.shotId, timeMs: command.timeMs, jobId: command.jobId,
      ...(command.frameWindow && { frameWindow: { ...command.frameWindow, startMs: selected.startMs, endMs: selected.endMs } }) },
      matchSavedApproval, selected.token);
    if (!observed.ok) return observed;
    if (command.frameWindow) {
      const frames = await options.frameObservation?.readSavedFrameWindow?.(command.jobId);
      const audio = await options.frameObservation?.readSavedSoundtrack?.(command.jobId);
      const current = await pinnedPerformanceEpisode(episode);
      if (current.status !== 'verified' || !await matchSavedApproval(current.project, current.root)) {
        return { ok: false, code: 'REVISION_CONFLICT', message: '表演认可或保存来源已变化，请重新查找。' };
      }
      if (!frames || frames.length !== command.frameWindow.count || frames.some((frame, index) =>
        frame.shotTimeMs !== frameTimeMs(command.frameWindow!.startFrame + index, current.project.fps)))
        return reject('连续画格尚不可用、与获准时间不符或超出单次读取容量，请缩短范围。');
      return ok({ jobId: command.jobId, shotId: selected.shotId, sourceToken: selected.token, fps: current.project.fps,
        frames, audio: audio ?? { status: 'not-rendered', reason: command.frameWindow.sound === 'none'
          ? '后续画格窗口不重复混音。'
          : command.frameWindow.sound === 'approved-range'
            ? '获准整段同期声缺失、超出原读取容量或无法核对，仍可逐窗核对。'
            : '本次仅提供获准的连续画格，不作为有声或原速播放凭证。' } });
    }
    if (!workbench) return observed;
    const png = await options.frameObservation?.readSavedStill?.(command.jobId);
    if (!matchedEditor(workbench)) return { ok: false, code: 'STALE_SESSION', message: '工程已切换，重新打开场记。' };
    const current = await pinnedPerformanceEpisode(episode);
    if (current.status !== 'verified' || !await matchSavedApproval(current.project, current.root)) {
      return { ok: false, code: 'REVISION_CONFLICT', message: '表演认可或保存来源已变化，请重新查找。' };
    }
    if (!png) return reject('保存的画面暂不可用，仍可阅读获准说明。');
    return ok({ png });
  }

  function handoffScope(scope: Approval['scope'], targetId: string | undefined, recipientBound: boolean) {
    return recipientBound ? scope.kind === 'work-motion' && scope.episodeId === targetId : scope.kind === 'series';
  }

  function handoffRecipientRef(series: Series, target: Episode) {
    return fingerprint([series.id, target.episodeId, target.projectId]);
  }

  function handoffRefFor(series: Series, source: Project, owner: Episode, row: Resource, targetEpisodeId?: string,
      dependencies?: Set<string>, recipientBound = false): SeriesPerformanceHandoffRef | undefined {
      const target = recipientBound ? series.episodes.find(episode => episode.episodeId === targetEpisodeId) : undefined;
      if (recipientBound && (!target || target.episodeId === owner.episodeId)) return;
      if (row.kind !== 'character-action' || !row.sourcePin || resourceEvidence(source, row).status !== 'verified' ||
          row.recommendationExclusions?.some(scope => scope.kind === 'series' || scope.kind === 'work' && scope.episodeId === targetEpisodeId)) return;
      const permission = searchableApprovals(row, targetEpisodeId, 'example', recipientBound).find(({ approval, range, hash }) =>
        handoffScope(approval.scope, targetEpisodeId, recipientBound) && range.styleChoice?.motive !== 'constraint' &&
        performanceEvidence(source, row, range, dependencies) === hash)?.approval;
      if (!permission?.performance || !permission.performanceHash) return;
      const { shotId, layerId, eventId, startMs, endMs } = permission.performance;
      const layer = source.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId);
      if (layer?.source.kind !== 'character') return;
      const bindings = matchingCharacterBindings(series.bindings, owner.episodeId, layer.source.characterId, layer.id);
      if (bindings.length !== 1 || !z.uuid().safeParse(row.resourceId).success) return;
      // Deliberately rebuild the packet; paths, free-text notes and asset bytes never enter it.
      return { projectId: source.id, actionId: row.resourceId, shotId, layerId, eventId, startMs, endMs,
        definitionHash: row.sourcePin.definitionHash, performanceHash: permission.performanceHash,
        identityRef: fingerprint(bindings[0]!.identityId), recordRef: fingerprint(row.id),
        ...(target && { recipientRef: handoffRecipientRef(series, target) }) };
  }

  function handoffTargetCharacters(series: Series, project: Project, episodeId: string, identityRef: string) {
    return new Set(series.bindings.filter(row => row.episodeId === episodeId &&
      row.kind === 'character' && fingerprint(row.identityId) === identityRef).flatMap(binding => [
      ...project.characters.filter(row => row.id === binding.objectId).map(row => row.id),
      ...project.shots.flatMap(shot => shot.layers.flatMap(layer =>
        layer.id === binding.objectId && layer.source.kind === 'character' ? [layer.source.characterId] : [])),
    ]));
  }

  async function performanceHandoff(series: Series, command: Extract<DesktopSeriesCommand,
    { action: 'prepare-performance-handoff' | 'preview-performance-handoff' }>) {
    const episode = series.episodes.find(row => row.episodeId === command.episodeId);
    if (!episode) return reject('请选择已关联分集。');
    const active = await pinnedPerformanceEpisode(episode);
    if (active.status !== 'verified') return reject('无法核对当前分集的已保存版本。');
    const seriesRef = fingerprint(series.id);
    if (command.action === 'prepare-performance-handoff') {
      const recipient = command.recipientEpisodeId === undefined ? undefined
        : series.episodes.find(row => row.episodeId === command.recipientEpisodeId && row.episodeId !== episode.episodeId);
      if (command.recipientEpisodeId !== undefined && !recipient) return reject('请选择另一部已关联且明确获准的作品。');
      const rows = command.resourceRecordIds.map(id => {
        const row = series.resources.find(resource => resource.id === id && resource.episodeId === episode.episodeId);
        const prepared = row && handoffRefFor(series, active.project, episode, row, recipient?.episodeId, undefined, !!recipient);
        return { resourceRecordId: id, reference: prepared };
      });
      const references = new Map(rows.flatMap(({ reference }) => reference ? [[JSON.stringify(reference), reference] as const] : []));
      return ok({ packet: references.size ? { version: 1, seriesRef, performances: [...references.values()] } : null,
        blocked: rows.filter(row => !row.reference).map(row => row.resourceRecordId), includesMedia: false, wroteProject: false });
    }
    if (seriesRef !== command.packet.seriesRef) return reject('交接清单不是本系列。');
    const verified = new Map<string, ReturnType<typeof pinnedPerformanceEpisode>>();
    const rows = [];
    const proofs: { index: number; source: Episode; record: Resource; root: string; version: string; ref: SeriesPerformanceHandoffRef; characterId: string }[] = [];
    const checkedMedia = new Map<string, Awaited<ReturnType<typeof inspectHandoffMedia>>>();
    for (const ref of command.packet.performances) {
      if (ref.recipientRef && ref.recipientRef !== handoffRecipientRef(series, episode)) {
        rows.push({ reference: ref, status: 'stale-or-not-approved', reasonCode: 'not-approved' });
        continue;
      }
      const owners = series.episodes.filter(row => row.projectId === ref.projectId);
      const source = owners[0];
      if (!source || owners.length !== 1) { rows.push({ reference: ref, status: source ? 'ambiguous-source' : 'missing-source' }); continue; }
      let check = verified.get(source.episodeId);
      if (!check) verified.set(source.episodeId, check = pinnedPerformanceEpisode(source));
      const sourceProject = await check;
      if (sourceProject.status !== 'verified') { rows.push({ reference: ref, status: 'missing-source' }); continue; }
      const dependencies = new Set<string>();
      const registered = series.resources.filter(row => row.episodeId === source.episodeId && row.resourceId === ref.actionId &&
        fingerprint(row.id) === ref.recordRef);
      const records = registered.filter(row =>
        JSON.stringify(handoffRefFor(series, sourceProject.project, source, row, episode.episodeId, dependencies, !!ref.recipientRef)) === JSON.stringify(ref));
      if (records.length !== 1) {
        const permitted = registered.some(row => searchableApprovals(row, episode.episodeId, 'example', !!ref.recipientRef).some(entry =>
          handoffScope(entry.approval.scope, episode.episodeId, !!ref.recipientRef) && entry.range.styleChoice?.motive !== 'constraint'));
        rows.push({ reference: ref, status: records.length ? 'ambiguous-source' : 'stale-or-not-approved',
          reasonCode: !registered.length ? 'unregistered' : permitted ? 'version-or-identity-mismatch' : 'not-approved' }); continue;
      }
      const targetCharacters = handoffTargetCharacters(series, active.project, episode.episodeId, ref.identityRef);
      if (targetCharacters.size !== 1) {
        rows.push({ reference: ref, status: targetCharacters.size ? 'ambiguous-target' : 'missing-target' });
        continue;
      }
      // Use the same dependencies as the approved selection. Check each at most
      // once per preview, without putting paths or file contents in the packet.
      const mediaIssues = [];
      const assets = new Map(sourceProject.project.assets.map(asset => [asset.id, asset]));
      for (const assetId of dependencies) {
        const key = ref.projectId + '/' + assetId;
        const asset = assets.get(assetId);
        const checked = checkedMedia.get(key) ?? await inspectHandoffMedia(sourceProject.root, asset);
        checkedMedia.set(key, checked);
        if (checked.health !== 'ready') mediaIssues.push({ assetId, ...checked });
      }
      if (mediaIssues.length) {
        const status = mediaIssues.some(item => item.health === 'missing') ? 'missing-media'
          : mediaIssues.some(item => item.health === 'damaged') ? 'damaged-media' : 'unverified-media';
        rows.push({ reference: ref, status, mediaIssues });
        continue;
      }
      const record = records[0]!, characterId = [...targetCharacters][0]!;
      const approved = searchableApprovals(record, episode.episodeId, 'example', !!ref.recipientRef).find(row => handoffScope(row.approval.scope, episode.episodeId, !!ref.recipientRef) &&
        row.approval.performance?.styleChoice?.motive !== 'constraint' && row.hash === ref.performanceHash && samePerformance(row.range, ref));
      const editable = active.project.characters.some(row => row.id === characterId && row.mode === 'adaptive-parts');
      proofs.push({ index: rows.length, source, record, root: sourceProject.root, version: sourceProject.version, ref, characterId });
      rows.push({ reference: ref, status: 'mapping-ready', resourceRecordId: record.id, characterId,
        editableAction: editable && !!approved && source.episodeId !== episode.episodeId,
        ...(approved && !ref.recipientRef && { reason: approved.approval.note, reasonAuthor: approved.range.reasonAuthor, conditions: approved.range.conditions }),
        ...(approved && { borrowOccurrence: { sourceEpisodeId: source.episodeId, resourceRecordId: record.id, shotId: ref.shotId, layerId: ref.layerId,
            eventId: ref.eventId, startMs: ref.startMs, endMs: ref.endMs,
            token: handoffPerformanceToken(series, episode, source, record, approved, sourceProject.version, ref) } }) });
    }
    // A reason or import locator must not outlive a concurrent withdrawal or
    // rebinding while the other media dependencies are being checked.
    const checkedVersions = new Map<string, string | undefined>();
    const final = await latestPerformanceSeries(series.id, async () => {
      await Promise.all([...new Set([active.root, ...proofs.map(proof => proof.root)])].map(async root =>
        checkedVersions.set(root, await projectFileVersion(root).catch(() => undefined))));
      return checkedVersions.get(active.root) === active.version;
    });
    const current = final?.episodes.find(row => row.episodeId === episode.episodeId);
    const safeTarget = current && current.projectId === episode.projectId && samePath(current.projectRoot, active.root);
    for (const proof of proofs) {
      const linked = final?.episodes.find(row => row.episodeId === proof.source.episodeId);
      const record = final?.resources.find(row => row.id === proof.record.id && row.episodeId === proof.source.episodeId);
      const identities = final && handoffTargetCharacters(final, active.project, episode.episodeId, proof.ref.identityRef);
      if (!safeTarget || !linked || linked.projectId !== proof.source.projectId || !samePath(linked.projectRoot, proof.root) ||
          !record || fingerprint(record) !== fingerprint(proof.record) || fingerprint(final?.bindings) !== fingerprint(series.bindings) ||
          identities?.size !== 1 || !identities.has(proof.characterId) || checkedVersions.get(proof.root) !== proof.version)
        rows[proof.index] = { reference: proof.ref, status: 'stale-or-not-approved', reasonCode: 'version-or-identity-mismatch' };
    }
    return ok({ rows, includesMedia: false, wroteProject: false });
  }

  async function query(series: Series, command: Extract<DesktopSeriesCommand, {action: 'query'}>,
    rejectionCandidates?: Map<string, StyleReviewCandidate>, workbench?: WorkbenchPerformanceScope): Promise<DesktopAutomationResult> {
    const current = series.episodes.find(item => item.episodeId === command.episodeId);
    if ((command.episodeId || command.openingShotId) && !current) return reject('The requested episode is not linked.');
    const previous = current ? series.episodes.filter(item => item.episodeId !== current.episodeId && item.story.end <= (command.storyTime ?? current.story.start))
      .sort((a, b) => b.story.end - a.story.end)[0] : undefined;
    const identities = new Set(command.identityIds ?? (current ?
      series.bindings.filter(item => item.episodeId === current.episodeId).map(item => item.identityId) : []));
    const openingResult = current && command.openingShotId ?
      await openingContext(current, previous, command.openingShotId, identities, series, command) : undefined;
    // Without a manually declared identity list, only inject facts for the
    // cast/props/scenes actually bound to this opening, never the whole episode.
    if (command.openingShotId && !command.identityIds && openingResult) {
      const relevantIds = new Set(openingResult.presentIdentityIds);
      for (const identityId of identities) if (!relevantIds.has(identityId)) identities.delete(identityId);
    }
    const byEpisode = new Map(series.episodes.map(item => [item.episodeId, item]));
    const topic = command.topic && canonicalTopic(command.topic);
    const storyTime = command.storyTime ?? (command.openingShotId ? current?.story.start : undefined);
    // A graphic-style declaration is authored evidence, not image recognition
    // or a director pacing/composition preset. Shot scope is restricted to
    // unambiguous actual cast bindings; episode scope to this work; series
    // scope to linked declarations valid at this exact story time.
    const castStyleScope = command.castStyleScope;
    const castStyleSource = openingResult?.castStyleSource;
    const castStyleBindings = new Set(series.bindings.filter(row => row.episodeId === current?.episodeId &&
      identities.has(row.identityId)).map(row => row.identityId));
    const castStyleShot = castStyleSource?.status === 'verified' && openingResult?.report.shotId === command.openingShotId;
    const castStyleEvidence = castStyleScope && castStyleShot && storyTime !== undefined ? [...castStyleBindings].map(identityId => {
      const applicable = (castStyleScope !== 'shot' || openingResult?.presentIdentityIds.includes(identityId)) ?
        series.facts.filter(row => !row.identityReview && row.state.kind === 'story-declaration' &&
          row.context.identityId === identityId && canonicalTopic(row.context.topic) === 'visual-style' &&
          (castStyleScope === 'series' || row.context.episodeId === current?.episodeId) &&
          row.context.story.start <= storyTime && storyTime < row.context.story.end) : [];
      const values = [...new Set(applicable.flatMap(row => row.state.kind === 'story-declaration' ? [row.state.value] : []))];
      // Conflicting style declarations do not rank a candidate.
      return { identityId, status: values.length === 1 ? 'declared' : values.length > 1 ? 'conflicting' : 'unknown',
        ...(values.length === 1 && { value: values[0], factIds: applicable.map(row => row.id).sort() }) };
    }) : [];
    const relevant = series.facts.filter(({ context, identityReview }) =>
      !identityReview && (!command.pairContinuity || context.episodeId === current?.episodeId) && ((!current && !command.identityIds) || identities.has(context.identityId)) &&
      (!topic || canonicalTopic(context.topic) === topic) &&
      (storyTime === undefined || (context.story.start <= storyTime && storyTime < context.story.end))
    ).sort((a, b) => b.context.story.start - a.context.story.start || a.id.localeCompare(b.id));
    const offset = command.offset ?? 0;
    const page = relevant.slice(offset, offset + (command.limit ?? 12));
    const examined = new Map<string, ReturnType<typeof pinnedPerformanceEpisode>>();
    const groups = new Map<string, Fact[]>();
    for (const fact of relevant) {
      const key = peerKey(fact);
      const group = groups.get(key) ?? [];
      group.push(fact);
      groups.set(key, group);
    }
    const verifiedFacts = new Map<string, Promise<EngineeringEvidence>>();
    const verifyFact = (fact: EngineeringFact) => {
      const prior = verifiedFacts.get(fact.id);
      if (prior) return prior;
      const work = (async (): Promise<EngineeringEvidence> => {
        const { context, state } = fact;
        const episode = byEpisode.get(context.episodeId)!;
        let check = examined.get(episode.episodeId);
        // Bound peer verification for this request; do not scan unopened historical projects.
        if (!check && examined.size >= 24) return { status: 'unavailable' };
        if (!check) examined.set(episode.episodeId, check = pinnedPerformanceEpisode(episode));
        const verified = await check;
        if (verified.status !== 'verified') return { status: verified.status };
        const binding = matchingEvidenceBinding(verified.project, series.bindings, context.episodeId, context.identityId, state.evidence);
        const latest = binding && sample(verified.project, binding, state.evidence);
        return JSON.stringify(latest) === JSON.stringify(state.projection)
          ? { status: 'verified', project: verified.project } : { status: 'stale' };
      })();
      verifiedFacts.set(fact.id, work);
      return work;
    };
    // Directly requested evidence takes precedence over off-page peer verification.
    await Promise.all(page.filter(isEngineering).map(verifyFact));
    const facts = [];
    for (const fact of page) {
      const { context, state } = fact;
      const episode = byEpisode.get(context.episodeId)!;
      const left = isEngineering(fact) ? await verifyFact(fact) : undefined;
      const evidenceStatus: EvidenceStatus = left?.status ??
        (state.kind === 'story-declaration' ? 'declared' : 'inferred');
      const conflicts: string[] = [];
      const comparisonIssues: { factId: string; reasons: string[] }[] = [];
      const peers = (groups.get(peerKey(fact)) ?? [])
        .filter(other => other.id !== fact.id && other.context.story.start < context.story.end &&
          context.story.start < other.context.story.end);
      for (const other of peers.slice(0, 24)) {
        if (isEngineering(fact) && isEngineering(other)) {
          const right = await verifyFact(other);
          if (!left?.project || !right.project) {
            comparisonIssues.push({ factId: other.id, reasons: ['unverified-source'] });
            continue;
          }
          const compared = compareProjections(series, { context, project: left.project, ...fact.state },
            { context: other.context, project: right.project, ...other.state });
          if (compared.changes.length) conflicts.push(other.id);
          if (compared.gaps.length) comparisonIssues.push({ factId: other.id, reasons: compared.gaps });
        } else if (state.kind === 'story-declaration' && other.state.kind === 'story-declaration' &&
          state.value !== other.state.value) {
          conflicts.push(other.id);
        }
      }
      facts.push({ ...fact, evidenceStatus, conflicts: conflicts.slice(0, 12), comparisonIssues,
        peerComparisonTruncated: peers.length > 24, projectId: episode.projectId });
    }
    const resources = [];
    const visiblePerformanceRecords = new Map<string, PerformancePresentation>();
    const livePresentations = new Map<string, PerformancePresentation>();
    const retainedPresentations = new Map<string, PerformancePresentation>();
    const remember = (resource: Resource, episode: Episode,
      source?: Awaited<ReturnType<typeof pinnedPerformanceEpisode>>) => {
      const records = source?.status === 'verified' ? livePresentations : retainedPresentations;
      let presentation = records.get(resource.id);
      if (!presentation) {
        presentation = { seriesId: series.id, work: current ?? episode, episode, resource,
          ...(source?.status === 'verified' && { saved: { root: source.root, version: source.version } }) };
        records.set(resource.id, presentation);
      }
      return presentation;
    };
    let resourceNextOffset: number | null = null;
    if (command.resourceStatus || command.resourceRecordId) {
      // Merely claiming the source episode ID in an unscoped CLI query
      // cannot prove that the caller is the director in that open project.
      const ownsMotionReview = (item: Resource) => !!workbench && !!current &&
        workbench.episodeId === current.episodeId && current.episodeId === item.episodeId && !!matchedEditor(workbench);
      const relevantResources = series.resources.filter(item => {
        if ((command.resourceStatus && statusOf(item) !== command.resourceStatus) ||
            (command.resourceRecordId && item.id !== command.resourceRecordId)) return false;
        // A scoped handoff grants only the action. Even an explicit lookup by
        // record ID must not disclose the source name, uses, or private notes.
        return !motionHandoffRestricted(item) || ownsMotionReview(item) ||
          !!current && approvalsOf(item).some(row => matchesRecommendationScope(row.scope, command));
      });
      const pageResources = relevantResources.slice(offset, offset + (command.limit ?? 12));
      if (offset + pageResources.length < relevantResources.length) resourceNextOffset = offset + pageResources.length;
      for (const resource of pageResources) {
        const episode = byEpisode.get(resource.episodeId)!;
        let check = examined.get(episode.episodeId);
        if (!check) examined.set(episode.episodeId, check = pinnedPerformanceEpisode(episode));
        const verified = await check;
        const source = verified.status === 'verified' && resourceEvidence(verified.project, resource);
        const evidenceStatus = source ? source.status : verified.status;
        const actualUses = [];
        for (const use of resource.actualUses ?? []) {
          const targetEpisode = byEpisode.get(use.episodeId);
          if (!targetEpisode) { actualUses.push({ ...use, evidenceStatus: 'unavailable' }); continue; }
          let targetCheck = examined.get(use.episodeId);
          if (!targetCheck && examined.size < 24) examined.set(use.episodeId, targetCheck = pinnedPerformanceEpisode(targetEpisode));
          const target = await targetCheck;
          const actual = verified.status === 'verified' && target?.status === 'verified' &&
            savedActionUse(target.project, verified.project, resource, { episodeId: use.episodeId, shotId: use.shotId, layerId: use.layerId, eventId: use.eventId }, series.id);
          actualUses.push({ ...use, evidenceStatus: target?.status !== 'verified' ? target?.status ?? 'unavailable' :
            verified.status !== 'verified' ? verified.status : actual && actual.definitionHash === use.definitionHash ? 'verified' : 'stale' });
        }
        const verifiedApproval = (row: Approval, pinned: Resource) => verified.status === 'verified' &&
          resourceEvidence(verified.project, pinned).status === 'verified' && (!row.performance ||
            row.performanceHash && performanceEvidence(verified.project, pinned, row.performance) === row.performanceHash);
        const performanceResource = resource.kind === 'character-action';
        const restricted = motionHandoffRestricted(resource);
        const receiving = performanceResource && (restricted
          ? !ownsMotionReview(resource)
          : !!current && current.episodeId !== resource.episodeId);
        const activeApprovals = performanceResource
          ? approvalsOf(resource).filter(row => matchesRecommendationScope(row.scope, command) && verifiedApproval(row, resource)) : [];
        if (receiving && restricted && !activeApprovals.length) continue;
        const displayApproval = <T extends Approval>(row: T, pinned = resource) => {
          if (pinned.kind !== 'character-action') return row;
          const isActive = activeApprovals.includes(row);
          const { finishedEvidence: evidence, ...withoutFinishedEvidence } = row;
          if (receiving) row = withoutFinishedEvidence as T;
          else if (evidence) row = { ...row, finishedEvidenceSource: verified.status === 'verified' &&
            evidence.projectSha256 === savedDeliveryProjectDigest(verified.project) ? 'same-saved-version' : 'old-or-unavailable-version' };
          const range = row.performance;
          const inScope = matchesRecommendationScope(row.scope, command) || (row.scope.kind === 'habit' || row.scope.kind === 'work-motion') && !receiving;
          // A superseded reason can belong to a live review only while the
          // exact range, source version, scope and usage are still approved.
          const reviewable = !('outcome' in row) ? isActive : row.outcome === 'superseded' &&
            fingerprint(pinned.sourcePin ?? null) === fingerprint(resource.sourcePin ?? null) &&
            activeApprovals.some(active => sameScope(active.scope, row.scope) &&
              samePerformance(active.performance, range) && active.performance?.usage === range?.usage &&
              active.performanceHash === row.performanceHash) && verifiedApproval(row, pinned);
          if (inScope && (reviewable || (row.scope.kind === 'habit' || row.scope.kind === 'work-motion') && !receiving && verifiedApproval(row, pinned))) return row;
          const allowedText = inScope && retainablePerformanceNote(row);
          // The receiving episode can see the outcome and any explicitly
          // retained text. Names and the original review belong to the source.
          if (receiving) return {
            ...('outcome' in row && { outcome: row.outcome }),
            ...(allowedText && { note: allowedText, scope: row.scope }),
          };
          const { note, ...record } = row;
          void note;
          if (!range) return record;
          const { comparisonId, purpose, styleChoice, ...review } = range;
          void comparisonId; void purpose;
          return { ...record, ...(allowedText && { note: allowedText }), performance: { ...review, conditions: '',
            ...(styleChoice && { styleChoice: { motive: styleChoice.motive } }) } };
        };
        if (performanceResource) visiblePerformanceRecords.set(resource.id, remember(resource, episode, verified));
        const { comparisonId: _draftComparison, ...position } = resource.selection ?? {};
        void _draftComparison;
        const selectedApprovals = activeApprovals.filter(row => samePerformance(row.performance, resource.selection));
        const published = selectedApprovals.find(row => row.scope.kind === 'work') ?? selectedApprovals[0];
        const scopedApprovals = receiving ? resource.scopedApprovals?.filter(row => activeApprovals.includes(row) ||
          (matchesRecommendationScope(row.scope, command) && retainablePerformanceNote(row))) : resource.scopedApprovals;
        const approval = published ?? activeApprovals[0] ?? (receiving ? undefined : resource.approval) ?? scopedApprovals?.[0];
        const comparisonId = published?.performance?.comparisonId;
        const { id, episodeId, resourceId, kind, sourcePin } = resource;
        // A withdrawn range remains auditable only for its original audience.
        // Saving a different selection must not publish even its source position.
        const visibleSelection = resource.selection && (!receiving || published || resource.approvalHistory?.some(row =>
          matchesRecommendationScope(row.scope, command) && samePerformance(row.performance, resource.selection) &&
          fingerprint(row.sourcePin) === fingerprint(sourcePin ?? null))) ? resource.selection : undefined;
        const pin = sourcePin?.location && (!visibleSelection || sourcePin.location.shotId !== visibleSelection.shotId ||
          sourcePin.location.timeMs < visibleSelection.startMs || sourcePin.location.timeMs >= visibleSelection.endMs)
          ? { projectId: sourcePin.projectId, projectUpdatedAt: sourcePin.projectUpdatedAt, definitionHash: sourcePin.definitionHash } : sourcePin;
        resources.push({ ...(receiving ? { id, episodeId, resourceId, kind, sourcePin: pin } : resource),
          ...(performanceResource && { suitability: published ? reviewedSuitability(published) : '',
            ...(visibleSelection && { selection: { ...position, ...(comparisonId && { comparisonId }) } }) }),
          approval: approval && displayApproval(approval),
          ...(scopedApprovals && { scopedApprovals: scopedApprovals.map(row => displayApproval(row)) }),
          ...(resource.approvalHistory && { approvalHistory: resource.approvalHistory
            .filter(row => !receiving || row.scope.kind !== 'work-motion')
            .map(row => displayApproval(row, { ...resource, sourcePin: row.sourcePin })) }),
          status: statusOf(resource), statusSource: 'explicit-record', projectId: episode.projectId,
          evidenceStatus, name: (!receiving || activeApprovals.length) && source && source.status === 'verified' ? source.resource.name : null,
          actualUses: receiving && !activeApprovals.length ? [] : actualUses,
          useStatus: receiving && !activeApprovals.length ? 'not-recorded' : actualUses.length ? 'recorded-from-native' : resource.status === 'used' ? 'declared-only' : 'not-recorded' });
      }
    }
    type Recommendation = { resourceRecordId: string; resourceId: string; episodeId: string;
      sourceDetails?: { episodeLabel: string; shotName: string; layerName: string; actionName: string };
      sourcePin: NonNullable<Resource['sourcePin']>; approval: Approval; excludedInCurrentWork?: boolean;
      repetition?: SeriesRepetition; echoRef?: SeriesRecommendationEcho; cost?: 'unmeasured'; adjustmentCost?: SeriesRecommendationAdjustmentCost };
    const intent = command.recommendationIntent;
    const usageSources = new Map<string, { resource: Resource; episode: Episode; source: Extract<Awaited<ReturnType<typeof pinnedPerformanceEpisode>>, { status: 'verified' }> }>();
    const usageChecks = new Map<string, { recorded: number; proofs: PerformancePresentation[];
      observations: { proof: PerformancePresentation; use: NonNullable<ReturnType<typeof savedActionUse>> }[] }>();
    // Pin a selected saved target in the existing bounded source pool. GUI
    // unsaved/stale selections keep the historical observations only.
    const targetSelection = intent && command.recommendationTarget;
    const targetEditor = workbench && matchedEditor(workbench);
    let targetCheck: Extract<Awaited<ReturnType<typeof pinnedPerformanceEpisode>>, { status: 'verified' }> | undefined;
    if (targetSelection && current && (!workbench || targetEditor && !targetEditor.dirty)) {
      let check = examined.get(current.episodeId);
      if (!check && examined.size < 24) examined.set(current.episodeId, check = pinnedPerformanceEpisode(current));
      const target = await check;
      if (target?.status === 'verified' && recommendationOccurrence(target.project, targetSelection) &&
          (!workbench || targetEditor && fingerprint(targetEditor.project) === fingerprint(target.project))) targetCheck = target;
    }
    const targetProofs = new Map<string, PerformancePresentation>();
    let recommendationIncomplete = !!intent && !current;
    const recommendations: Recommendation[] = [];
    const counterexamples: Recommendation[] = [];
    const excludedRecommendations: Recommendation[] = [];
    // Style decisions must not depend on the fact/resource display page or whichever saved project was opened first.
    const style = command.recommendResources && current ? command.recommendationStyle : undefined;
    type StyleEvidence = SeriesStyleSuggestion['examples'][number];
    type StyleEvidenceGroup = Map<string, { display: StyleEvidence; version: string; approval: Approval; root: string; fileVersion: string }>;
    const styleGroups = new Map<string, { head: Omit<SeriesStyleSuggestion, 'examples' | 'counterexamples' | 'constraints' | 'reviewToken'>;
      examples: StyleEvidenceGroup; counterexamples: StyleEvidenceGroup; constraints: StyleEvidenceGroup; declared: Set<string> }>();
    const comparable = (text: string) => text.normalize('NFC').trim().replace(/\s+/gu, ' ');
    const styleGroupKey = (purpose: string, conditions: string) => JSON.stringify([comparable(purpose), comparable(conditions)]);
    const styleOccurrence = (episodeId: string, performance: NonNullable<Approval['performance']>) =>
      JSON.stringify([episodeId, performance.shotId, performance.layerId, performance.eventId]);
    const styleEvidence = style ? series.resources.flatMap(resource => !resource.sourcePin || !byEpisode.has(resource.episodeId) ? [] :
      approvalsOf(resource).flatMap(approval => {
        const performance = approval.performance;
        const choice = performance?.styleChoice;
        return approval.scope.kind === 'style' && approval.scope.label === style && performance && choice?.purpose && approval.note ?
          [{ resource, approval, performance, choice, purpose: choice.purpose, reason: approval.note }] : [];
      })).sort((a, b) => (byEpisode.get(a.resource.episodeId)!.productionOrder - byEpisode.get(b.resource.episodeId)!.productionOrder) ||
        a.performance.startMs - b.performance.startMs || a.resource.id.localeCompare(b.resource.id)) : [];
    const styleSources = new Set(styleEvidence.map(({ resource }) => resource.episodeId));
    const styleSourceLimit = 24;
    const styleOverflow = styleSources.size > styleSourceLimit;
    // Never reject or rebuild from an arbitrary subset: an old occurrence from outside that subset could look new later.
    const styleChecked = new Map<string, ReturnType<typeof pinnedPerformanceEpisode>>();
    const styleSourceStatus = new Map<string, Awaited<ReturnType<typeof pinnedPerformanceEpisode>>['status']>();
    if (style && !styleOverflow) {
      for (const { resource, approval, performance, choice, purpose, reason } of styleEvidence) {
        const key = styleGroupKey(purpose, performance.conditions);
        let group = styleGroups.get(key);
        if (!group) {
          group = { head: { status: 'pending-review', style, purpose, conditions: performance.conditions },
            examples: new Map(), counterexamples: new Map(), constraints: new Map(), declared: new Set() };
          styleGroups.set(key, group);
        }
        const occurrence = styleOccurrence(resource.episodeId, performance);
        // An old source coming back online or an excluded record being restored isn't a new choice.
        group.declared.add(occurrence);
        if (resource.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, command))) continue;
        let check = styleChecked.get(resource.episodeId);
        if (!check) {
          check = examined.get(resource.episodeId) ?? pinnedPerformanceEpisode(byEpisode.get(resource.episodeId)!);
          styleChecked.set(resource.episodeId, check);
        }
        const verified = await check;
        styleSourceStatus.set(resource.episodeId, verified.status);
        if (verified.status !== 'verified' || resourceEvidence(verified.project, resource).status !== 'verified' ||
            !approval.performanceHash || approval.performanceHash !== performanceEvidence(verified.project, resource, performance)) continue;
        const bucket = choice.motive === 'constraint' ? 'constraints' : performance.usage === 'counterexample' ? 'counterexamples' : 'examples';
        if (group[bucket].has(occurrence)) continue;
        const display = { resourceRecordId: resource.id, episodeId: resource.episodeId,
          shotId: performance.shotId, reason, reasonAuthor: performance.reasonAuthor,
          ...(choice.exception ? { exception: choice.exception } : {}) };
        remember(resource, byEpisode.get(resource.episodeId)!, verified);
        const version = fingerprint([occurrence, display, approval.director,
          approval.performanceHash, resource.sourcePin?.definitionHash, performance.startMs, performance.endMs]);
        group[bucket].set(occurrence, { display: { ...display, evidenceVersion: version }, approval, root: verified.root,
          fileVersion: verified.version, version });
      }
      // A withdrawn/superseded saved choice predates the rejection too. It is
      // never shown as active evidence and cannot become new by re-approval.
      for (const resource of series.resources) {
        for (const archived of resource.approvalHistory ?? []) {
          const performance = archived.performance;
          const purpose = performance?.styleChoice?.purpose;
          if (archived.scope.kind !== 'style' || archived.scope.label !== style || !performance || !purpose) continue;
          styleGroups.get(styleGroupKey(purpose, performance.conditions))?.declared.add(styleOccurrence(resource.episodeId, performance));
        }
      }
    }
    if (command.recommendResources && current) {
      const limit = command.limit ?? 12;
      const candidates = command.recommendationEcho
        ? series.resources.filter(row => row.id === command.recommendationEcho!.resourceRecordId) : series.resources;
      for (const resource of candidates) {
        if (!intent && recommendations.length >= limit && counterexamples.length >= limit && excludedRecommendations.length >= limit) break;
        const excluded = resource.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, command));
        // Explicit intent ranks reviewed performance examples, not generic
        // definition approval. Preserve legacy browsing and stopped history.
        const approvals = approvalsOf(resource).filter(approval => matchesRecommendationScope(approval.scope, command) &&
          (!intent || excluded || !!approval.performance && approval.performance.styleChoice?.motive !== 'constraint'));
        if (!approvals.length) continue;
        const episode = byEpisode.get(resource.episodeId);
        if (!episode || !resource.sourcePin) { recommendationIncomplete = true; continue; }
        let check = examined.get(episode.episodeId);
        if (!check && examined.size >= 24 && !command.recommendationEcho) { recommendationIncomplete = true; continue; }
        if (!check) examined.set(episode.episodeId, check = styleChecked.get(episode.episodeId) ?? pinnedPerformanceEpisode(episode));
        const verified = await check;
        if (verified.status !== 'verified' || resourceEvidence(verified.project, resource).status !== 'verified') { recommendationIncomplete = true; continue; }
        const excludedInCurrentWork = resource.recommendationExclusions?.some(scope =>
          scope.kind === 'work' && scope.episodeId === command.episodeId);
        // A resource can have the same reviewed selection in several scopes.
        const reviewedSelections = new Map<string, ReturnType<typeof performanceEvidence>>();
        for (const approval of approvals) {
          if (approval.performance) {
            const { shotId, layerId, eventId, startMs, endMs } = approval.performance;
            const key = JSON.stringify([shotId, layerId, eventId, startMs, endMs]);
            if (!reviewedSelections.has(key)) reviewedSelections.set(key,
              performanceEvidence(verified.project, resource, approval.performance));
            if (!approval.performanceHash || approval.performanceHash !== reviewedSelections.get(key)) { recommendationIncomplete = true; continue; }
          }
          // A constrained choice is evidence of context, not a reusable style default.
          if (!excluded && approval.performance?.styleChoice?.motive === 'constraint') continue;
          const list = excluded ? excludedRecommendations :
            approval.performance?.usage === 'counterexample' ? counterexamples : recommendations;
          const ranked = !!intent && list === recommendations;
          if (ranked && (approval.performance?.usage !== 'example' || !approval.performanceHash)) continue;
          const echoRef = ranked && approval.performance ? { resourceRecordId: resource.id,
            version: fingerprint([resource.sourcePin, approval]) } : undefined;
          if (ranked && command.recommendationEcho && (!echoRef || echoRef.version !== command.recommendationEcho.version)) continue;
          if (ranked || list.length < limit) {
            remember(resource, episode, verified);
            const shot = approval.performance && verified.project.shots.find(row => row.id === approval.performance!.shotId);
            const layer = shot && shot.layers.find(row => row.id === approval.performance!.layerId);
            const action = findResource(verified.project, resource);
            if (ranked) {
              usageSources.set(resource.id, { resource, episode, source: verified });
              if (targetCheck) targetProofs.set(resource.id, { seriesId: series.id, work: current, episode, resource,
                saved: { root: targetCheck.root, version: targetCheck.version } });
            }
            list.push({ resourceRecordId: resource.id, resourceId: resource.resourceId,
              episodeId: resource.episodeId, sourcePin: resource.sourcePin, approval: visibleApprovalForWork(approval, resource.episodeId, current.episodeId), excludedInCurrentWork,
              ...(ranked && { cost: 'unmeasured', ...(echoRef && { echoRef }),
                ...(shot && layer && action && { sourceDetails: { episodeLabel: episode.label, shotName: shot.name, layerName: layer.name, actionName: action.name } }) }) });
          }
        }
      }
      // Verify all eligible candidate sources first; recorded consumer projects must not
      // spend their bounded budget at the expense of better later candidate sources.
      for (const { resource, episode, source } of usageSources.values()) {
        const uses = resource.actualUses ?? [];
        const distinct = new Map(uses.map(use => [JSON.stringify([use.episodeId, use.shotId, use.eventId]), use]));
        const proofs: PerformancePresentation[] = [];
        const observations: { proof: PerformancePresentation; use: NonNullable<ReturnType<typeof savedActionUse>> }[] = [];
        for (const use of distinct.values()) {
          const targetEpisode = byEpisode.get(use.episodeId);
          if (!targetEpisode) continue;
          let check = examined.get(use.episodeId);
          if (!check && examined.size < 24) examined.set(use.episodeId, check = pinnedPerformanceEpisode(targetEpisode));
          const target = await check;
          const actual = target?.status === 'verified' && savedActionUse(target.project, source.project, resource,
            { episodeId: use.episodeId, shotId: use.shotId, layerId: use.layerId, eventId: use.eventId }, series.id);
          if (!actual || target?.status !== 'verified' || actual.definitionHash !== use.definitionHash) continue;
          const proof = { seriesId: series.id, work: targetEpisode, episode, resource, saved: { root: target.root, version: target.version } };
          proofs.push(proof);
          observations.push({ proof, use: actual });
        }
        usageChecks.set(resource.id, { recorded: uses.length, proofs, observations });
      }
    }
    const habitRows: { rank: number; usage: 'example' | 'counterexample'; verified: boolean; recommendation?: Recommendation }[] = [];
    if (command.habitKey && current && command.openingShotId && storyTime !== undefined && openingResult?.habitCastVerified && openingResult.report.currentSource &&
        openingResult.report.shotId === command.openingShotId) {
      const context = { episodeId: current.episodeId, projectId: current.projectId, shotId: command.openingShotId, storyTime,
        identityIds: new Set(openingResult.habitIdentityIds) };
      for (const resource of series.resources) for (const approval of approvalsOf(resource)) {
        if (approval.scope.kind !== 'habit' || approval.scope.key !== command.habitKey || !approval.performance) continue;
        const rank = habitScopeRank(approval.scope, context);
        if (!rank) continue;
        if (resource.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, command))) continue;
        const row = { rank, usage: approval.performance.usage, verified: false } as typeof habitRows[number];
        habitRows.push(row);
        const episode = byEpisode.get(resource.episodeId);
        if (!episode || !resource.sourcePin) continue;
        let check = examined.get(episode.episodeId);
        if (!check && examined.size < 24) examined.set(episode.episodeId, check = pinnedPerformanceEpisode(episode));
        const saved = await check;
        if (saved?.status !== 'verified' || resourceEvidence(saved.project, resource).status !== 'verified' ||
            !approval.performanceHash || performanceEvidence(saved.project, resource, approval.performance) !== approval.performanceHash) continue;
        if (approval.scope.target.kind === 'character' && !exactHabitActor(saved.project, series.bindings, resource.episodeId, approval.scope.target.identityId, approval.performance)) continue;
        remember(resource, episode, saved);
        row.verified = true;
        const sourceShot = saved.project.shots.find(shot => shot.id === approval.performance?.shotId);
        const sourceLayer = sourceShot?.layers.find(layer => layer.id === approval.performance?.layerId);
        const action = findResource(saved.project, resource) as { name?: string } | undefined;
        row.recommendation = { resourceRecordId: resource.id, resourceId: resource.resourceId, episodeId: resource.episodeId,
          sourcePin: resource.sourcePin, approval: visibleApprovalForWork(approval, resource.episodeId, current.episodeId), sourceDetails: { episodeLabel: episode.label,
            shotName: sourceShot?.name ?? approval.performance.shotId, layerName: sourceLayer?.name ?? approval.performance.layerId,
            actionName: action?.name ?? resource.resourceId } };
      }
    }
    const retainedMethods: SeriesRetainedMethod[] = [];
    let retainedNextOffset: number | null = null;
    if (command.recommendResources && current) {
      // Scope and explicit retention belong to the director's approved text. Old media access is never inferred from that text.
      const checked = new Map<string, ReturnType<typeof pinnedPerformanceEpisode>>();
      const selected = new Set<string>();
      const limit = command.limit ?? 12;
      const retainedOffset = command.retainedOffset ?? offset;
      let eligible = 0;
      records: for (const resource of series.resources) {
        const episode = byEpisode.get(resource.episodeId);
        if (!episode) continue;
        const history = (resource.approvalHistory ?? []).filter(row => row.outcome !== 'superseded').reverse();
        for (const row of [...approvalsOf(resource), ...history]) {
          const text = retainablePerformanceNote(row);
          if (!text || !row.performance || !matchesRecommendationScope(row.scope, command)) continue;
          const methodKey = fingerprint([resource.id, row.scope, text]);
          if (selected.has(methodKey)) continue;
          selected.add(methodKey);
          if (eligible++ < retainedOffset) continue;
          if (retainedMethods.length >= limit) {
            retainedNextOffset = retainedOffset + retainedMethods.length;
            break records;
          }
          let sourceEvidence: SeriesRetainedMethod['sourceEvidence'];
          if ('outcome' in row) sourceEvidence = row.outcome === 'withdrawn' ? 'withdrawn' : 'stale';
          else if (resource.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, command))) sourceEvidence = 'excluded';
          else {
            let saved = checked.get(resource.episodeId);
            if (!saved && checked.size < 24) {
              saved = styleChecked.get(resource.episodeId) ?? examined.get(resource.episodeId) ?? pinnedPerformanceEpisode(episode);
              checked.set(resource.episodeId, saved);
            }
            const source = await saved;
            if (source?.status === 'verified') remember(resource, episode, source);
            sourceEvidence = !source ? 'not-checked' : source.status !== 'verified' ? source.status :
              resourceEvidence(source.project, resource).status !== 'verified' || !row.performanceHash ||
              performanceEvidence(source.project, resource, row.performance) !== row.performanceHash ? 'stale' : 'verified';
          }
          remember(resource, episode);
          retainedMethods.push({ resourceRecordId: resource.id, sourceEpisodeId: resource.episodeId, scope: row.scope,
            text, sourceEvidence, ...(command.includeMethodReferences && { methodRef: methodKey }) });
        }
      }
    }
    const historicalStyleDecisions = style ? series.styleDecisions?.filter(row => row.episodeId === current?.episodeId && row.style === style) ?? [] : [];
    // A retained reason is authorized independently of the live source. Pin
    // every historical record before the common read-publication barrier, even
    // if its retained text is outside the ordinary recommendation page.
    const historicalResourceIds = new Set(historicalStyleDecisions.flatMap(decision =>
      [...decision.examples, ...decision.counterexamples, ...decision.constraints].map(row => row.resourceRecordId)));
    const historyResources = new Map(series.resources.filter(resource => historicalResourceIds.has(resource.id)).map(resource => [resource.id, resource]));
    for (const resource of historyResources.values()) {
      const episode = byEpisode.get(resource.episodeId);
      if (episode) remember(resource, episode);
    }
    // Rejection reconstruction already runs in the write queue. For a read, publish
    // only proofs that still match after all saved-source and retained-text reads.
    const presentationProofs = [...livePresentations.values(), ...retainedPresentations.values(), ...[...usageChecks.values()].flatMap(row => row.proofs), ...targetProofs.values()];
    const valid = rejectionCandidates ? undefined : await currentPresentations(presentationProofs);
    const live = ({ resourceRecordId }: { resourceRecordId: string }) =>
      !valid || valid.has(livePresentations.get(resourceRecordId)!);
    if (valid) {
      for (const group of styleGroups.values()) {
        for (const bucket of [group.examples, group.counterexamples, group.constraints]) {
          for (const [occurrence, row] of bucket) {
            if (!live(row.display)) bucket.delete(occurrence);
          }
        }
      }
    }
    const visibleResources = valid ? resources.filter(row =>
      !visiblePerformanceRecords.has(row.id) || valid.has(visiblePerformanceRecords.get(row.id)!)) : resources;
    const visibleMethods = (valid ? retainedMethods.filter(row => valid.has(retainedPresentations.get(row.resourceRecordId)!)) : retainedMethods)
      .map(row => row.sourceEvidence === 'verified' && !live(row) ? { ...row, sourceEvidence: 'stale' as const } : row);
    type StyleBucket = 'examples' | 'counterexamples' | 'constraints';
    function historicalDecisionView(decision: SeriesStyleDecision, currentReviewToken?: string): SeriesStyleDecisionView {
      const group = styleGroups.get(styleGroupKey(decision.purpose, decision.conditions));
      const projectEvidence = (row: StyleEvidence, bucket: StyleBucket): SeriesStyleHistoryEvidence => {
        const resource = historyResources.get(row.resourceRecordId);
        const currentRecord = resource?.episodeId === row.episodeId && (!valid || valid.has(retainedPresentations.get(row.resourceRecordId)!));
        if (!resource || !currentRecord) return { evidenceStatus: 'unavailable' };
        const matchingApproval = (approval: Approval) => {
          const performance = approval.performance;
          const actualBucket = performance?.styleChoice?.motive === 'constraint' ? 'constraints' :
            performance?.usage === 'counterexample' ? 'counterexamples' : 'examples';
          return approval.scope.kind === 'style' && approval.scope.label === decision.style && actualBucket === bucket && !!performance &&
            performance.shotId === row.shotId && approval.note === row.reason && performance.reasonAuthor === row.reasonAuthor &&
            performance.styleChoice?.exception === row.exception && !!performance.styleChoice?.purpose &&
            styleGroupKey(performance.styleChoice.purpose, performance.conditions) === styleGroupKey(decision.purpose, decision.conditions);
        };
        const active = approvalsOf(resource).filter(matchingApproval);
        const archived = resource.approvalHistory?.filter(matchingApproval) ?? [];
        const liveEvidence = [...(group?.[bucket].values() ?? [])].find(entry =>
          entry.display.resourceRecordId === row.resourceRecordId && entry.display.episodeId === row.episodeId &&
          entry.display.shotId === row.shotId && entry.display.reason === row.reason && entry.display.reasonAuthor === row.reasonAuthor &&
          entry.display.exception === row.exception && (row.evidenceVersion ? entry.version === row.evidenceVersion : currentReviewToken === decision.reviewToken));
        const excluded = resource.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, command));
        if (!excluded && active.length && liveEvidence && live(liveEvidence.display))
          return { ...row, evidenceStatus: 'verified' };
        const retained = [...active, ...archived.filter(approval => approval.outcome !== 'superseded')].some(approval => bucket === 'counterexamples' ? approval.retainCounterexampleEvidence :
          bucket === 'examples' && retainablePerformanceNote(approval) === row.reason);
        const sourceStatus = styleSourceStatus.get(resource.episodeId);
        const evidenceStatus = excluded ? 'excluded' : archived.some(approval => approval.outcome === 'withdrawn') && !active.length ? 'withdrawn' :
          !active.length ? 'stale' : sourceStatus === 'unavailable' || sourceStatus === 'mismatched' ? 'unavailable' :
          styleOverflow || !sourceStatus || !row.evidenceVersion && currentReviewToken !== decision.reviewToken ? 'not-checked' : 'stale';
        // Never send original actor/shot/episode locators or attribution from
        // a no-longer-authorized review. Explicitly retained prose remains text only.
        return { evidenceStatus, ...(retained && { reason: row.reason }) };
      };
      const { purpose, conditions, examples, counterexamples, constraints, habit, hadHabit, ...ownDecision } = decision;
      const visible = { examples: examples.map(row => projectEvidence(row, 'examples')),
        counterexamples: counterexamples.map(row => projectEvidence(row, 'counterexamples')),
        constraints: constraints.map(row => projectEvidence(row, 'constraints')) };
      const visibleHabit = habit && decisionHabitStatus(series, decision) === 'recorded' &&
        visible.examples.some(row => row.evidenceStatus === 'verified' && row.resourceRecordId === habit.resourceRecordId)
        ? { resourceRecordId: habit.resourceRecordId, scope: habit.scope } : undefined;
      return { ...ownDecision, ...visible, hadHabit: !!habit || !!hadHabit, ...(visibleHabit && { habit: visibleHabit }), ...([...visible.examples, ...visible.counterexamples, ...visible.constraints]
        .some(row => row.evidenceStatus === 'verified') && { purpose, conditions }) };
    }
    const rejections = new Map(series.styleRejections?.map(({ key, witnesses }) => [key, new Set(witnesses)]));
    const styleSuggestions = [...styleGroups.keys()].sort().flatMap(groupKey => {
      const { head, examples, counterexamples, constraints, declared } = styleGroups.get(groupKey)!;
      const independent = [...examples].filter(([occurrence]) =>
        !counterexamples.has(occurrence) && !constraints.has(occurrence));
      if (independent.length < 2 || !current) return [];
      const key = fingerprint([current.episodeId, head.style, groupKey]);
      const positives = independent.map(([occurrence]) => fingerprint(occurrence)).sort();
      const denied = rejections.get(key);
      if (denied && positives.every(witness => denied.has(witness))) return [];
      // Bind the displayed order too: a changed source order can change which 12 rows were reviewed.
      const positiveVersions = independent.map(([, evidence]) => evidence.version);
      const negativeVersions = [...counterexamples.values()].map(evidence => evidence.version);
      const restrictedVersions = [...constraints.values()].map(evidence => evidence.version);
      const witnesses = [...declared].map(fingerprint).sort();
      const reviewToken = fingerprint([series.id, key, head.purpose, head.conditions,
        positiveVersions, negativeVersions, restrictedVersions, witnesses]);
      // Retain every reviewed occurrence: removing a conflicting constraint or
      // reclassifying an old example does not create a new independent choice.
      const disposition = series.styleDecisions?.find(row => row.key === key && row.episodeId === current.episodeId);
      const suggestion: SeriesStyleSuggestion = { ...head, reviewToken, examples: independent.slice(0, 12).map(([, evidence]) => evidence.display),
        counterexamples: [...counterexamples.values()].slice(0, 12).map(evidence => evidence.display),
        constraints: [...constraints.values()].slice(0, 12).map(evidence => evidence.display),
        ...(disposition && { disposition: historicalDecisionView(disposition, reviewToken), dispositionHash: fingerprint(disposition) }) };
      rejectionCandidates?.set(reviewToken, { key, witnesses, suggestion, representatives: new Map(independent.slice(0, 12)
        .map(([, row]) => [row.display.resourceRecordId, { approval: row.approval, root: row.root, version: row.fileVersion }])),
        sources: [...independent.map(([, row]) => row), ...counterexamples.values(), ...constraints.values()]
          .map(row => ({ episodeId: row.display.episodeId, root: row.root, version: row.fileVersion })) });
      return [suggestion];
    }).slice(0, command.limit ?? 12);
    const opening = openingResult?.report;
    // The opening actor binding is part of the recommendation context, not
    // just the saved source. Recheck after the source reads.
    let finalHabitSources: Set<PerformancePresentation> | undefined;
    let finalRecommendationSources = valid;
    let laterPresentationChecked = false;
    const habitContextCurrent = command.habitKey && current && command.openingShotId &&
        openingResult?.habitCastVerified && opening?.shotId === command.openingShotId
      ? await latestPerformanceSeries(series.id, async () => {
        const checked = await pinnedPerformanceEpisode(current);
        if (checked.status !== 'verified' || checked.version !== opening.habitOpeningVersion ||
            checked.root !== openingResult.habitOpeningRoot) return false;
        const liveOpening = command.openingSession;
        if (!liveOpening && opening.habitOpeningDigest !== fingerprint(checked.project)) return false;
        // Last awaited barrier checks the target file version and every
        // source version together. Read the live revision only afterwards.
        const [sources, targetVersion] = await Promise.all([
          currentPresentations([...presentationProofs, ...habitRows.flatMap(row => {
            const presentation = row.recommendation && livePresentations.get(row.recommendation.resourceRecordId);
            return presentation ? [presentation] : [];
          })]),
          realpath(current.projectRoot).then(root => root === checked.root ? projectFileVersion(root) : undefined).catch(() => undefined),
        ]);
        if (!rejectionCandidates) { finalRecommendationSources = sources; laterPresentationChecked = true; }
        if (!targetVersion || targetVersion !== checked.version) return false;
        finalHabitSources = sources;
        if (liveOpening) {
          const editor = options.readLiveOpeningSnapshot?.(checked.root);
          if (!editor || editor.project.id !== liveOpening.projectId || editor.revision !== liveOpening.expectedRevision ||
              editor.openInstanceId !== liveOpening.instanceId) return false;
        }
        return true;
      }).then(latest => !!latest && fingerprint(latest.bindings) === fingerprint(series.bindings) &&
        fingerprint(latest.resources) === fingerprint(series.resources) && fingerprint(latest.episodes) === fingerprint(series.episodes)) : false;
    const habit = command.habitKey ? resolveHabitPrecedence((habitContextCurrent ? habitRows : []).map(row => ({
      ...row, verified: row.verified && !!row.recommendation && !!finalHabitSources?.has(livePresentations.get(row.recommendation.resourceRecordId)!),
    }))) : undefined;
    // Combined habit reads have a later barrier. Do not surface observations
    // verified only before that await. A failed later check leaves cost unknown.
    const habitBarrierNeeded = !!(command.habitKey && current && command.openingShotId &&
      openingResult?.habitCastVerified && opening?.shotId === command.openingShotId);
    if (habitBarrierNeeded && !laterPresentationChecked && !rejectionCandidates)
      finalRecommendationSources = await currentPresentations(presentationProofs);
    // All combined branches (including already-built style history and
    // retained private text) share the last presentation barrier. Do not
    // return a stale partial result if any initially authorized proof is lost.
    if (valid && finalRecommendationSources && [...valid].some(row => !finalRecommendationSources!.has(row)))
      return { ok: false, code: 'REVISION_CONFLICT', message: 'Recommendation evidence changed; query again.' };
    const currentRecommendation = ({ resourceRecordId }: { resourceRecordId: string }) =>
      !finalRecommendationSources || finalRecommendationSources.has(livePresentations.get(resourceRecordId)!);
    const visibleRecommendations = recommendations.filter(intent ? currentRecommendation : live);
    const rankedRecommendations = intent ? visibleRecommendations.map(row => {
      const checked = usageChecks.get(row.resourceRecordId)!;
      const verifiedCount = checked.proofs.filter(proof => !finalRecommendationSources || finalRecommendationSources.has(proof)).length;
      // Receipt coverage is not a scan of all historical films. Zero checked
      // uses is never evidence that the action has never been used.
      const status = !checked.recorded ? 'not-recorded' as const :
        verifiedCount === checked.recorded && checked.recorded < 64 ? 'recorded-checked' as const : 'partial' as const;
      const from = usageSources.get(row.resourceRecordId);
      const span = row.approval.performance;
      const occurrence = from && span && recommendationOccurrence(from.source.project, span);
      const observed = checked.observations.filter(sample => !finalRecommendationSources || finalRecommendationSources.has(sample.proof));
      // Whole saved action occurrences, not the selected subrange's edit time.
      // Count only actual current use proofs, and leave missing evidence unknown.
      const adjustmentCost: SeriesRecommendationAdjustmentCost = {
        observed: occurrence && observed.length ? {
          status: status === 'recorded-checked' ? 'measured' : 'partial',
          sampleCount: observed.length,
          changedDuration: observed.filter(({ use }) => use.endMs - use.startMs !== occurrence.event.endMs - occurrence.event.startMs).length,
          changedPlayback: observed.filter(({ use }) => fingerprint(use.playback) !== fingerprint(occurrencePlayback(occurrence.event))).length,
          ...observed.some(({ use }) => 'adaptation' in use && !!use.adaptation) && {
            modifiedBorrow: observed.filter(({ use }) => 'adaptation' in use && use.adaptation === 'modified').length,
            asImportedBorrow: observed.filter(({ use }) => 'adaptation' in use && use.adaptation === 'as-imported').length,
          },
          borrowEvidenceUnknown: observed.filter(({ use }) => !('adaptation' in use) || !use.adaptation).length,
        } : { status: 'unknown' },
        estimate: from && span && targetCheck && targetSelection && (!finalRecommendationSources || finalRecommendationSources.has(targetProofs.get(row.resourceRecordId)!)) &&
          (!workbench || matchedEditor(workbench) && !matchedEditor(workbench)?.dirty)
            ? recommendAdjustment(from.source.project, span, targetCheck.project, targetSelection) : { status: 'unknown' },
        elapsed: 'unknown',
      };
      return { ...row, adjustmentCost, usageEvidence: { scope: 'action-resource' as const, verifiedCount, status } };
    }) : [];
    if (intent && visibleRecommendations.length !== recommendations.length) recommendationIncomplete = true;
    const scopeRank = (row: Recommendation) => row.approval.scope.kind === 'work' ? 2 : row.approval.scope.kind === 'style' ? 1 : 0;
    const scopeOrder = (a: Recommendation, b: Recommendation) => scopeRank(b) - scopeRank(a);
    const sourceOrder = (a: Recommendation, b: Recommendation) => a.resourceRecordId.localeCompare(b.resourceRecordId) ||
      (a.echoRef?.version ?? '').localeCompare(b.echoRef?.version ?? '');
    const known = (row: typeof rankedRecommendations[number]) => row.usageEvidence.status === 'recorded-checked';
    const stableOrder = (a: typeof rankedRecommendations[number], b: typeof rankedRecommendations[number]) =>
      b.usageEvidence.verifiedCount - a.usageEvidence.verifiedCount || Number(known(b)) - Number(known(a));
    const exploreOrder = (a: typeof rankedRecommendations[number], b: typeof rankedRecommendations[number]) =>
      Number(known(b)) - Number(known(a)) || (known(a) && known(b) ? a.usageEvidence.verifiedCount - b.usageEvidence.verifiedCount : 0);
    const adjustmentOrder = (a: typeof rankedRecommendations[number], b: typeof rankedRecommendations[number]) => {
      const estimateA = a.adjustmentCost.estimate, estimateB = b.adjustmentCost.estimate;
      return estimateA.status === 'estimated' && estimateB.status === 'estimated'
        ? estimateA.stepCount - estimateB.stepCount : Number(estimateB.status === 'estimated') - Number(estimateA.status === 'estimated');
    };
    rankedRecommendations.sort((a, b) => {
      if (intent === 'least-adjustment') return adjustmentOrder(a, b) || scopeOrder(a, b) || stableOrder(a, b) || sourceOrder(a, b);
      const preference = intent === 'stable' ? stableOrder(a, b) || scopeOrder(a, b) :
        intent === 'explore' ? exploreOrder(a, b) || scopeOrder(a, b) : scopeOrder(a, b) || stableOrder(a, b);
      return preference || adjustmentOrder(a, b) || sourceOrder(a, b);
    });
    // The same reviewed range can be approved in several scopes. Keep only
    // one recommendation for that range (the closest approved scope wins).
    const ranked = new Map<string, typeof rankedRecommendations[number]>();
    for (const row of rankedRecommendations) {
      const span = row.approval.performance;
      const key = JSON.stringify([row.resourceRecordId, span?.shotId, span?.layerId, span?.eventId, span?.startMs, span?.endMs]);
      if (!ranked.has(key)) ranked.set(key, row);
    }
    const rankedRows = [...ranked.values()];
    const balancedRows = intent === 'balanced' ? [2, 1, 0].flatMap(rank => {
      const scoped = rankedRows.filter(row => scopeRank(row) === rank);
      const measured = scoped.filter(known);
      const mixed: typeof scoped = [];
      // Within the same explicitly approved scope alternate familiar and
      // lesser-used checked receipts. Unknown coverage stays separate.
      while (measured.length) {
        mixed.push(measured.shift()!);
        if (measured.length) mixed.push(measured.pop()!);
      }
      return [...mixed, ...scoped.filter(row => !known(row))];
    }) : rankedRows;
    // Use only checked ranges, after choosing the closest applicable scope.
    const localChoices = series.repetitionChoices?.filter(row => row.episodeId === current?.episodeId);
    const order = { signature: -1, occasional: 1, 'avoid-repeat': 2 };
    if (localChoices?.length) {
      for (const row of balancedRows) {
        const saved = localChoices.find(choice => choice.resourceRecordId === row.resourceRecordId &&
          choice.version === row.echoRef?.version);
        if (saved) row.repetition = saved.preference;
      }
      if (intent !== 'intentional-echo') balancedRows.sort((a, b) =>
        (intent === 'least-adjustment' ? adjustmentOrder(a, b) : 0) ||
        (a.repetition ? order[a.repetition] : 0) - (b.repetition ? order[b.repetition] : 0));
    }
    const rankedPage = balancedRows.slice(0, command.limit ?? 6);
    const describe = (item: Episode) => ({
      episodeId: item.episodeId, projectId: item.projectId, label: item.label,
      productionOrder: item.productionOrder, story: item.story,
    });
    let storyEvidenceToken: string | undefined;
    let boundIdentityIds: string[] | undefined;
    if (command.storyEvidencePin) {
      // A single scoped declaration/binding snapshot spans the two requested
      // story times. A caller must not mix current and older queries if this
      // metadata changes while the existing query observes saved projects.
      const requested = new Set(command.identityIds!);
      const proof = (entry: Series) => fingerprint({
        episodes: entry.episodes, bindings: entry.bindings.filter(row => requested.has(row.identityId)),
        facts: entry.facts.filter(row => requested.has(row.context.identityId)),
      });
      const captured = proof(series);
      // A combined query can also disclose approved source names or private
      // reasons. Check the declaration and already selected presentation proofs
      // against one final store snapshot and its saved-source versions, rather
      // than relying on the older presentation barrier. No new media is read.
      const habitRoot = habitContextCurrent && current ? openingResult?.habitOpeningRoot : undefined;
      const styleRoot = castStyleSource?.status === 'verified' ? castStyleSource.root : undefined;
      const pairSource = openingResult?.pairSource;
      const pairRoot = pairSource?.status === 'verified' ? pairSource.root : undefined;
      const final = await currentPresentationSnapshot(presentationProofs, [...new Set([habitRoot, styleRoot, pairRoot].filter((root): root is string => !!root))]);
      const latest = final?.latest.series.find(row => row.id === series.id);
      const lostProof = [...(valid ?? []), ...(finalRecommendationSources ?? [])].some(row => !final?.valid.has(row));
      const liveOpening = habitRoot && command.openingSession;
      const editor = liveOpening && habitRoot ? options.readLiveOpeningSnapshot?.(habitRoot) : undefined;
      const staleHabit = habitRoot && (!final?.versions.get(habitRoot) ||
        final.versions.get(habitRoot) !== opening?.habitOpeningVersion ||
        (liveOpening && (!editor || editor.project.id !== liveOpening.projectId || editor.revision !== liveOpening.expectedRevision ||
          editor.openInstanceId !== liveOpening.instanceId)));
      const staleCastStyle = castStyleSource?.status === 'verified' && final?.versions.get(castStyleSource.root) !== castStyleSource.version;
      const stalePair = pairSource?.status === 'verified' && final?.versions.get(pairSource.root) !== pairSource.version;
      if (!latest || proof(latest) !== captured || lostProof || staleHabit || staleCastStyle || stalePair || (habitContextCurrent &&
          (fingerprint(latest.bindings) !== fingerprint(series.bindings) || fingerprint(latest.resources) !== fingerprint(series.resources))) ||
          (style && (fingerprint(latest.styleDecisions ?? []) !== fingerprint(series.styleDecisions ?? []) ||
            fingerprint(latest.styleRejections ?? []) !== fingerprint(series.styleRejections ?? []))))
        return reject('The scoped story or recommendation evidence changed; query again.');
      storyEvidenceToken = captured;
      boundIdentityIds = [...new Set(series.bindings.filter(row => row.episodeId === command.episodeId && requested.has(row.identityId))
        .map(row => row.identityId))];
    }
    // A classified habit is an advisory experience, not a motion handoff.
    // For a different receiving work expose only the explicitly approved
    // category and outcome; never the source shot, raw performance pin,
    // reason/conditions, other recipients or the private record locator.
    function classifiedHint(row: {recommendation?: Recommendation}, yielded: boolean) {
      const recommendation=row.recommendation;
      const scope=recommendation?.approval.scope;
      if (recommendation && current && recommendation.episodeId!==current.episodeId && scope?.kind==='habit' &&
          (scope.target.kind==='genre' || scope.target.kind==='studio')) return {
        kind:scope.target.kind,label:scope.target.label,usage:recommendation.approval.performance?.usage,yielded,
        motionAccess:'not-granted' as const,
      };
    }
    return ok({
      ...(storyEvidenceToken && { storyEvidenceToken, boundIdentityIds }),
      ...(castStyleScope && { castStyle: { scope: castStyleScope, status: castStyleShot ? 'checked' : 'source-unavailable', evidence: castStyleEvidence } }),
      seriesId: series.id, episode: current && describe(current), previousEpisode: previous && describe(previous),
      ...(current ? {} : { episodes: series.episodes.slice(offset, offset + (command.limit ?? 12)).map(describe) }),
      ...(habit && { habit: { key: command.habitKey, status: habitContextCurrent ? habit.status : 'opening-unverified',
        candidates: habit.candidates.filter(row=>!classifiedHint(row,false)).map(row => row.recommendation),
        yielded: habit.lower.filter(row=>!classifiedHint(row,true)).map(row => ({ recommendation: row.recommendation, reason: 'higher-scope' })),
        classifiedHints: [...habit.candidates.flatMap(row=>classifiedHint(row,false) ?? []),
          ...habit.lower.flatMap(row=>classifiedHint(row,true) ?? [])] } }),
      ...(command.pairContinuity && { pairContinuity: openingResult?.report,
        storyFactScope: 'selected-episode-and-story-time', storyFactsSeparateFromShotObservation: true }),
      facts, resources: visibleResources, ...(command.recommendResources ? {
        recommendations: intent ? rankedPage : visibleRecommendations, counterexamples: counterexamples.filter(live),
        ...(intent && { recommendationIntent: intent, recommendationEvidenceStatus: recommendationIncomplete ? 'incomplete' : 'checked-scope',
          ...(command.recommendationEcho && { recommendationEchoStatus: rankedPage.length ? 'selected' : 'unavailable' }) }),
        excludedRecommendations: excludedRecommendations.filter(live), retainedMethods: visibleMethods, retainedNextOffset,
      } : {}),
      ...(style ? { styleSuggestions, styleDecisions: historicalStyleDecisions.map(row => ({ ...historicalDecisionView(row, styleSuggestions.find(item => item.disposition?.key === row.key)?.reviewToken),
        dispositionHash: fingerprint(row), habitRecordStatus: decisionHabitStatus(series, row) })), ...(styleOverflow ? { styleEvidenceStatus: 'source-limit' } : {}) } : {}), ...(!command.pairContinuity && { opening }), resourceNextOffset, nextOffset: offset + page.length < relevant.length ? offset + page.length : null,
    });
  }

  async function openingContext(current: Episode, previous: Episode | undefined, shotId: string, identities: Set<string>, series: Series,
    command: Extract<DesktopSeriesCommand, { action: 'query' }>) {
    let habitIdentityIds: string[] = [];
    let habitCastVerified = false;
    let habitOpeningRoot: string | undefined;
    const styleSource = command.castStyleScope ? await pinnedPerformanceEpisode(current) : undefined;
    const pairSource = command.pairContinuity ? await pinnedPerformanceEpisode(current) : undefined;
    const wrap = (report: Record<string, unknown>, presentIdentityIds: string[] = []) => ({ report, presentIdentityIds, habitIdentityIds, habitCastVerified, habitOpeningRoot, castStyleSource: styleSource, pairSource });
    const saved = pairSource ?? styleSource ?? (command.habitKey ? await pinnedPerformanceEpisode(current) : await verify(current));
    if (saved.status !== 'verified') return wrap({ status: saved.status });
    if (command.habitKey) habitOpeningRoot = saved.root;
    const live = command.openingSession;
    const currentSnapshot = live ? options.readLiveOpeningSnapshot?.(saved.root) : undefined;
    if (live && (!currentSnapshot || live.projectId !== current.projectId || currentSnapshot.project.id !== live.projectId ||
      currentSnapshot.openInstanceId !== live.instanceId || currentSnapshot.revision !== live.expectedRevision)) {
      return wrap({ status: 'stale-live-context' });
    }
    const targetProject = currentSnapshot?.project ?? saved.project;
    const currentSource = currentSnapshot ? { kind: 'live' as const, projectId: targetProject.id, revision: currentSnapshot.revision,
      instanceId: currentSnapshot.openInstanceId, dirty: currentSnapshot.dirty } :
      { kind: 'saved' as const, projectId: targetProject.id, updatedAt: targetProject.updatedAt };
    const index = targetProject.shots.findIndex(item => item.id === shotId);
    if (index < 0) return wrap({ status: 'shot-unavailable', currentSource });
    const shot = targetProject.shots[index]!;
    if (command.pairContinuity) {
      const { timeMs } = command.pairContinuity;
      const requested = command.identityIds!;
      if (timeMs >= shot.durationMs) return wrap({ status: 'shot-time-unavailable', shotId, timeMs });
      const pair = requested.map(identityId => {
        const layers = shot.layers.filter(layer => layer.source.kind === 'character' &&
          matchingLayerBindings(targetProject, series.bindings, current.episodeId, shot, layer)
            .some(binding => binding.identityId === identityId));
        const layer = layers.length === 1 ? layers[0] : undefined;
        // Both identity and occurrence must be unambiguous.
        const confirmed = layer && exactHabitActor(targetProject, series.bindings, current.episodeId,
          identityId, { shotId, layerId: layer.id });
        return { identityId, layerId: confirmed ? layer.id : undefined };
      });
      const report = { shotId, timeMs, storyTime: command.storyTime, currentSource };
      if (pair.some(row => !row.layerId) || pair[0]!.layerId === pair[1]!.layerId)
        return wrap({ ...report, status: 'missing-or-ambiguous-appearance', identities: requested });
      return wrap({ ...report, ...observePairContinuity(targetProject, shot, timeMs,
        pair.map(row => ({ identityId: row.identityId, layerId: row.layerId! }))) }, requested);
    }
    if (command.habitKey) {
      const actorBindings = shot.layers.filter(layer => layer.source.kind === 'character')
        .map(layer => [...new Set(matchingLayerBindings(targetProject, series.bindings, current.episodeId, shot, layer)
          .filter(binding => binding.kind === 'character').map(binding => binding.identityId))]);
      // A duplicated identity across two appearances is still the same actor
      // identity; multiple identities on one appearance are ambiguous.
      habitIdentityIds = [...new Set(actorBindings.flat())];
      habitCastVerified = actorBindings.every(ids => ids.length <= 1) && habitIdentityIds.length <= 32;
    }
    const boundLayer = (episode: Episode, project: Project, input: typeof shot, identityId: string) => {
      const layers = input.layers.flatMap(layer => {
        const binding = matchingLayerBindings(project, series.bindings, episode.episodeId, input, layer)
          .find(row => row.identityId === identityId);
        return binding ? [{ binding, layerId: layer.id }] : [];
      });
      return layers.length === 1 ? layers[0] : undefined;
    };
    const present = new Map([...identities].slice(0, 24).flatMap(identityId => {
      const target = boundLayer(current, targetProject, shot, identityId);
      return target ? [[identityId, target] as const] : [];
    }));
    const presentIdentityIds = [...present.keys()];
    const previousEpisode = index > 0 ? current : previous;
    const reportBase = { shotId, currentSource, ...(command.habitKey && { habitOpeningDigest: fingerprint(targetProject), habitOpeningVersion: 'version' in saved ? saved.version : undefined }), storyTime: command.storyTime ?? current.story.start,
      ...(command.openingGoal ? { goal: command.openingGoal } : {}), intent: command.continuityIntent ?? 'review' };
    if (!previousEpisode) return wrap({ ...reportBase, status: 'no-previous-shot' }, presentIdentityIds);
    const prior = previousEpisode === current ? { status: 'verified' as const, project: targetProject } : await verify(previousEpisode);
    if (prior.status !== 'verified') return wrap({ ...reportBase, status: prior.status, episodeId: previousEpisode.episodeId }, presentIdentityIds);
    const previousShot = previousEpisode === current ? prior.project.shots[index - 1] : prior.project.shots.at(-1);
    if (!previousShot) return wrap({ ...reportBase, status: 'no-previous-shot' }, presentIdentityIds);
    const previousTimeMs = lastValidFrameTime(previousShot.durationMs - 1);
    const priorFrame = evaluateShotAtTime(previousShot, previousTimeMs, prior.project);
    const currentFrame = evaluateShotAtTime(shot, 0, targetProject);
    const previousLayers = new Set<string>(), currentLayers = new Set<string>();
    const observations = [];
    for (const identityId of [...identities].slice(0, 24)) {
      const extract = (episode: Episode, project: Project, input: typeof shot, timeMs: number, frame: EvaluatedShot, isOpening = false) => {
        const target = isOpening ? present.get(identityId) : boundLayer(episode, project, input, identityId);
        if (!target) return null;
        (isOpening ? currentLayers : previousLayers).add(target.layerId);
        const evidence = { shotId: input.id, layerId: target.layerId, timeMs };
        const projection = sample(project, target.binding, evidence, frame);
        return projection ? { project, evidence, projection, context: {
          episodeId: episode.episodeId, identityId, topic: 'pose', story: episode.story,
        } } : null;
      };
      const before = extract(previousEpisode, prior.project, previousShot, previousTimeMs, priorFrame);
      const after = extract(current, targetProject, shot, 0, currentFrame, true);
      if (!before || !after) {
        observations.push({ identityId, status: 'missing-or-ambiguous-appearance-in-shot' });
        continue;
      }
      const comparison = compareProjections(series, before, after);
      const appearance = compareProjections(series, { ...before, context: { ...before.context, topic: 'appearance' } },
        { ...after, context: { ...after.context, topic: 'appearance' } });
      const suggestedEdits = live && command.continuityIntent !== 'intentional-change' ? suggestOpeningEdits({
        current: targetProject, shot, layerId: after.evidence.layerId, session: live,
        previous: before.projection, live: after.projection, changes: comparison.changes,
      }) : [];
      observations.push({
        identityId, status: 'compared',
        previous: { projectId: before.project.id, evidence: before.evidence, projection: before.projection },
        current: { projectId: after.project.id, evidence: after.evidence, projection: after.projection },
        ...comparison, appearance, suggestedEdits,
        ...(comparison.changes.length && command.continuityIntent !== 'intentional-change' ?
          { suggestion: 'Review the cut; intentional changes are allowed. Only apply a selected native edit.' } : {}),
      });
    }
    // A supplied live context is authoritative only while revision and open
    // instance still match after reading prior episodes.
    if (live) {
      const checked = options.readLiveOpeningSnapshot?.(saved.root);
      if (!checked || checked.openInstanceId !== live.instanceId || checked.revision !== live.expectedRevision ||
        checked.project.id !== targetProject.id) return wrap({ status: 'stale-live-context' });
    }
    const historySource = previousEpisode === current ? currentSource :
      { kind: 'saved' as const, projectId: prior.project.id, updatedAt: prior.project.updatedAt };
    const sceneIdentities = (episode: Episode, project: Project, input: typeof shot) => series.bindings
      .filter(binding => binding.kind === 'scene' && binding.episodeId === episode.episodeId &&
        input.layers.some(layer => matchesLayer(project, binding, input, layer)))
      .map(binding => binding.identityId);
    const previousSceneIds = sceneIdentities(previousEpisode, prior.project, previousShot);
    const currentSceneIds = sceneIdentities(current, targetProject, shot);
    const sceneContinuity = previousSceneIds.length !== 1 || currentSceneIds.length !== 1 ? 'unverified'
      : previousSceneIds[0] === currentSceneIds[0] ? 'same-bound-scene' : 'different-bound-scene';
    return wrap({ ...reportBase, status: 'compared', previousEpisodeId: previousEpisode.episodeId,
      previousShotId: previousShot.id, previousTimeMs, historySource, sceneContinuity,
      previousFacts: openingShotFacts(prior.project, previousShot, previousTimeMs, previousLayers, priorFrame),
      currentFacts: openingShotFacts(targetProject, shot, 0, currentLayers, currentFrame), observations }, presentIdentityIds);
  }

  async function manageIdentity(store: Store, series: Series,
    command: Extract<DesktopSeriesCommand, { action: 'identity-list' | 'bind-appearance' | 'preview-identity-split' | 'apply-identity-split' | 'resolve-identity-fact' }>,
    workbench?: WorkbenchPerformanceScope): Promise<DesktopAutomationResult> {
    const episode = series.episodes.find(row => row.episodeId === command.episodeId);
    if (!episode) return reject('请先关联保存的分集。');
    const beforeVersion = await projectFileVersion(episode.projectRoot).catch(() => undefined);
    const verified = await verify(episode);
    const afterVersion = verified.status === 'verified' && await projectFileVersion(verified.root).catch(() => undefined);
    if (verified.status !== 'verified' || beforeVersion !== afterVersion ||
      (command.action !== 'identity-list' && !beforeVersion)) return reject('当前分集文件不可读或正被修改。');
    const { project } = verified;
    const bindings = series.bindings.filter(binding => binding.episodeId === episode.episodeId && binding.kind === 'character');
    const retired = series.facts.flatMap(fact => fact.historicalIdentityLabel
      ? [[fact.context.identityId, { identityId: fact.context.identityId, label: fact.historicalIdentityLabel }] as const] : []);
    const identities = [...new Map([...retired, ...series.bindings.filter(binding => binding.kind === 'character')
      .map(binding => [binding.identityId, { identityId: binding.identityId, label: binding.label }] as const)]).values()];
    if (command.action === 'identity-list') {
      const assemblies = project.characters.map(row => {
        const occurrences = project.shots.flatMap(shot => shot.layers.flatMap(layer =>
          layer.source.kind === 'character' && layer.source.characterId === row.id
            ? [{ shotId: shot.id, shotName: shot.name, layerId: layer.id, layerName: layer.name }] : []));
        return { id: row.id, label: row.name, mode: row.mode, occurrences,
          identityId: bindings.find(binding => binding.objectId === row.id)?.identityId };
      });
      const unresolved = series.facts.filter(fact => fact.context.episodeId === episode.episodeId && fact.identityReview)
        .map(fact => ({ factId: fact.id, topic: fact.context.topic, ...fact.identityReview,
          choices: fact.identityReview!.alternativeIds.map(identityId => {
            const label = fact.identityReview!.labels?.[identityId] ?? identities.find(row => row.identityId === identityId)?.label;
            return { identityId, label, available: bindings.some(binding => binding.identityId === identityId) ||
              (fact.state.kind === 'story-declaration' && !!label) };
          }),
          ...(isEngineering(fact) ? { evidence: fact.state.evidence } : { value: 'value' in fact.state ? fact.state.value : undefined }) }));
      return ok({ assemblies, identities, bindings, unresolved });
    }
    if (command.action === 'resolve-identity-fact') {
      const fact = series.facts.find(row => row.id === command.factId && row.context.episodeId === episode.episodeId);
      if (!fact?.identityReview?.alternativeIds.includes(command.identityId)) return reject('这条记录未等待该身份的明确选择。');
      const assembly = bindings.find(binding => binding.identityId === command.identityId);
      const declaredLabel = fact.identityReview.labels?.[command.identityId] ?? identities.find(row => row.identityId === command.identityId)?.label;
      if (!assembly && (fact.state.kind !== 'story-declaration' || !declaredLabel)) {
        return reject('该身份在本集尚无绑定装配，不能把未核证的观察归到该身份。');
      }
      if (assembly) delete fact.historicalIdentityLabel;
      else fact.historicalIdentityLabel = declaredLabel;
      fact.context.identityId = command.identityId;
      delete fact.identityReview;
      await save(store, workbench);
      return ok({ factId: fact.id, identityId: fact.context.identityId, affectsSavedProjects: false });
    }
    if (command.action === 'bind-appearance') {
      const same = bindings.find(binding => binding.objectId === command.objectId && binding.identityId === command.identityId);
      if (same) return ok({ binding: same, affectsSavedProjects: false });
      const known = series.bindings.find(binding => binding.identityId === command.identityId);
      if (known && known.kind !== 'character') return reject('此系列身份已登记为其他种类。');
      const candidate: Binding = { kind: 'character', episodeId: episode.episodeId, identityId: command.identityId,
        objectId: command.objectId, label: known?.label ?? identities.find(row => row.identityId === command.identityId)?.label ?? command.label };
      if (!bindingExists(project, candidate)) return reject('找不到保存的角色装配或出场实例。');
      if (bindings.some(binding => binding.identityId !== candidate.identityId && overlappingCharacterBinding(project, candidate, binding))) {
        return reject('该装配/实例已经属于另一身份，请先预览拆绑。');
      }
      series.bindings.push(candidate);
      await save(store, workbench);
      return ok({ binding: candidate, affectsSavedProjects: false });
    }

    if (command.fromIdentityId === command.toIdentityId) return reject('请选择不同的身份。');
    const old = bindings.find(binding => binding.objectId === command.objectId && binding.identityId === command.fromIdentityId);
    const known = series.bindings.find(binding => binding.identityId === command.toIdentityId);
    if (!old || !bindingExists(project, old) || known && known.kind !== 'character') return reject('原角色绑定或目标身份已失效。');
    const moved: Binding = { ...old, identityId: command.toIdentityId,
      label: known?.label ?? identities.find(row => row.identityId === command.toIdentityId)?.label ?? command.toLabel };
    if (bindings.some(binding => binding !== old && binding.objectId === moved.objectId)) {
      return reject('同一装配或出场已有另一直接绑定，请先核对该对象的明确归属。');
    }
    // Keep the other (appearance/assembly) half of an explicit split. The
    // effective occurrence scope is disjoint even for old redundant bindings.
    const effectiveAfter = bindings.map(binding => binding === old ? moved : binding);
    const candidates = series.facts.filter(fact => fact.context.episodeId === episode.episodeId && fact.context.identityId === old.identityId && !fact.identityReview);
    const impact = candidates.flatMap<{
      factId: string; topic: string; status: 'move' | 'needs-choice'; evidence?: z.infer<typeof SeriesEvidenceSchema>; value?: string;
    }>(fact => {
      if (isEngineering(fact)) {
        const { evidence, projection } = fact.state;
        const trusted = (identityId: string, choices: readonly Binding[]) => {
          const selected = matchingEvidenceBinding(project, choices, episode.episodeId, identityId, evidence);
          return selected && JSON.stringify(sample(project, selected, evidence)) === JSON.stringify(projection);
        };
        if (trusted(old.identityId, bindings)) {
          if (trusted(old.identityId, effectiveAfter)) return [];
          if (trusted(moved.identityId, effectiveAfter)) return [{ factId: fact.id, topic: fact.context.topic, status: 'move' as const, evidence }];
        }
      }
      return [{ factId: fact.id, topic: fact.context.topic, status: 'needs-choice' as const,
        ...(isEngineering(fact) ? { evidence: fact.state.evidence } : { value: 'value' in fact.state ? fact.state.value : undefined }) }];
    });
    const expectedImpact = fingerprint({ beforeVersion, episode: episode.episodeId, bindings, old, moved, candidates, impact });
    if (command.action === 'preview-identity-split') return ok({ expectedImpact, from: old, to: moved, impact, affectsSavedProjects: false });
    if (command.expectedImpact !== expectedImpact ||
      beforeVersion !== await projectFileVersion(verified.root).catch(() => undefined)) {
      return reject('分集或历史记录已变更，请重新预览拆绑影响。');
    }
    series.bindings = series.bindings.map(binding => binding === old ? moved : binding);
    const changes = new Map(impact.map(row => [row.factId, row.status]));
    for (const fact of candidates) {
      const status = changes.get(fact.id);
      if (status === 'move') fact.context.identityId = moved.identityId;
      if (status === 'needs-choice') fact.identityReview = {
        alternativeIds: [old.identityId, moved.identityId], labels: { [old.identityId]: old.label, [moved.identityId]: moved.label },
      };
    }
    await save(store, workbench);
    return ok({ binding: moved, impact, affectsSavedProjects: false });
  }

  async function methodEvidence(store: Store, series: Series, command: Extract<DesktopSeriesCommand,
    { action: 'inspect-method-evidence' | 'preview-method-evidence' | 'confirm-method-evidence' }>, workbench?: WorkbenchPerformanceScope) {
    const resource = series.resources.find(row => row.id === command.resourceRecordId);
    const target = series.episodes.find(row => row.episodeId === command.episodeId);
    const context = { name: command.name, seriesId: series.id, action: 'query' as const, episodeId: command.episodeId,
      recommendationStyle: command.recommendationStyle };
    const method = resource && retainedMethodRows(resource).find(row => row.methodRef === command.methodRef && matchesRecommendationScope(row.row.scope, context));
    if (!resource || !method || !target) return reject('文字手法或原认可范围已不可用。');
    const targetSaved = await pinnedPerformanceEpisode(target);
    if (targetSaved.status !== 'verified') return reject('接收分集已不可核对。');
    const prior = series.methodEvidenceLinks?.find(row => row.methodRef === method.methodRef && row.resourceRecordId === resource.id);
    type Proof = { episode: Episode; root: string; version: string; dependencies: Project['assets'] };
    type Ref = SeriesMethodEvidenceLink['positive'];
    type Usage = 'example' | 'counterexample';
    async function check(id: string, usage: Usage, expected?: Ref) {
      const record = series.resources.find(row => row.id === id);
      const owner = record && series.episodes.find(row => row.episodeId === record.episodeId);
      const base = { resourceRecordId: id, usage };
      const invalid = (status: string) => ({ ...base, status });
      if (!record || !owner || record.id === resource!.id || record.kind !== 'character-action') return { view: invalid('unavailable') };
      if (record.recommendationExclusions?.some(scope => matchesRecommendationScope(scope, context))) return { view: invalid('excluded') };
      const choices = approvalsOf(record).filter(row => sameScope(row.scope, method!.row.scope) && row.performance?.usage === usage &&
        row.performanceHash && row.performance.styleChoice?.motive !== 'constraint');
      if (choices.length !== 1 || !record.sourcePin) return { view: invalid('withdrawn') };
      const approved = choices[0]!;
      const range = approved.performance!;
      const ref = { resourceRecordId: id, approvalHash: fingerprint([record.sourcePin, approvalContent(approved)]) };
      if (expected && expected.approvalHash !== ref.approvalHash) return { view: invalid('stale') };
      const source = await pinnedPerformanceEpisode(owner);
      if (source.status !== 'verified') return { view: invalid(source.status) };
      const dependencies = new Set<string>();
      if (resourceEvidence(source.project, record).status !== 'verified' || performanceEvidence(source.project, record, range, dependencies) !== approved.performanceHash)
        return { view: invalid('stale') };
      const assets = source.project.assets.filter(asset => dependencies.has(asset.id));
      if (assets.length !== dependencies.size || assets.some(asset => !asset.sha256)) return { view: invalid('unverified-media') };
      const media: GenesisAssetHealth[] = [];
      for (const asset of assets) media.push(await inspectGenesisAsset(source.root, asset));
      if (media.some(value => value !== 'ready')) return { view: invalid(media.includes('missing') ? 'missing-media' : media.includes('damaged') ? 'damaged-media' : 'unverified-media') };
      const proof: Proof = { episode: owner, root: source.root, version: source.version, dependencies: assets };
      return { ref, proof, occurrence: fingerprint([owner.episodeId, range.shotId, range.layerId, range.eventId]),
        view: { ...base, status: 'verified', sourceEpisodeId: owner.episodeId, episodeLabel: owner.label,
          shotId: range.shotId, layerId: range.layerId, eventId: range.eventId, startMs: range.startMs, endMs: range.endMs,
          reason: approved.note, reasonAuthor: range.reasonAuthor, conditions: range.conditions, scope: approved.scope } };
    }
    const checkCurrent = async (proofs: Proof[]) => {
      for (const proof of proofs) for (const asset of proof.dependencies)
        if (await inspectGenesisAsset(proof.root, asset) !== 'ready') return false;
      const versions = await Promise.all([...proofs, { episode: target, root: targetSaved.root, version: targetSaved.version, dependencies: [] }].map(async proof =>
        await realpath(proof.episode.projectRoot).catch(() => undefined) === proof.root && await projectFileVersion(proof.root).catch(() => undefined) === proof.version));
      const live = workbench && matchedEditor(workbench);
      return versions.every(Boolean) && (!workbench || !!live && !live.dirty);
    };
    if (command.action === 'inspect-method-evidence') {
      if (!prior) return ok({ status: 'unlinked', methodRef: method.methodRef, text: method.text });
      const pair = await Promise.all([check(prior.positive.resourceRecordId, 'example', prior.positive), check(prior.counterexample.resourceRecordId, 'counterexample', prior.counterexample)]);
      const proofs = pair.flatMap(row => row.proof ? [row.proof] : []);
      if (!await checkCurrent(proofs)) return reject('来源或当前分集在读取期间变化，请重新核对。');
      return ok({ status: 'linked', methodRef: method.methodRef, text: method.text, confirmedBy: prior.confirmedBy, evidence: pair.map(row => row.view) });
    }
    if (command.positiveId === command.counterexampleId) return reject('正反例必须是两个独立原生出场。');
    const [positive, counter] = await Promise.all([check(command.positiveId, 'example'), check(command.counterexampleId, 'counterexample')]);
    if (!positive.ref || !counter.ref || !positive.proof || !counter.proof || positive.occurrence === counter.occurrence)
      return ok({ status: 'blocked', methodRef: method.methodRef, text: method.text, evidence: [positive.view, counter.view] });
    const proofs = [positive.proof, counter.proof];
    if (!await checkCurrent(proofs)) return reject('来源或当前分集已变化，请重新核对。');
    const token = fingerprint([series.id, target.episodeId, targetSaved.version, method.methodRef, prior ?? null,
      positive.ref, counter.ref, ...proofs.map(proof => [proof.episode.episodeId, proof.root, proof.version])]);
    if (command.action === 'preview-method-evidence') return ok({ status: 'review-ready', token, methodRef: method.methodRef, text: method.text,
      previous: prior ? [prior.positive.resourceRecordId, prior.counterexample.resourceRecordId] : [], evidence: [positive.view, counter.view] });
    if (command.expectedToken !== token || !prior && (series.methodEvidenceLinks?.length ?? 0) >= 128)
      return reject('证据或原关联已变化，或关联容量已满，请重新核对。');
    const link = SeriesMethodEvidenceLinkSchema.parse({ methodRef: method.methodRef, resourceRecordId: resource.id,
      positive: positive.ref, counterexample: counter.ref, confirmedBy: command.director });
    series.methodEvidenceLinks = [...(series.methodEvidenceLinks ?? []).filter(row => row !== prior), link];
    await save(store, workbench, async () => { if (!await checkCurrent(proofs)) throw Error('例片或当前编辑器已变化。'); });
    return ok({ status: 'linked', methodRef: method.methodRef, text: method.text, evidence: [positive.view, counter.view], affectsSavedProjects: false });
  }

  async function save(store: Store, workbench?: WorkbenchPerformanceScope, beforePublish?: () => void | Promise<void>): Promise<void> {
    if (workbench && !matchedEditor(workbench)) throw new Error('The active editor scope changed before the continuity update.');
    for (const series of store.series) if (series.repetitionChoices) {
      series.repetitionChoices = series.repetitionChoices.filter(choice => {
        const owner = series.resources.find(row => row.id === choice.resourceRecordId);
        return owner && approvalsOf(owner).some(row => fingerprint([owner.sourcePin, row]) === choice.version);
      });
    }
    for (const series of store.series) if (series.methodEvidenceLinks) series.methodEvidenceLinks = series.methodEvidenceLinks.filter(link => {
      const owner = series.resources.find(row => row.id === link.resourceRecordId);
      return owner && retainedMethodRows(owner).some(row => row.methodRef === link.methodRef);
    });
    await writeDurableJsonFile(store, {
      targetPath: filename, temporaryPath: path.join(options.userData, `.continuity-${randomUUID()}.tmp`),
      maxBytes: MAX_STORE_BYTES, label: 'Series continuity', afterSync: beforePublish,
    });
  }
}
