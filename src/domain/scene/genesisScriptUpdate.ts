import { genesisMaterialSelection } from './genesisMaterialSelection';
import { stableReceiptJson as snapshot } from './stable-receipt-json';
import { museSourceDialogueScope } from './museAdaptation';
import type { MuseAdaptationReportQuery } from '../models/museAdaptation';
import { preserveShotTakes } from '../services/ShotTakeService';
import { readShotTake, rehearsalChanges } from '../services/RehearsalChanges';
import { ScriptReworkReceiptSchema, type ScriptReworkReceipt, type ScriptReworkScope } from '../models/scriptRework';
import { applyActionRecipe } from '../actions/action-recipe';
import { resolveRecipeBindings } from './scriptPerformancePlanner';
import { propertyOfType } from '../actions/createPresetEvents';
import { applyCameraMotionPreset, planCameraMotionPreset } from '../camera-motion-presets';
import type { DialogueAnchor } from '../models/dialogueAnchor';
import { captureScriptDialogueAnchors } from '../services/DialogueAnchorService';
import { ProjectSchema, type Dialogue, type Layer, type Project, type Shot, type TimelineEvent } from '../models';
import type {
  GenesisScriptDialogueBaseline,
  GenesisScriptPerformanceBaseline,
  GenesisScriptShotBaseline,
  GenesisScriptSource,
} from '../models/genesisScriptSource';
import { DialogueService } from '../services/DialogueService';
import { ShotService } from '../services/ShotService';
import { validatePresetApplication } from '../validators';
import { scanAssetReferences } from '../validators/referenceScanner';
import type { PlannedPerformanceRow, ScriptPerformanceBlockSummary, ScriptPerformancePlan } from './scriptPerformancePlanner';

/** Rebuild a scratch script against the current reusable definitions. Existing
 * formal Shot identity is reconciled only by the source-update owner. */
export function genesisScriptUpdateCandidateBase(project: Project): Project {
  return { ...project, shots: [], editorialSequences: undefined, activeEditorialSequenceId: undefined,
    shotFinals: undefined, shotTakes: undefined, shotSplitReceipts: undefined, genesisScriptSources: undefined };
}

export interface GenesisScriptUpdateRequest {
  readonly sourceId: string;
  /** Explicit incoming block index -> formal Shot ID; null explicitly creates a new Shot. */
  readonly blocks?: Readonly<Record<string, string | null>>;
  /** Explicit incoming draftRowId (or ordinal) -> formal Dialogue ID; null explicitly creates. */
  readonly dialogues?: Readonly<Record<string, string | null>>;
  /** Explicit incoming directive ID -> persistent performance provenance ID; null explicitly creates. */
  readonly performances?: Readonly<Record<string, string | null>>;
  /** Explicitly selected deletion candidates, identified by formal/provenance ID. */
  readonly removals?: readonly string[];
  /** Omit to apply the legal subset of all explicitly mapped rows. */
  readonly selected?: readonly string[];
  /** Explicit opt-in; never estimates over an authored duration or recording. */
  readonly reestimateDialogueTiming?: boolean;
  readonly scope?: ScriptReworkScope;
  readonly sourceRevision?: MuseAdaptationReportQuery['compare'];
  /** Main supplies the digest of the exact input for replay-safe explicit adds. */
  readonly revisionKey?: string;
}

export type GenesisScriptUpdateStatus = 'noop' | 'retained' | 'add' | 'update' | 'remove' | 'remove-candidate' | 'conflict' | 'ambiguous';
export interface GenesisScriptUpdateRow {
  readonly key: string;
  readonly kind: 'shot' | 'dialogue' | 'performance';
  readonly label: string;
  readonly status: GenesisScriptUpdateStatus;
  readonly shotId: string | null;
  readonly targetId: string | null;
  readonly details?: readonly string[];
  readonly timing?: ReturnType<typeof timing>;
  readonly confirmedAudioAssetId?: string;
  readonly anchorCoverage?: PlannedPerformanceRow['anchorCoverage'];
  readonly candidates?: readonly { readonly id: string; readonly label: string }[];
}

export interface GenesisScriptUpdatePlan {
  readonly baseProject: Project;
  readonly project: Project;
  readonly sourceId: string;
  readonly rows: readonly GenesisScriptUpdateRow[];
  readonly createdShotIds: readonly string[];
  readonly changedShotIds: readonly string[];
  readonly changed: boolean;
  readonly hasIssues: boolean;
  readonly receiptId?: string;
  readonly replayed?: boolean;
}

/** Persist only new generated actions actually referenced by the authored
 * shots or takes. Existing actors, actions and preferred mappings stay owned
 * by the current Project, not by the scratch planner. */
export function retainGenesisActionDependencies(project: Project, authored: Project, shots: readonly Shot[]) {
  const needs = new Map<string, Set<string>>();
  for (const shot of shots) {
    const takes = authored.shotTakes?.find(set => set.shotId === shot.id)?.takes ?? [];
    for (const entry of [shot, ...takes.filter(take => take.overrides.length).map(take => readShotTake(shot, take.overrides))]) {
      const owners = new Map(entry.layers.flatMap(layer => layer.source.kind === 'character'
        ? [[layer.id, layer.source.characterId] as const] : []));
      for (const event of entry.timelineEvents) {
        if (event.type !== 'character-action') continue;
        const actor = owners.get(event.layerId);
        if (!actor) continue;
        const ids = needs.get(actor) ?? new Set<string>();
        ids.add(event.actionId);
        needs.set(actor, ids);
      }
    }
  }
  return project.characters.map(actor => {
    const required = needs.get(actor.id);
    if (!required || actor.mode !== 'adaptive-parts') return actor;
    const candidate = authored.characters.find(row => row.id === actor.id);
    if (candidate?.mode !== 'adaptive-parts') return actor;
    const existingActionIds = new Set(actor.actions?.map(action => action.id));
    const missing = (candidate.actions ?? []).filter(action => required.has(action.id) && !existingActionIds.has(action.id));
    if (!missing.length) return actor;
    const newIds = new Set(missing.map(action => action.id));
    const actionSources = (candidate.universalMotionActionSources ?? []).filter(row => newIds.has(row.generatedActionId));
    const knownMotions = new Set(actor.universalMotionMappings?.map(row => row.universalMotionId));
    const newMappings = (candidate.universalMotionMappings ?? []).filter(row => newIds.has(row.generatedActionId) &&
      !knownMotions.has(row.universalMotionId));
    return { ...actor, actions: [...actor.actions ?? [], ...missing],
      ...(actionSources.length ? { universalMotionActionSources: [...actor.universalMotionActionSources ?? [], ...actionSources] } : {}),
      ...(newMappings.length ? { universalMotionMappings: [...actor.universalMotionMappings ?? [], ...newMappings] } : {}),
    };
  });
}

function shotAt(project: Project, shotId: string): Shot | undefined {
  return project.shots.find(shot => shot.id === shotId);
}

function dialogueSnapshot(shot: Shot, dialogue: Dialogue): string {
  return snapshot({
    dialogue,
    clip: shot.audioClips.find(clip => clip.id === dialogue.audioClipId),
    poses: shot.timelineEvents.filter(event => event.type === 'mouth-pose' && event.dialogueId === dialogue.id),
  });
}

/** Read-only ownership proof shared with recording review. */
export function matchesGenesisDialogueBaseline(shot: Shot, dialogue: Dialogue, baseline: GenesisScriptDialogueBaseline) {
  return dialogue.id === baseline.dialogueId && dialogueSnapshot(shot, dialogue) === baseline.snapshot;
}

/** A first script import stamps every line, including lines with no audio.
 * This permits audition of unchanged text only. Later revisions stay protected. */
export function allowsFirstRecording(source: GenesisScriptSource, origin: GenesisScriptShotBaseline,
  line: GenesisScriptDialogueBaseline): boolean {
  if (line.creationReceipt) return false;
  if (!line.confirmationReceipt) return true;
  if (source.lastOperationId || !origin.confirmationReceipt) return false;
  try {
    const block: unknown = JSON.parse(origin.confirmationReceipt);
    const row: unknown = JSON.parse(line.confirmationReceipt);
    return Array.isArray(block) && block.length === 2 && /^[a-f0-9]{64}$/u.test(block[0]) &&
      /^block:\d+$/u.test(block[1]) && Array.isArray(row) && row.length === 4 && row[0] === block[0] &&
      row[1] === origin.shotId && row[2] === 'dialogue' && Number.isSafeInteger(row[3]) && row[3] > 0;
  } catch { return false; }
}

function speaker(dialogue: Dialogue): Pick<GenesisScriptDialogueBaseline, 'characterId' | 'speakerType' | 'speakerLayerId'> {
  return { characterId: dialogue.characterId ?? null, speakerType: dialogue.speakerType, speakerLayerId: dialogue.speakerLayerId };
}

function timing(dialogue: Pick<Dialogue, 'startMs' | 'endMs'>) {
  return { startMs: dialogue.startMs, endMs: dialogue.endMs };
}

function dialogueBaseline(shot: Shot, dialogue: Dialogue, creationReceipt?: string): GenesisScriptDialogueBaseline {
  return { dialogueId: dialogue.id, text: dialogue.text, ...timing(dialogue), ...speaker(dialogue),
    snapshot: dialogueSnapshot(shot, dialogue), ...(creationReceipt ? { creationReceipt } : {}) };
}

function stagingIntent(block: ScriptPerformanceBlockSummary) {
  const { backgroundName, cast, props, stance } = block.scene.draft;
  return [backgroundName, cast.map(({ name, genesisTemplate, expressionName, explicitPosition }) =>
    [name, genesisTemplate, expressionName, explicitPosition]), props.map(({ name, explicitPosition }) =>
    [name, explicitPosition]), stance] as const;
}

function backgroundBaseline(shot: Shot) {
  const background = shot.layers.find(layer => layer.id === shot.backgroundLayerId);
  return background?.source.kind === 'asset' ? { layerId: background.id, snapshot: snapshot(background) } : undefined;
}

function replaceStagedBackground(project: Project, scratch: Project, target: Shot, desired: Shot,
  baseline: GenesisScriptShotBaseline): { project: Project; background: NonNullable<GenesisScriptShotBaseline['background']> } {
  const previous = target.layers.find(layer => layer.id === target.backgroundLayerId);
  const incoming = desired.layers.find(layer => layer.id === desired.backgroundLayerId);
  if (previous?.source.kind !== 'asset' || incoming?.source.kind !== 'asset' || !baseline.background ||
    previous.id !== baseline.background.layerId || snapshot(previous) !== baseline.background.snapshot ||
    previous.pinWarp || previous.parentLayerId || previous.parentAttachment || previous.parentKeys?.length ||
    previous.shotMotion) {
    throw new Error('原背景已手改、结构不兼容或归属不足，保留当前镜头背景。');
  }
  const desiredAssetId = incoming.source.assetId;
  const asset = scratch.assets.find(item => item.id === desiredAssetId);
  if (asset?.kind !== 'image' || project.characters.some(role => role.mode !== 'adaptive-parts' &&
    role.expressions.some(expression => expression.assetId === asset.id))) {
    throw new Error('目标来源不是可用于普通背景的图片，保留当前背景。');
  }
  const current = { ...previous, source: incoming.source };
  const shot = { ...target, layers: target.layers.map(layer => layer.id === previous.id ? current : layer) };
  const expanded = project.assets.some(item => item.id === asset.id)
    ? project : { ...project, assets: [...project.assets, asset] };
  return { project: patchShot(expanded, shot), background: { layerId: current.id, snapshot: snapshot(current) } };
}

function performanceIntent(plan: ScriptPerformancePlan, row: PlannedPerformanceRow, dialogueId: string | null): string {
  const parsed = plan.parsed.performances.find(item => item.directiveId === row.directiveId);
  if (!parsed && row.directiveId.startsWith('director:')) {
    const shot = plan.candidateProject?.shots.find(item => item.id === row.shotId);
    return snapshot([dialogueId, row.action, row.property, shot?.direction?.style, row.startMs,
      row.endMs, ...(shot?.timelineEvents.filter(event => row.eventIds.includes(event.id)).map(event => Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'id' && key !== 'layerId'))) ?? [])]);
  }
  const overrides = plan.overrides.recipeBindingsByDirectiveId?.[row.directiveId];
  const bindings = parsed?.recipeBindings ? { ...overrides, ...parsed.recipeBindings } : overrides;
  return snapshot([dialogueId, parsed?.action, parsed?.anchor, parsed?.offsetMs, parsed?.durationMs,
    parsed?.targetX, parsed?.targetY, parsed?.scaleFactor, parsed?.amplitudeX, parsed?.amplitudeY,
    parsed?.frequencyHz, parsed?.expressionName, parsed?.characterActionName, parsed?.recipeName,
    parsed?.cameraPreset, parsed?.cameraAmplitude, bindings,
    ...(parsed?.shotTimeMs === undefined ? [] : [parsed.shotTimeMs]),
    ...(parsed?.recipePresetOverrides ? [parsed.recipePresetOverrides] : []),
    ...(parsed?.positionReference ? [parsed.positionReference] : []),
    ...(parsed?.cameraPreset === 'follow' ? [parsed.targetSlot] : [])]);
}

function anchorSnapshot(shot: Shot, anchor: DialogueAnchor): string {
  const keys = anchor.target.kind === 'camera'
    ? shot.camera?.keys.filter(key => key.dialogueAnchorId === anchor.id)
    : anchor.target.kind === 'motion' ? shot.layers.find(layer => layer.id ===
      (anchor.target.kind === 'motion' ? anchor.target.layerId : null))?.shotMotion?.tracks.flatMap(track =>
      track.keys.filter(key => key.dialogueAnchorId === anchor.id).map(key => ({ property: track.property, key }))) : undefined;
  return snapshot({ anchor, keys });
}

function performanceBaseline(plan: ScriptPerformancePlan, shot: Shot, row: PlannedPerformanceRow,
  id: string, creationReceipt?: string): GenesisScriptPerformanceBaseline {
  const owned = new Set(row.eventIds);
  const anchorRefs = (shot.dialogueAnchors ?? []).filter(({ id: anchorId, target }) => {
    if (target.kind === 'event') return owned.has(target.eventId);
    if (target.kind === 'camera') return row.cameraKeyTimes?.some(time =>
      shot.camera?.keys.some(key => key.timeMs === time && key.dialogueAnchorId === anchorId));
    if (target.layerId !== row.layerId || !row.motionKeys?.length) return false;
    return shot.layers.find(layer => layer.id === target.layerId)?.shotMotion?.tracks.some(track =>
      track.target.kind === 'layer' && track.keys.some(key => key.dialogueAnchorId === anchorId &&
        row.motionKeys!.some(ref => key.timeMs === ref.timeMs && ref.properties.includes(track.property))));
  });
  return {
    id, intent: performanceIntent(plan, row, row.dialogueId ?? null), dialogueId: row.dialogueId ?? null, layerId: row.layerId,
    events: shot.timelineEvents.filter(event => owned.has(event.id)).map(event => ({ id: event.id, snapshot: snapshot(event) })),
    keyframeDriven: Boolean(row.cameraKeyTimes?.length || row.motionKeys?.length || row.motionKeyTimes?.length),
    anchors: anchorRefs.map(anchor => ({ id: anchor.id, snapshot: anchorSnapshot(shot, anchor) })),
    ...(row.anchorCoverage ? { incompleteAnchors: row.anchorCoverage.linked < row.anchorCoverage.total } : {}),
    ...(row.recipeId ? { recipeSignature: recipeSignature(plan, row) } : {}),
    ...(creationReceipt ? { creationReceipt } : {}),
  };
}

function ensembleSignature(plan: ScriptPerformancePlan, row: PlannedPerformanceRow, dialogueId: string | null,
  slots: Readonly<Record<string, string>>) {
  const recipe = plan.baseProject.actionRecipes?.find(item => item.id === row.recipeId);
  return snapshot([recipe?.id, recipe?.ensemble, performanceIntent(plan, row, dialogueId), slots]);
}

function scriptDurationIntent(plan: ScriptPerformancePlan, block: ScriptPerformanceBlockSummary): number | null {
  return plan.overrides.scene?.[block.scene.blockIndex]?.durationMs ??
    (block.scene.draft.durationExplicit ? block.scene.draft.durationMs : null);
}

function shotBaseline(plan: ScriptPerformancePlan, block: ScriptPerformanceBlockSummary, shot: Shot,
  creationReceipt?: string, revisionKey?: string, materializedImages?: ReadonlyMap<string, string>): GenesisScriptShotBaseline {
  return {
    shotId: shot.id, scriptName: plan.overrides.scene?.[block.scene.blockIndex]?.shotName ?? block.scene.draft.shotName,
    name: shot.name, durationMs: shot.durationMs,
    scriptDurationMs: scriptDurationIntent(plan, block), stagingIntent: snapshot(stagingIntent(block)), snapshot: snapshot(shot),
    creationMaterialSelection: [
      { kind: 'background' as const, index: 0, match: block.scene.background, layerId: block.scene.backgroundLayerId },
      ...block.scene.cast.map(row => ({ kind: 'cast' as const, ...row })),
      ...block.scene.props.map(row => ({ kind: 'prop' as const, ...row })),
    ].flatMap(({ kind, index, match, layerId }) => {
      if (!match.queryName) return [];
      const { evidence } = genesisMaterialSelection(plan, block.scene, plan.candidateProject ?? plan.baseProject,
        { kind, index, match }, shot.layers.find(layer => layer.id === layerId), materializedImages);
      return [{ kind, index, requested: match.queryName, ...evidence }];
    }),
    background: backgroundBaseline(shot),
    layerIds: shot.layers.map(layer => layer.id),
    dialogues: shot.dialogues.map(dialogue => {
      const row = block.dialogues.find(item => item.dialogueId === dialogue.id);
      return { ...dialogueBaseline(shot, dialogue), ...(revisionKey && row
        ? { confirmationReceipt: snapshot([revisionKey, shot.id, 'dialogue', row.ordinal]) } : {}) };
    }),
    performances: block.performances.filter(row => row.status === 'ready' && row.property !== 'ensemble-recipe' && (row.dialogueId ||
      (row.eventIds.length && !row.cameraKeyTimes?.length && !row.motionKeys?.length && !row.motionKeyTimes?.length)))
      .map(row => ({ ...performanceBaseline(plan, shot, row, crypto.randomUUID()), ...(revisionKey
        ? { confirmationReceipt: snapshot([revisionKey, shot.id, 'performance:' + row.directiveId]) } : {}) })),
    ensembleGroups: block.performances.flatMap(row => row.ensembleGroup && row.status === 'ready'
      ? [ensembleSignature(plan, row, row.ensembleGroup.triggerDialogueId, row.ensembleGroup.slots)] : []),
    ...(creationReceipt ? { creationReceipt } : {}),
    ...(revisionKey ? { confirmationReceipt: snapshot([revisionKey, 'block:' + block.scene.blockIndex]) } : {}),
  };
}

/** Only a successful creation candidate can establish script ownership. */
export function captureGenesisScriptSource(plan: ScriptPerformancePlan, sourceId: string = crypto.randomUUID(),
  revisionKey?: string, materializedImages?: ReadonlyMap<string, string>): Project | null {
  const project = plan.candidateProject;
  if (!project) return null;
  const captured = plan.blocks.flatMap(block => {
    const shot = block.scene.createdShotId ? shotAt(project, block.scene.createdShotId) : undefined;
    return shot ? [shotBaseline(plan, block, shot, undefined, revisionKey, materializedImages)] : [];
  });
  if (!captured.length) return project;
  const direction = plan.direction;
  const choices = direction?.cameraChoices;
  const preferences = direction?.preferences;
  const persistentDirection = direction && (choices?.current || preferences) ? {
    ...direction, cameraChoices: choices?.episode || choices?.shots?.length
      ? { episode: choices.episode, shots: choices.shots } : undefined,
    ...(preferences && { preferences: { baseStyle: preferences.baseStyle, episode: preferences.episode, shots: preferences.shots } }),
  } : direction;
  const originalPictureAssets = captured.flatMap(entry => {
    const shot = shotAt(project, entry.shotId);
    return (shot?.layers ?? []).flatMap(layer => {
      if (layer.source.kind !== 'asset') return [];
      const assetId = layer.source.assetId;
      const asset = project.assets.find(row => row.id === assetId);
      return asset?.kind === 'image' && asset.sha256
        ? [{ shotId: entry.shotId, layerId: layer.id, assetId, sha256: asset.sha256 }] : [];
    });
  });
  const source: GenesisScriptSource = { id: sourceId, name: captured[0]!.scriptName, speechPace: plan.speechPace,
    ...(plan.directorBaselineApplied ? { directionBaseline: true as const } : persistentDirection ? { direction: persistentDirection } : {}),
    ...(plan.adaptationPreview ? { adaptation: plan.adaptationPreview.adaptation, originalPictureAssets,
      adaptationBindings: plan.adaptationPreview.bindings.filter(binding => captured.some(shot =>
        shot.shotId === binding.shotId && (!binding.dialogueId || shot.dialogues.some(line => line.dialogueId === binding.dialogueId)))) } : {}),
    shots: captured };
  return { ...project, genesisScriptSources: [...project.genesisScriptSources ?? [], source] };
}

/** Reopen both explicit selections and legacy source records whose active
 * unstyled take was saved correctly but whose source kept the proposal. */
export function genesisUsesDirectorBaseline(project: Project, source: GenesisScriptSource | undefined): boolean {
  if (source?.directionBaseline) return true;
  if (!source?.direction?.keepTake || !source.shots.length) return false;
  return source.shots.every(({ shotId }) => {
    const shot = shotAt(project, shotId), set = project.shotTakes?.find(row => row.shotId === shotId);
    if (!shot || shot.direction || !set || set.takes.find(take => take.id === set.activeId)?.name !== '无风格基准') return false;
    return set.takes.some(take => take.id !== set.activeId && !!readShotTake(shot, take.overrides).direction);
  });
}

function classify<T>(base: T, current: T, desired: T): 'noop' | 'retained' | 'update' | 'conflict' {
  const old = snapshot(base), now = snapshot(current), next = snapshot(desired);
  if (old === next) return old === now ? 'noop' : 'retained';
  return old === now || now === next ? 'update' : 'conflict';
}

function patchShot(project: Project, shot: Shot): Project {
  return ProjectSchema.parse({ ...project, shots: project.shots.map(item => item.id === shot.id ? shot : item) });
}

function resolveMappedLayer(temporary: Shot, target: Shot, base: GenesisScriptShotBaseline, from: string | null | undefined) {
  if (from === null || from === undefined) return from;
  const candidate = temporary.layers.find(layer => layer.id === from);
  const source = candidate?.source;
  if (source?.kind !== 'character' && source?.kind !== 'asset') return undefined;
  const generated = target.layers.filter(layer => base.layerIds.includes(layer.id) && layer.id !== target.backgroundLayerId &&
    (source.kind === 'character'
      ? layer.source.kind === 'character' && layer.source.characterId === source.characterId
      : layer.source.kind === 'asset' && layer.source.assetId === source.assetId));
  return generated.length === 1 ? generated[0]!.id : undefined;
}

function resolveEnsembleSlot(temporary: Shot, target: Shot, base: GenesisScriptShotBaseline, id: string) {
  const unique = resolveMappedLayer(temporary, target, base, id);
  if (unique) return unique;
  const source = temporary.layers.find(layer => layer.id === id)?.source;
  if (source?.kind !== 'asset' && source?.kind !== 'character') return undefined;
  const sourceId = (layer: Layer) => layer.source.kind === 'asset' ? layer.source.assetId :
    layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const same = (layer: Layer) => layer.source.kind === source.kind &&
    sourceId(layer) === (source.kind === 'asset' ? source.assetId : source.characterId);
  const incoming = temporary.layers.filter(layer => layer.id !== temporary.backgroundLayerId && same(layer));
  const originals = base.layerIds.flatMap(layerId => target.layers.filter(layer =>
    layer.id === layerId && layer.id !== target.backgroundLayerId && same(layer)));
  // A recipe may duplicate a source prop. Use the saved generation ordering,
  // never current stack order, and only when all generated occurrences match.
  return incoming.length === originals.length ? originals[incoming.findIndex(layer => layer.id === id)]?.id : undefined;
}

function sourceSpeaker(temporary: Shot, target: Shot, base: GenesisScriptShotBaseline, desired: Dialogue) {
  const resolved = resolveMappedLayer(temporary, target, base, desired.speakerLayerId);
  if (desired.speakerLayerId && !resolved) throw new Error('没有唯一匹配的已生成说话图层；请保留原对白或先在时间轴处理。');
  return { ...speaker(desired), speakerLayerId: resolved };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '无法应用这一项，不改动现有作品。';
}

function sameWindow(a: TimelineEvent, b: TimelineEvent): boolean {
  if (a.startMs === a.endMs && b.startMs === b.endMs) return a.startMs === b.startMs;
  if (a.startMs === a.endMs) return a.startMs >= b.startMs && a.startMs < b.endMs;
  if (b.startMs === b.endMs) return b.startMs >= a.startMs && b.startMs < a.endMs;
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

function cleanPerformance(shot: Shot, base: GenesisScriptPerformanceBaseline): boolean {
  const anchors = base.anchors ?? [];
  return (base.events.length > 0 || anchors.length > 0) &&
    base.events.every(event => {
      const live = shot.timelineEvents.find(entry => entry.id === event.id);
      return live !== undefined && snapshot(live) === event.snapshot;
    }) && anchors.every(saved => {
      const live = shot.dialogueAnchors?.find(anchor => anchor.id === saved.id);
      return live !== undefined && anchorSnapshot(shot, live) === saved.snapshot;
    }) && !shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' &&
      base.events.some(event => event.id === (anchor.target.kind === 'event' ? anchor.target.eventId : null)) &&
      !anchors.some(saved => saved.id === anchor.id));
}

function recipeSignature(plan: ScriptPerformancePlan, row: PlannedPerformanceRow): string | undefined {
  const recipe = plan.baseProject.actionRecipes?.find(item => item.id === row.recipeId);
  if (!recipe) return undefined;
  return snapshot([recipe.steps, recipe.steps.flatMap(step => step.kind === 'motion'
    ? plan.baseProject.userMotionPresets?.filter(item => item.id === step.presetId) ?? [] : [])]);
}

function rootKeys(layer: Layer) {
  return (layer.shotMotion?.tracks ?? []).flatMap(track => track.target.kind === 'layer'
    ? track.keys.map(key => ({ property: track.property, key })) : []);
}

function applyScriptMotion(project: Project, shot: Shot, original: Shot, plan: ScriptPerformancePlan,
  row: PlannedPerformanceRow, base: GenesisScriptPerformanceBaseline, layer: Layer, line: Dialogue, edge: 'start' | 'end') {
  const anchorIds = new Set(base.anchors?.map(anchor => anchor.id));
  const linked = (shot.dialogueAnchors ?? []).filter(anchor => anchorIds.has(anchor.id));
  const owner = linked.find(anchor => anchor.target.kind === 'motion');
  const events = base.events.map(saved => shot.timelineEvents.find(event => event.id === saved.id));
  const ownersByEvent = new Map(linked.flatMap(anchor => anchor.target.kind === 'event' ? [[anchor.target.eventId, anchor]] : []));
  if (!row.recipeId || !owner || owner.target.kind !== 'motion' || owner.target.layerId !== layer.id ||
    linked.length !== 1 + base.events.length || linked.some(anchor => anchor.dialogueId !== line.id) ||
    base.incompleteAnchors || base.layerId !== layer.id || base.dialogueId !== line.id ||
    !row.anchorCoverage || row.anchorCoverage.linked !== row.anchorCoverage.total ||
    !cleanPerformance(original, base) || events.some(event => !event || !ownersByEvent.has(event.id))) {
    throw new Error('原动作关键帧归属不完整、已手改，或新配方含受保护关键帧，保留原表演。');
  }
  const existing = rootKeys(layer);
  const owned = existing.filter(({ key }) => key.dialogueAnchorId === owner.id);
  if (!owned.length || owned.length !== owner.target.keyCount || owned.some(({ key }) => !key.timeMs)) {
    throw new Error('基础关键帧或缺少归属的关键帧不会被增量覆盖。');
  }
  const oldTimes = new Set(owned.map(({ key }) => key.timeMs));
  const unowned = existing.filter(({ key }) => key.dialogueAnchorId !== owner.id);
  if (unowned.some(({ key }) => oldTimes.has(key.timeMs))) {
    throw new Error('关联动作与手工属性共享关键帧，保留原表演。');
  }
  const retained = shot.timelineEvents.filter(event => !ownersByEvent.has(event.id));
  const stripped = patchShot(project, {
    ...shot, timelineEvents: retained,
    dialogueAnchors: shot.dialogueAnchors?.filter(anchor => !anchorIds.has(anchor.id)),
    layers: shot.layers.map(item => item.id !== layer.id ? item : {
      ...item, shotMotion: { ...layer.shotMotion!, tracks: layer.shotMotion!.tracks.map(track =>
        track.target.kind === 'layer' ? { ...track, keys: track.keys.filter(key => key.dialogueAnchorId !== owner.id) } : track),
      },
    }),
  });
  const directive = plan.parsed.performances.find(item => item.directiveId === row.directiveId);
  const startMs = (edge === 'end' ? line.endMs : line.startMs) + (directive?.offsetMs ?? 0);
  const bindings = resolveRecipeBindings(stripped, shot.id, layer.id, row.recipeId,
    { ...plan.overrides.recipeBindingsByDirectiveId?.[row.directiveId], ...directive?.recipeBindings });
  const applied = applyActionRecipe(stripped, row.recipeId, { shotId: shot.id, layerId: layer.id, startMs }, bindings,
    directive?.recipePresetOverrides);
  const changed = shotAt(applied, shot.id)!;
  const resultLayer = changed.layers.find(item => item.id === layer.id)!;
  const resultingKeys = rootKeys(resultLayer);
  const rootKeyId = (property: string, timeMs: number) => `${property}:${timeMs}`;
  const identities = new Set(unowned.map(({ property, key }) => rootKeyId(property, key.timeMs)));
  const newKeys = resultingKeys.filter(({ property, key }) => !identities.has(rootKeyId(property, key.timeMs)));
  const touchedTimes = new Set(newKeys.map(({ key }) => key.timeMs));
  const oldProperties = owned.map(({ property }) => property).sort();
  if (newKeys.some(({ key }) => !key.timeMs) || unowned.some(({ key }) => touchedTimes.has(key.timeMs)) ||
    snapshot(newKeys.map(({ property }) => property).sort()) !== snapshot(oldProperties) ||
    snapshot(resultingKeys.filter(({ property, key }) => identities.has(rootKeyId(property, key.timeMs)))) !== snapshot(unowned)) {
    throw new Error('配方会改动手工关键帧，或新旧关键帧结构不能一一对应，保留原表演。');
  }
  const retainedIds = new Set(retained.map(event => event.id));
  const newEvents = changed.timelineEvents.filter(event => !retainedIds.has(event.id));
  if (newEvents.length !== events.length || newEvents.some((event, index) => event.type !== events[index]?.type) ||
    snapshot(changed.timelineEvents.filter(event => retainedIds.has(event.id))) !== snapshot(retained)) {
    throw new Error('配方事件结构改变或会覆盖已有事件，保留原表演。');
  }
  const stableIds = new Map(newEvents.map((event, index) => [event.id, events[index]!.id]));
  const edited = {
    ...changed,
    timelineEvents: changed.timelineEvents.map(event => stableIds.has(event.id) ? { ...event, id: stableIds.get(event.id)! } : event),
    dialogueAnchors: [...changed.dialogueAnchors ?? [], ...linked.map(anchor => ({
      ...anchor, edge, ...(anchor.id === owner.id ? { target: { ...owner.target, keyCount: newKeys.length } } : {}),
    }))],
    layers: changed.layers.map(item => item.id !== layer.id ? item : {
      ...item, shotMotion: { ...item.shotMotion!, tracks: item.shotMotion!.tracks.map(track => track.target.kind !== 'layer' ? track : {
        ...track, keys: track.keys.map(key => !identities.has(rootKeyId(track.property, key.timeMs))
          ? { ...key, dialogueAnchorId: owner.id } : key),
      }) },
    }),
  };
  const motionKeys = [...touchedTimes].sort((a, b) => a - b).map(timeMs => ({
    timeMs, properties: newKeys.filter(({ key }) => key.timeMs === timeMs).map(({ property }) => property),
  }));
  return { project: patchShot(applied, edited), row: { ...row, layerId: layer.id, shotId: shot.id, dialogueId: line.id,
    eventIds: [...stableIds.values()], motionKeys, motionKeyTimes: motionKeys.map(key => key.timeMs) } };
}

function applyScriptCamera(project: Project, shot: Shot, original: Shot,
  row: PlannedPerformanceRow, base: GenesisScriptPerformanceBaseline | undefined,
  startMs: number, anchor: 'start' | 'end', dialogueId: string, amplitude?: number) {
  const owned = new Set(base?.anchors?.map(item => item.id) ?? []);
  const cameraOwner = shot.dialogueAnchors?.find(item => owned.has(item.id) && item.target.kind === 'camera');
  if (base && (!cameraOwner || base.events.length || !cleanPerformance(original, base))) {
    throw new Error('旧运镜关键帧已手改、解绑或归属不完整，保留原构图。');
  }
  if (!row.cameraPreset || row.startMs === null || row.endMs === null) throw new Error('缺少有效的运镜时段。');
  if (shot.camera && shot.camera.mode !== 'manual' && shot.camera.mode !== 'hybrid') {
    throw new Error('保留当前相机模式；请先在时间轴选择手工运镜。');
  }
  const stripped = patchShot(project, {
    ...shot,
    dialogueAnchors: shot.dialogueAnchors?.filter(item => item.id !== cameraOwner?.id),
    camera: { ...shot.camera, mode: shot.camera?.mode ?? 'manual',
      keys: (shot.camera?.keys ?? []).filter(key => !cameraOwner || key.dialogueAnchorId !== cameraOwner.id) },
  });
  const input = {
    preset: row.cameraPreset as Parameters<typeof planCameraMotionPreset>[2]['preset'],
    ...(row.cameraPreset === 'follow' && row.layerId && { targetLayerId: row.layerId }),
    startTimeMs: startMs,
    durationMs: row.endMs - row.startMs,
    ...(amplitude === undefined ? {} : { amplitude }),
  };
  const plan = planCameraMotionPreset(stripped, shot.id, input);
  if (!plan.startTimeMs) throw new Error('0 ms 为镜头基准关键帧；本次增量不覆盖它。');
  if (plan.conflictingKeyTimes.length) throw new Error('该时段包含手工或其他运镜关键帧，保留原构图。');
  const applied = applyCameraMotionPreset(stripped, shot.id, input);
  const written = { ...row, anchor, dialogueId, shotId: shot.id, cameraKeyTimes: plan.keysToWrite.map(key => key.timeMs),
    startMs: plan.startTimeMs, endMs: plan.rangeEndMs };
  let anchorCoverage: PlannedPerformanceRow['anchorCoverage'];
  const linked = captureScriptDialogueAnchors(applied, [written], () => cameraOwner?.id ?? crypto.randomUUID(),
    (_row, coverage) => { anchorCoverage = coverage; });
  return { project: ProjectSchema.parse(linked), row: { ...written, anchorCoverage } };
}

// Main supplies this only for an explicitly selected replacement of a missing
// single original file. This is not part of the renderer or automation request.
export type MissingDialogueRecording = { shotId: string; dialogueId: string; clipId: string; assetId: string; replacementAssetId: string };

/** The candidate can carry in-memory materials; only selected legal generated content may enter the Project. */
export function planGenesisScriptUpdate(project: Project, fresh: ScriptPerformancePlan,
  request: GenesisScriptUpdateRequest, missingRecording?: MissingDialogueRecording,
  unavailableRecordings?: ReadonlySet<string>): GenesisScriptUpdatePlan {
  const source = project.genesisScriptSources?.find(item => item.id === request.sourceId);
  const sourceEdit = request.sourceRevision
    ? museSourceDialogueScope(project, request.sourceId, request.sourceRevision) : undefined;
  const scope = sourceEdit?.scope ?? request.scope;
  const properties = new Set(scope?.properties ?? []);
  const inList = (list: readonly string[] | undefined, id: string | null | undefined) => !list || !!id && list.includes(id);
  const within = (start: number | null | undefined, end: number | null | undefined) =>
    !scope?.window || start != null && end != null && start >= scope.window.startMs && end <= scope.window.endMs;
  const includesProperty = (property: string) => !properties.size || properties.has(property);
  const operationKey = scope ? scope.operationId ?? snapshot([request.revisionKey ?? fresh.rawInput,
    request.sourceRevision ? ['source', request.sourceRevision.version] : scope,
    request.blocks, request.dialogues, request.performances, request.selected]) : undefined;
  let receiptId: string | undefined;
  let replayed = false;
  const rows: GenesisScriptUpdateRow[] = [];
  const createdShotIds: string[] = [];
  const changedShotIds = new Set<string>();
  const result = (next: Project): GenesisScriptUpdatePlan => ({
    baseProject: project, project: next, sourceId: request.sourceId, rows, createdShotIds,
    changedShotIds: [...changedShotIds], changed: next !== project, ...(receiptId ? { receiptId } : {}), ...(replayed ? { replayed: true } : {}),
    hasIssues: rows.some(row => row.status === 'conflict' || row.status === 'ambiguous' ||
      ((row.status === 'update' || row.status === 'add') && !!row.details?.length)),
  });
  if (!source || fresh.baseProject.id !== project.id) {
    rows.push({ key: 'source', kind: 'shot', status: 'conflict', label: '剧本来源', shotId: null, targetId: null,
      details: ['找不到本工程的已生成来源；不会自动接管已有作品。'] });
    return result(project);
  }
  if (operationKey) {
    const prior = source.reworkReceipts?.find(receipt => receipt.operationKey === operationKey);
    if (prior) { receiptId = prior.id; replayed = true; return result(project); }
  }
  if (sourceEdit && !sourceEdit.targets.length)
    throw Error('No affected retained Dialogue is available for an automatic scope; inspect the source impact first.');
  if (!fresh.blocks.length && fresh.parsed.sceneParseIssues.length) {
    rows.push({ key: 'script', kind: 'shot', status: 'conflict', label: '解析剧本', shotId: null, targetId: null,
      details: fresh.parsed.sceneParseIssues.map(issue => issue.message) });
    return result(project);
  }
  const dialogues = new DialogueService();
  const shots = new ShotService();
  const candidate = fresh.candidateProject;
  const selected = request.selected ? new Set(request.selected) : null;
  const removals = new Set(request.removals ?? []);
  const revision = request.revisionKey ?? fresh.rawInput;
  const nextSource: GenesisScriptSource = { ...source,
    shots: source.shots.map(shot => ({ ...shot, dialogues: shot.dialogues.map(line => ({ ...line })),
      performances: shot.performances.map(row => ({ ...row })) })) };
  let next = project;
  const claimed = new Set<string>();
  function duplicates(map?: Readonly<Record<string, string | null>>) {
    const seen = new Set<string>();
    const conflict = new Set<string>();
    for (const value of Object.values(map ?? {})) {
      if (value === null) continue;
      if (seen.has(value)) conflict.add(value);
      seen.add(value);
    }
    return conflict;
  }
  const duplicateShots = duplicates(request.blocks);
  const duplicateDialogues = duplicates(request.dialogues);
  const duplicatePerformances = duplicates(request.performances);
  const deferredShrinks = new Map<string, { durationMs: number; rowIndex: number }>();
  // Remember only the exact, selected no-op mappings of an adopted sheet. A
  // preview or an entirely unchanged submission must not create a revision,
  // and a scoped rework must not claim the rest of the sheet as accepted.
  const confirmedUnchanged: (() => void)[] = [];

  // An adopted revision is an identity contract, not a positional hint. A
  // partial remap must not duplicate a receipt or steal an already confirmed
  // identity from an unselected sibling. New revisions still require explicit
  // mapping as before.
  function conflictsWithReceipt<T extends { confirmationReceipt?: string; creationReceipt?: string }>(
    entries: readonly T[], id: (entry: T) => string, target: string | null, receipt: string,
  ): boolean {
    return entries.some(entry => [entry.confirmationReceipt, entry.creationReceipt].some(existing => {
      if (!existing) return false;
      if (existing === receipt) return id(entry) !== target;
      if (id(entry) !== target) return false;
      try {
        const parts: unknown = JSON.parse(existing);
        return Array.isArray(parts) && parts[0] === revision;
      } catch { return false; }
    }));
  }

  for (const block of fresh.blocks) {
    if (!block.scene.included) continue;
    const blockRef = String(block.scene.blockIndex);
    const key = 'block:' + blockRef;
    const label = block.scene.draft.shotName;
    const possible = nextSource.shots.filter(item => shotAt(next, item.shotId));
    const receipt = snapshot([revision, key]);
    const requested = request.blocks?.[blockRef];
    const replay = requested === null ? possible.find(item => item.creationReceipt === receipt) : undefined;
    const remembered = requested === undefined ? possible.find(item =>
      item.confirmationReceipt === receipt || item.creationReceipt === receipt) : undefined;
    const found = replay?.shotId ?? remembered?.shotId ?? requested;
    const temporary = candidate && block.scene.createdShotId ? shotAt(candidate, block.scene.createdShotId) : undefined;
    if (!temporary || !candidate) {
      rows.push({ key, kind: 'shot', label, status: 'conflict', shotId: found ?? null, targetId: found ?? null,
        details: block.scene.issues.length ? block.scene.issues.map(issue => issue.message) : ['没有此镜头的有效剧本计划。'] });
      continue;
    }
    if (found === undefined) {
      rows.push({ key, kind: 'shot', label, status: 'ambiguous', shotId: null, targetId: null,
        candidates: possible.map(item => ({ id: item.shotId, label: shotAt(next, item.shotId)!.name })),
        details: ['明确选择已生成的镜头、生成新镜头或跳过。'] });
      continue;
    }
    if (conflictsWithReceipt(nextSource.shots, item => item.shotId, found, receipt)) {
      rows.push({ key, kind: 'shot', label, status: 'conflict', shotId: found, targetId: found,
        details: ['此剧本版本已确认不同镜头对应，保留原归属。'] });
      continue;
    }
    if (found === null) {
      if (scope || selected && !selected.has(key)) {
        rows.push({ key, kind: 'shot', label, status: 'retained', shotId: null, targetId: null });
        continue;
      }
      try {
        if (next.shots.some(item => item.name.toLocaleLowerCase() === temporary.name.toLocaleLowerCase())) {
          throw new Error('已存在同名镜头；请选择已有对应镜头，或给新镜头不同的名字。');
        }
        if (temporary.dialogues.some(line => temporary.audioClips.some(clip =>
          clip.id === line.audioClipId && unavailableRecordings?.has(clip.assetId)))) {
          throw new Error('所选补录文件不可用，保留镜头待补录。');
        }
        // The existing creation planner owns the entire new Shot. Keep only new
        // Actors referenced by this selected Shot; Main checks/materializes its media.
        const actorIds = new Set(temporary.layers.flatMap(layer => layer.source.kind === 'character' ? [layer.source.characterId] : [])
          .concat(temporary.dialogues.flatMap(line => line.characterId ? [line.characterId] : [])));
        const actors = candidate.characters.filter(actor => actorIds.has(actor.id) && !next.characters.some(item => item.id === actor.id));
        const voiceIds = new Set(actors.map(actor => actor.defaultVoiceProfileId));
        const takes = candidate.shotTakes?.filter(set => set.shotId === temporary.id) ?? [];
        const additions = { ...candidate, shots: [temporary], characters: actors, shotTemplates: [], shotTakes: takes };
        const assets = candidate.assets.filter(asset => !next.assets.some(item => item.id === asset.id) &&
          scanAssetReferences(additions, asset.id).length > 0);
        const retainedActors = retainGenesisActionDependencies(next, candidate, [temporary]);
        const expanded = ProjectSchema.parse({ ...next, shots: [...next.shots, temporary], characters: [...retainedActors, ...actors],
          ...(takes.length ? { shotTakes: [...next.shotTakes ?? [], ...takes] } : {}),
          voiceProfiles: [...next.voiceProfiles, ...candidate.voiceProfiles.filter(voice => voiceIds.has(voice.id) &&
            !next.voiceProfiles.some(item => item.id === voice.id))], assets: [...next.assets, ...assets] });
        nextSource.shots.push(shotBaseline(fresh, block, temporary, receipt, request.revisionKey));
        next = expanded;
        createdShotIds.push(temporary.id);
        changedShotIds.add(temporary.id);
        claimed.add(temporary.id);
        rows.push({ key, kind: 'shot', label, status: 'add', shotId: temporary.id, targetId: temporary.id,
          ...(block.scene.issues.length ? { details: block.scene.issues.map(issue => issue.message) } : {}) });
      } catch (error) {
        rows.push({ key, kind: 'shot', label, status: 'conflict', shotId: null, targetId: null, details: [errorText(error)] });
      }
      continue;
    }
    const shotSource = possible.find(item => item.shotId === found);
    if (!shotSource || claimed.has(found) || duplicateShots.has(found)) {
      rows.push({ key, kind: 'shot', label, status: 'conflict', shotId: found, targetId: found,
        details: ['该镜头不属于此剧本来源，或已被另一个修改块认领。'] });
      continue;
    }
    claimed.add(found);
    if (scope && !inList(scope.shotIds, found)) {
      rows.push({ key, kind: 'shot', label, status: 'retained', shotId: found, targetId: found, details: ['镜头在返工范围之外。'] });
      continue;
    }
    if (replay) {
      rows.push({ key, kind: 'shot', label, status: 'noop', shotId: found, targetId: found });
      continue;
    }
    const live = shotAt(next, found)!;
    if (next.shotFinals?.some(final => final.shotId === found) || scope && live.sharedSceneLink ||
      next.shotSplitReceipts?.some(record => record.leftId === found || record.rightId === found)) {
      rows.push({ key, kind: 'shot', label, status: 'conflict', shotId: found, targetId: found, details: ['镜头已定稿、关联共享布景或正在拆分编辑，保持现状。'] });
      continue;
    }
    const cleanShot = shotSource.snapshot === snapshot(live);
    const shotIssues: string[] = [];
    let shotStatus: GenesisScriptUpdateStatus = 'noop';
    const applyShot = !scope && (!selected || selected.has(key));
    const desiredName = fresh.overrides.scene?.[block.scene.blockIndex]?.shotName ?? label;
    if (desiredName !== shotSource.scriptName) {
      const nameStatus = classify(shotSource.name, live.name, desiredName);
      if (nameStatus === 'conflict') shotIssues.push('镜头名称也被手动修改，保留现名。');
      else if (applyShot) {
        try {
          next = shots.rename(next, found, desiredName);
          shotSource.scriptName = desiredName;
          shotSource.name = shotAt(next, found)!.name;
          shotStatus = 'update';
        } catch (error) { shotIssues.push(errorText(error)); }
      } else shotStatus = 'retained';
    } else if (live.name !== shotSource.name) shotStatus = 'retained';
    const declaredDuration = scriptDurationIntent(fresh, block);
    // The scratch shot can grow or shrink because its dialogue was estimated
    // differently. Only an actual change to a declared shot length can resize live work.
    const desiredDuration = declaredDuration !== null && declaredDuration !== shotSource.scriptDurationMs &&
      (shotSource.scriptDurationMs !== undefined || fresh.overrides.scene?.[block.scene.blockIndex]?.durationMs !== undefined)
      ? declaredDuration : shotSource.durationMs;
    const durationStatus = classify(shotSource.durationMs, live.durationMs, desiredDuration);
    const desiredStaging = stagingIntent(block);
    if (snapshot(desiredStaging) !== shotSource.stagingIntent) {
      try {
        const baseline: unknown = JSON.parse(shotSource.stagingIntent);
        if (!Array.isArray(baseline) || baseline.length !== desiredStaging.length) throw new Error('缺少可靠的上次布景基准。');
        if (snapshot(baseline.slice(1)) !== snapshot(desiredStaging.slice(1))) {
          shotIssues.push('演员、道具或站位指令有变化；保留当前构图，请在镜头内调整。');
        }
        if (snapshot(baseline[0]) !== snapshot(desiredStaging[0])) {
          if (applyShot) {
            const updatedBackground = replaceStagedBackground(next, candidate, shotAt(next, found)!, temporary, shotSource);
            next = updatedBackground.project;
            shotSource.background = updatedBackground.background;
            shotSource.stagingIntent = snapshot([desiredStaging[0], ...baseline.slice(1)]);
            shotStatus = 'update';
          } else shotStatus = 'retained';
        }
      } catch (error) { shotIssues.push(errorText(error)); }
    }
    if (durationStatus === 'conflict') shotIssues.push('镜头时长也被手动修改，保留现有时长。');
    else if (durationStatus === 'update') {
      if (!applyShot) shotStatus = 'retained';
      else if (desiredDuration >= live.durationMs) {
        try {
          next = shots.setDuration(next, found, desiredDuration);
          shotSource.durationMs = desiredDuration;
          shotSource.scriptDurationMs = declaredDuration;
          shotStatus = 'update';
        } catch (error) { shotIssues.push(errorText(error)); }
      } else deferredShrinks.set(found, { durationMs: desiredDuration, rowIndex: rows.length });
    } else if (durationStatus === 'retained' && shotStatus === 'noop') shotStatus = 'retained';
    rows.push({ key, kind: 'shot', label, status: shotIssues.length && shotStatus !== 'update' ? 'conflict' : shotStatus,
      shotId: found, targetId: found, ...(shotIssues.length ? { details: shotIssues } : {}) });

    const mappedDialogues = new Map<string, string>();
    const claimedDialogues = new Set<string>();
    for (const draft of block.dialogues) {
      const rowKey = 'dialogue:' + draft.draftRowId;
      const lineLabel = draft.text || draft.speakerName;
      const receiptKey = snapshot([revision, found, 'dialogue', draft.ordinal]);
      const baselineOptions = shotSource.dialogues
        .filter(item => shotAt(next, found)!.dialogues.some(line => line.id === item.dialogueId));
      const requestedLine = request.dialogues && Object.hasOwn(request.dialogues, draft.draftRowId)
        ? request.dialogues[draft.draftRowId] : request.dialogues?.[String(draft.ordinal)];
      const replayed = requestedLine === null ? baselineOptions.find(item => item.creationReceipt === receiptKey) : undefined;
      const remembered = requestedLine === undefined ? baselineOptions.find(item =>
        item.confirmationReceipt === receiptKey || item.creationReceipt === receiptKey) : undefined;
      const lineId = replayed?.dialogueId ?? remembered?.dialogueId ?? requestedLine;
      const desired = draft.dialogueId ? temporary.dialogues.find(item => item.id === draft.dialogueId) : undefined;
      if (!desired) {
        rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'conflict', shotId: found, targetId: lineId ?? null,
          details: [draft.issueMessage ?? '此行没有有效对白计划。'] });
        continue;
      }
      if (lineId === undefined) {
        rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'ambiguous', shotId: found, targetId: null,
          candidates: baselineOptions.map(item => ({ id: item.dialogueId, label: shotAt(next, found)!.dialogues.find(line => line.id === item.dialogueId)!.text })),
          details: ['请明确对应哪条已有对白，或选择新增。'] });
        continue;
      }
      if (conflictsWithReceipt(shotSource.dialogues, item => item.dialogueId, lineId, receiptKey)) {
        rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'conflict', shotId: found, targetId: lineId,
          details: ['此剧本版本已确认不同对白对应，保留原归属。'] });
        continue;
      }
      const currentShot = shotAt(next, found)!;
      const requestedAudio = fresh.overrides.audioByDraftRowId?.[draft.draftRowId]?.audioAssetId;
      const scheduledAudio = temporary.audioClips.find(item => item.id === desired.audioClipId);
      if (lineId === null) {
        const explicitRecording = requestedAudio && scheduledAudio?.assetId === requestedAudio;
        if ((scope && (!explicitRecording || !scope.shotIds?.includes(found) || scope.dialogueIds ||
            !includesProperty('dialogue') || !within(desired.startMs, Math.max(desired.endMs, scheduledAudio!.endMs)))) ||
            (selected && !selected.has(rowKey))) {
          rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'retained', shotId: found, targetId: null });
          continue;
        }
        try {
          const desiredSpeaker = sourceSpeaker(temporary, currentShot, shotSource, desired);
          if (scope && (!inList(scope.layerIds, desiredSpeaker.speakerLayerId) ||
              currentShot.layers.some(item => item.id === desiredSpeaker.speakerLayerId && item.locked)))
            throw new Error('录音对应的角色不在返工范围内或已锁定。');
          const audio = scheduledAudio;
          if (audio && unavailableRecordings?.has(audio.assetId)) throw new Error('所选补录文件不可用，保留本句待补录。');
          const added = dialogues.createManyTimed(next, { shotId: found, lines: [{
            ...timing(desired), text: desired.text, characterId: desiredSpeaker.characterId ?? undefined,
            speakerType: desiredSpeaker.speakerType, speakerLayerId: desiredSpeaker.speakerLayerId,
            durationMode: desired.audioDurationMode,
            ...(audio ? { audioAssetId: audio.assetId, audioEndMs: audio.endMs, offsetMs: audio.offsetMs } : {}),
          }] });
          const inserted = shotAt(added.project, found)!;
          const id = added.dialogueIds[0]!;
          shotSource.dialogues.push(dialogueBaseline(inserted, inserted.dialogues.find(item => item.id === id)!, receiptKey));
          next = added.project;
          mappedDialogues.set(desired.id, id);
          claimedDialogues.add(id);
          rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'add', shotId: found, targetId: id,
            timing: timing(inserted.dialogues.find(item => item.id === id)!) });
        } catch (error) {
          rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'conflict', shotId: found, targetId: null,
            details: [errorText(error)] });
        }
        continue;
      }
      const baseline = shotSource.dialogues.find(item => item.dialogueId === lineId);
      const actual = currentShot.dialogues.find(item => item.id === lineId);
      if (!baseline || !actual || claimedDialogues.has(lineId) || duplicateDialogues.has(lineId)) {
        rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, status: 'conflict', shotId: found, targetId: lineId,
          details: ['该对白未归属此已生成镜头，或已被另一行认领。'] });
        continue;
      }
      claimedDialogues.add(lineId);
      mappedDialogues.set(desired.id, lineId);
      const guard = matchesGenesisDialogueBaseline(currentShot, actual, baseline);
      const explicitSpans = fresh.overrides.dialogueDurationByDraftRowId ?? {};
      const explicitSpan = explicitSpans[draft.draftRowId];
      const estimate = request.reestimateDialogueTiming && actual.audioDurationMode !== 'manual' &&
        !actual.audioClipId && !actual.preparedAudio;
      const timingRequested = explicitSpan !== undefined || estimate;
      const startMs = explicitSpan !== undefined && block.dialogues.filter(item => item.ordinal < draft.ordinal)
        .every(item => explicitSpans[item.draftRowId] !== undefined) ? desired.startMs : actual.startMs;
      const incomingTime = { startMs, endMs: startMs + (explicitSpan ?? desired.endMs - desired.startMs) };
      const statuses = [classify(baseline.text, actual.text, desired.text), timingRequested
        ? classify({ startMs: baseline.startMs, endMs: baseline.endMs }, timing(actual), incomingTime)
        : 'noop'];
      const issues: string[] = [];
      const targetEvidence = sourceEdit?.targets.find(row => row.shotId === found && row.dialogueId === lineId);
      const inDialogueScope = !scope || includesProperty('dialogue') && (!sourceEdit || !!targetEvidence) &&
        inList(scope.layerIds, actual.speakerLayerId) && inList(scope.dialogueIds, lineId) &&
        within(actual.startMs, actual.endMs) && (!timingRequested || within(incomingTime.startMs, incomingTime.endMs));
      const lockedSpeaker = scope && currentShot.layers.some(layer => layer.id === actual.speakerLayerId && layer.locked);
      const allowed = inDialogueScope && !lockedSpeaker && (!selected || selected.has(rowKey));
      if (lockedSpeaker) issues.push('角色图层已锁定，保留原对白。');
      if (!inDialogueScope) {
        rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, shotId: found, targetId: lineId,
          status: 'retained', timing: timing(actual), details: ['对白或属性在返工范围之外。'] });
        continue;
      }
      if (statuses[0] === 'conflict') issues.push('对白文字也被手改，保留原文。');
      if (statuses[1] === 'conflict') issues.push('对白时间也被手改，保留当前时间。');
      let speakerUpdate: ReturnType<typeof sourceSpeaker> | undefined;
      try {
        const target = sourceSpeaker(temporary, currentShot, shotSource, desired);
        const status = classify({ characterId: baseline.characterId, speakerType: baseline.speakerType,
          speakerLayerId: baseline.speakerLayerId }, speaker(actual), target);
        statuses.push(status);
        if (status === 'update') {
          if (scope || actual.audioClipId || actual.preparedAudio) issues.push('更换说话人会影响已选配音，保留当前说话人和配音。');
          else speakerUpdate = target;
        } else if (status === 'conflict') issues.push('说话对象也被手动修改，保留当前绑定。');
      } catch (error) { issues.push(errorText(error)); }
      let applied = false;
      let confirmedAudioAssetId: string | undefined;
      if (allowed && (statuses[0] === 'update' || speakerUpdate)) {
        try {
          const mapped = speakerUpdate;
          next = dialogues.update(next, {
            shotId: found, dialogueId: lineId, ...(statuses[0] === 'update' ? { text: desired.text } : {}),
            ...(mapped ? { characterId: mapped.characterId ?? undefined, speakerType: mapped.speakerType,
              speakerLayerId: mapped.speakerLayerId ?? undefined, useAutomaticSpeaker: mapped.speakerLayerId === undefined } : {}),
          });
          if (mapped?.speakerLayerId === null) {
            const current = shotAt(next, found)!;
            next = patchShot(next, { ...current, dialogues: current.dialogues.map(line => line.id === lineId ? { ...line, speakerLayerId: null } : line) });
          }
          if (statuses[0] === 'update') {
            baseline.text = desired.text;
            if (targetEvidence) baseline.sourceRevision = targetEvidence.revision;
          }
          if (mapped) Object.assign(baseline, mapped);
          applied = true;
        } catch (error) { issues.push(errorText(error)); }
      }
      if (allowed && requestedAudio && (!scope || includesProperty('dialogue'))) {
        try {
          if (unavailableRecordings?.has(requestedAudio)) throw new Error('所选补录文件不可用，保留本句待补录。');
          if (!scheduledAudio || scheduledAudio.assetId !== requestedAudio)
            throw new Error(draft.issueMessage ?? '所选补录音频未就绪，未写入。');
          const latestShot = shotAt(next, found)!;
          const line = latestShot.dialogues.find(item => item.id === lineId)!;
          const bound = latestShot.audioClips.find(item => item.id === line.audioClipId);
          const recordedLength = scheduledAudio.endMs - scheduledAudio.startMs;
          if (bound && missingRecording?.shotId === found && missingRecording.dialogueId === line.id &&
              missingRecording.clipId === bound.id && missingRecording.assetId === bound.assetId) {
            if (issues.length || !scope || requestedLine !== line.id || requestedAudio !== missingRecording.replacementAssetId ||
                line.voiceSplice || line.preparedAudio || requestedAudio === bound.assetId || bound.role !== 'dialogue' ||
                bound.muted || bound.volume === 0 || recordedLength !== bound.endMs - bound.startMs ||
                scheduledAudio.offsetMs !== bound.offsetMs || !within(bound.startMs, bound.endMs))
              throw new Error('补录必须保留原对白时段，且不能覆盖手修或局部换录。');
            const repaired = dialogues.bindAudio(next, { shotId: found, dialogueId: line.id, assetId: requestedAudio,
              preserveClipSettings: true, sourceStartMs: scheduledAudio.offsetMs, sourceEndMs: scheduledAudio.offsetMs + recordedLength });
            const checked = shotAt(repaired, found)?.dialogues.find(item => item.id === lineId);
            if (checked?.audioClipId !== bound.id || checked.startMs !== line.startMs || checked.endMs !== line.endMs)
              throw new Error('补录会改变现有轨道或字幕时段，请在对白工具核对。');
            next = repaired;
            applied = true;
          } else if (bound) {
            if (bound.assetId !== requestedAudio || bound.offsetMs !== scheduledAudio.offsetMs ||
                bound.endMs - bound.startMs !== recordedLength)
              throw new Error('本句已有正式录音，未覆盖；请用对白工具明确替换。');
            // A legacy journal may have lost the formal line ID, not the
            // recording. Only acknowledge an explicitly mapped, scoped match.
            if (requestedLine === lineId && within(bound.startMs, bound.endMs))
              confirmedAudioAssetId = requestedAudio;
          } else {
            if (line.preparedAudio) throw new Error('本句已有待用录音，未覆盖。');
            if (line.endMs <= line.startMs || !within(line.startMs, line.startMs + recordedLength))
              throw new Error('录音超出授权时段或对白未定时；请先单独安排对白。');
            // Bind through the ordinary dialogue service; this scoped operation
            // must not move subtitles or shift anchored performance keys.
            const timed = dialogues.update(next, { shotId: found, dialogueId: line.id, audioDurationMode: 'manual' });
            next = dialogues.bindAudio(timed, { shotId: found, dialogueId: line.id, assetId: requestedAudio,
              sourceStartMs: scheduledAudio.offsetMs, sourceEndMs: scheduledAudio.offsetMs + recordedLength });
            applied = true;
          }
        } catch (error) { issues.push(errorText(error)); }
      }
      if (scope && statuses[1] === 'update') issues.push('局部返工不移动对白时段或其关联轨道；请单独确认对白重定时。');
      if (!scope && allowed && statuses[1] === 'update') {
        try {
          const wouldRetimeRecording = actual.audioClipId &&
            (actual.audioDurationMode !== 'manual' || actual.startMs !== incomingTime.startMs);
          if (wouldRetimeRecording || actual.preparedAudio || currentShot.timelineEvents.some(event =>
            event.type === 'mouth-pose' && event.origin === 'manual' && event.dialogueId === lineId &&
            (event.startMs < incomingTime.startMs || event.endMs > incomingTime.endMs))) {
            throw new Error('保留当前配音、裁切或手工口型；请在时间轴明确调整这条对白。');
          }
          next = dialogues.setTiming(next, { shotId: found, dialogueId: lineId, ...incomingTime,
            preserveDurationMode: estimate && explicitSpan === undefined });
          Object.assign(baseline, incomingTime);
          applied = true;
        } catch (error) { issues.push(errorText(error)); }
      }
      if (applied && request.revisionKey) baseline.confirmationReceipt = receiptKey;
      if (applied && guard) {
        const updatedShot = shotAt(next, found)!;
        baseline.snapshot = dialogueSnapshot(updatedShot, updatedShot.dialogues.find(entry => entry.id === lineId)!);
      }
      const lineStatus = applied ? 'update' : issues.length ? 'conflict'
        : statuses.some(status => status === 'update' || status === 'retained') ? 'retained' : 'noop';
      if (request.revisionKey && !scope && allowed && guard && lineStatus === 'noop')
        confirmedUnchanged.push(() => { baseline.confirmationReceipt = receiptKey; });
      rows.push({ key: rowKey, kind: 'dialogue', label: lineLabel, shotId: found, targetId: lineId,
        status: lineStatus,
        timing: timing(shotAt(next, found)!.dialogues.find(line => line.id === lineId)!),
        ...(confirmedAudioAssetId && !issues.length ? { confirmedAudioAssetId } : {}),
        ...(issues.length ? { details: issues } : {}) });
    }

    const claimedPerformances = new Set<string>();
    const unclaimedEnsembles = [...shotSource.ensembleGroups ?? []];
    // Follow uses the accepted actor motion in this Shot, including a move
    // written after the camera instruction. Preserve the report's script order.
    const performanceOrder = new Map(block.performances.map((row, i) => ['performance:' + row.directiveId, i]));
    const firstPerformance = rows.length;
    const performances = [...block.performances].sort((a, b) =>
      Number(a.cameraPreset === 'follow') - Number(b.cameraPreset === 'follow'));
    for (const row of performances) {
      const rowKey = 'performance:' + row.directiveId;
      if (row.status === 'skipped') continue;
      const rowLabel = row.raw || row.actionLabel;
      const receiptKey = snapshot([revision, found, rowKey]);
      const requested = request.performances?.[row.directiveId];
      const replayed = requested === null ? shotSource.performances.find(item => item.creationReceipt === receiptKey) : undefined;
      const remembered = requested === undefined ? shotSource.performances.find(item =>
        item.confirmationReceipt === receiptKey || item.creationReceipt === receiptKey) : undefined;
      const oldId = replayed?.id ?? remembered?.id ?? requested;
      const directive = fresh.parsed.performances.find(item => item.directiveId === row.directiveId);
      const isAbsolute = directive?.shotTimeMs !== undefined;
      const lineId = isAbsolute ? null : row.dialogueId ? mappedDialogues.get(row.dialogueId) : undefined;
      const baseRow = oldId ? shotSource.performances.find(item => item.id === oldId) : undefined;
      const addRow = (status: GenesisScriptUpdateStatus, details?: string[], targetId = oldId ?? null,
        coverage?: PlannedPerformanceRow['anchorCoverage']) => rows.push({
        key: rowKey, label: rowLabel, kind: 'performance', status, shotId: found, targetId,
        ...(details?.length ? { details } : {}), ...(coverage ? { anchorCoverage: coverage } : {}),
        ...(status === 'ambiguous' ? { candidates: shotSource.performances.map(item => ({
          id: item.id, label: item.events.map(event => shotAt(next, found)!.timelineEvents.find(entry => entry.id === event.id)?.type).filter(Boolean).join(' / ') || '运镜／关键帧',
        })) } : {}),
      });
      if (selected && !selected.has(rowKey) || scope && !includesProperty(row.property ?? 'other')) {
        addRow('retained');
        continue;
      }
      if (row.property === 'ensemble-recipe') {
        const group = row.ensembleGroup;
        const trigger = group?.triggerDialogueId;
        const triggerId = trigger ? mappedDialogues.get(trigger) : null;
        const current = shotAt(next, found)!;
        const mappedSlots = Object.entries(group?.slots ?? {}).map(([slot, layerId]) =>
          [slot, resolveEnsembleSlot(temporary, current, shotSource, layerId)] as const);
        if (scope && ((scope.dialogueIds && triggerId !== undefined && !inList(scope.dialogueIds, triggerId)) ||
          (scope.layerIds && mappedSlots.some(([, layerId]) => layerId !== undefined && !inList(scope.layerIds, layerId))) ||
          (row.startMs != null && row.endMs != null && !within(row.startMs, row.endMs)))) {
          addRow('retained');
          continue;
        }
        const signature = group && triggerId !== undefined && mappedSlots.every(([, layerId]) => !!layerId)
          ? ensembleSignature(fresh, row, triggerId, Object.fromEntries(mappedSlots.map(([slot, layerId]) => [slot, layerId!]))) : null;
        const index = signature === null ? -1 : unclaimedEnsembles.indexOf(signature);
        if (index >= 0) {
          unclaimedEnsembles.splice(index, 1);
          addRow('noop');
          continue;
        }
        // A single-layer receipt cannot safely remove or replace a whole marker group.
        addRow('conflict', [row.issueMessage ?? '此多人配方变更或缺少原组归属；请在原镜头编辑配方组。']);
        continue;
      }
      if (row.status !== 'ready' || lineId === undefined) {
        addRow('conflict', [row.issueMessage ?? '先明确关联的对白，本行表演不变。']);
        continue;
      }
      if (oldId === undefined) { addRow('ambiguous', ['请明确对应哪项已生成表演，或选择新增。']); continue; }
      if (conflictsWithReceipt(shotSource.performances, item => item.id, oldId, receiptKey)) {
        addRow('conflict', ['此剧本版本已确认不同表演对应，保留原归属。']);
        continue;
      }
      if (oldId && (!baseRow || claimedPerformances.has(oldId) || duplicatePerformances.has(oldId))) {
        addRow('conflict', ['表演不属于此剧本镜头，或已被另一指令认领。']);
        continue;
      }
      if (oldId) claimedPerformances.add(oldId);
      const currentTarget = shotAt(next, found)!;
      const mappedTarget = resolveMappedLayer(temporary, currentTarget, shotSource, row.layerId);
      const stableTarget = mappedTarget !== undefined && mappedTarget === baseRow?.layerId;
      if (scope) {
        const existingEvents = currentTarget.timelineEvents.filter(event => baseRow?.events.some(saved => saved.id === event.id));
        const anchors = (currentTarget.dialogueAnchors ?? []).filter(anchor => baseRow?.anchors?.some(saved => saved.id === anchor.id));
        const rangeFits = existingEvents.every(event => within(event.startMs, event.endMs)) &&
          (!scope.window || existingEvents.length > 0 || anchors.length > 0 && within(row.startMs, row.endMs));
        if (!baseRow || !inList(scope.layerIds, mappedTarget) || !inList(scope.dialogueIds, lineId) || !rangeFits ||
          !includesProperty(row.property ?? 'other') ||
          existingEvents.some(event => !includesProperty(propertyOfType(event.type) ?? 'other'))) {
          addRow('retained', ['动作、角色、对白、时段或属性在授权返工范围之外。']);
          continue;
        }
      }
      const overwrite = !!(scope?.overwritePerformanceIds?.includes(baseRow?.id ?? '') && stableTarget);
      if (directive?.positionReference) {
        if (selected && !selected.has(rowKey)) { addRow('retained'); continue; }
        addRow('conflict', ['不会用剧本预览位置覆盖存量镜头的相对走位；请在时间轴检查当前参照对象后调整。']);
        continue;
      }
      const sameIntent = stableTarget && baseRow?.intent === performanceIntent(fresh, row, lineId) &&
        (baseRow.recipeSignature === undefined || baseRow.recipeSignature === recipeSignature(fresh, row));
      if (sameIntent) {
        if (row.cameraPreset !== 'follow') {
          if (request.revisionKey && !scope && baseRow && cleanPerformance(shotAt(project, found)!, baseRow))
            confirmedUnchanged.push(() => { baseRow.confirmationReceipt = receiptKey; });
          addRow('noop'); continue;
        }
        if (isAbsolute || scope || !cleanPerformance(shotAt(project, found)!, baseRow)) {
          addRow('retained', ['已保留现有跟拍机位。若演员走位有变，请核对手调关键帧和跟拍范围。']);
          continue;
        }
      }
      if (selected && !selected.has(rowKey)) { addRow('retained'); continue; }
      if (baseRow && !stableTarget) {
        addRow('conflict', ['表演目标已改变或无法唯一映射；原表演和手工关键帧不变。请在时间轴移动，或明确新增表演。']);
        continue;
      }
      try {
        const current = currentTarget;
        const original = shotAt(project, found)!;
        const currentLine = lineId ? current.dialogues.find(line => line.id === lineId) : undefined;
        const temporaryLine = lineId ? temporary.dialogues.find(line => line.id === row.dialogueId) : undefined;
        if (lineId && (!currentLine || !temporaryLine)) throw new Error('无法读取对应对白的正式时间。');
        if (isAbsolute && (row.cameraKeyTimes?.length || row.motionKeys?.length || row.motionKeyTimes?.length)) {
          throw new Error('此镜头时间节拍包含没有明确归属的关键帧；请保留现状并在时间轴精修。');
        }
        const edge = directive?.anchor ?? (row.directiveId.startsWith('director:') ? 'end' : 'start');
        const delta = currentLine && temporaryLine
          ? edge === 'end' ? currentLine.endMs - temporaryLine.endMs : currentLine.startMs - temporaryLine.startMs : 0;
        if (row.cameraKeyTimes?.length) {
          if (scope) throw new Error('局部表演返工保留既有运镜；运镜须单独确认。');
          if (!lineId) throw new Error('相机精修需要已确认的关键帧归属。');
          if (row.cameraPreset === 'follow' && !mappedTarget) throw new Error('无法确认跟拍的原演员，请保留已有机位。');
          const changed = applyScriptCamera(next, current, original, { ...row, layerId: mappedTarget ?? null }, baseRow, row.startMs! + delta,
            edge, lineId, directive?.cameraAmplitude);
          if (sameIntent && snapshot(current.camera) === snapshot(shotAt(changed.project, found)?.camera)) {
            if (request.revisionKey && !scope && baseRow && cleanPerformance(original, baseRow))
              confirmedUnchanged.push(() => { baseRow.confirmationReceipt = receiptKey; });
            addRow('noop'); continue;
          }
          next = changed.project;
          const entry = performanceBaseline(fresh, shotAt(next, found)!, changed.row, baseRow?.id ?? crypto.randomUUID(),
            baseRow?.creationReceipt ?? receiptKey);
          if (request.revisionKey) entry.confirmationReceipt = receiptKey;
          if (baseRow) Object.assign(baseRow, entry);
          else shotSource.performances.push(entry);
          addRow(baseRow ? 'update' : 'add', undefined, entry.id, changed.row.anchorCoverage);
          continue;
        }
        const targetLayer = mappedTarget;
        if (!targetLayer || current.layers.find(layer => layer.id === targetLayer)?.locked) throw new Error('没有唯一可编辑的原表演图层。');
        if (baseRow && row.recipeId && row.motionKeys?.length) {
          const layer = current.layers.find(item => item.id === targetLayer)!;
          if (!currentLine) throw new Error('配方关键帧精修需要已确认的关键帧归属。');
          if (scope) {
            const owners = new Set(baseRow.anchors?.map(anchor => anchor.id));
            const currentKeys = rootKeys(layer).filter(({ key }) => key.dialogueAnchorId && owners.has(key.dialogueAnchorId));
            if (currentKeys.some(({ key, property }) => !within(key.timeMs, key.timeMs) || !includesProperty(property)))
              throw new Error('旧关键帧超出授权时段或属性，保留原表演。');
          }
          if (scope && (!row.motionKeys.every(key => within(key.timeMs + delta, key.timeMs + delta) &&
            key.properties.every(includesProperty)) || !within(row.startMs == null ? undefined : row.startMs + delta,
              row.endMs == null ? undefined : row.endMs + delta)))
            throw new Error('生成关键帧会越出指定时段或属性，保留现状。');
          const changed = applyScriptMotion(next, current, original, fresh, row, baseRow, layer, currentLine, edge);
          const entry = performanceBaseline(fresh, shotAt(changed.project, found)!, changed.row, baseRow.id, baseRow.creationReceipt);
          if (request.revisionKey) entry.confirmationReceipt = receiptKey;
          Object.assign(baseRow, entry);
          next = changed.project;
          addRow('update', undefined, entry.id, changed.row.anchorCoverage);
          continue;
        }
        if (row.motionKeyTimes?.length || row.motionKeys?.length ||
          (baseRow && (baseRow.keyframeDriven || (!overwrite && !cleanPerformance(original, baseRow))))) {
          throw new Error('表演关键帧归属不足，或原动作已手改；保留当前表演，请在时间轴调整。');
        }
        const incomingIds = new Set(row.eventIds);
        const incoming = temporary.timelineEvents.filter(event => incomingIds.has(event.id));
        const replacing = baseRow ? current.timelineEvents.filter(event => baseRow.events.some(item => item.id === event.id)) : [];
        if (!incoming.length || (baseRow && (incoming.length !== replacing.length || incoming.some((event, index) =>
          event.type !== replacing[index]?.type) || baseRow.layerId !== targetLayer || baseRow.dialogueId !== lineId))) {
          throw new Error('动作结构、目标或对白关联已改变；保留原表演。');
        }
        // Preserve the original Layer/TimelineEvent identity. A freshly planned
        // action on a scratch Stage must not reset manually edited stage geometry.
        const originalLayer = original.layers.find(layer => layer.id === targetLayer)!;
        const freshLayer = temporary.layers.find(layer => layer.id === row.layerId)!;
        if (incoming.some(event => event.type === 'move') &&
          (originalLayer.x !== freshLayer.x || originalLayer.y !== freshLayer.y) ||
          incoming.some(event => event.type === 'scale') &&
          (originalLayer.scaleX !== freshLayer.scaleX || originalLayer.scaleY !== freshLayer.scaleY)) {
          throw new Error('此表演依赖站位或缩放基准，保留当前构图与表演。');
        }
        const newEvents = incoming.map((event, index): TimelineEvent => ({
          ...event, id: replacing[index]?.id ?? event.id, layerId: targetLayer,
          startMs: event.startMs + delta, endMs: event.endMs + delta,
        }));
        if (scope && newEvents.some(event => !within(event.startMs, event.endMs) || !includesProperty(propertyOfType(event.type) ?? 'other')))
          throw new Error('实际生成的动作会越出选定时段或属性，未写入。');
        const other = current.timelineEvents.filter(event => !replacing.some(item => item.id === event.id));
        if (newEvents.some(event => other.some(item => item.layerId === event.layerId &&
          propertyOfType(item.type) === propertyOfType(event.type) && sameWindow(item, event)))) {
          throw new Error('动作区间与已有手工事件冲突，保留当前表演。');
        }
        const stripped = { ...next, shots: next.shots.map(shot => shot.id === found ? { ...current, timelineEvents: other } : shot) };
        const guard = validatePresetApplication(stripped, found, targetLayer, newEvents);
        if (!guard.ok) throw new Error(guard.errors.join(' '));
        const eventIds = newEvents.map(event => event.id);
        const replacements = new Map(newEvents.map(event => [event.id, event]));
        const edited = { ...current, timelineEvents: baseRow ? current.timelineEvents.map(event => replacements.get(event.id) ?? event)
          : [...other, ...newEvents],
          dialogueAnchors: current.dialogueAnchors?.map(anchor => anchor.target.kind === 'event' && eventIds.includes(anchor.target.eventId)
            ? { ...anchor, edge } : anchor) };
        const real = { ...row, dialogueId: lineId, shotId: found, layerId: targetLayer, eventIds, anchor: edge };
        let coverage: PlannedPerformanceRow['anchorCoverage'];
        const linked = baseRow || isAbsolute ? patchShot(next, edited) : ProjectSchema.parse(captureScriptDialogueAnchors(
          patchShot(next, edited), [real], () => crypto.randomUUID(), (_row, actual) => { coverage = actual; }));
        const entry = performanceBaseline(fresh, shotAt(linked, found)!, { ...real, anchorCoverage: coverage }, baseRow?.id ?? crypto.randomUUID(),
          baseRow?.creationReceipt ?? receiptKey);
        next = linked;
        if (request.revisionKey) entry.confirmationReceipt = receiptKey;
        if (baseRow) Object.assign(baseRow, entry);
        else shotSource.performances.push(entry);
        addRow(baseRow ? 'update' : 'add', undefined, entry.id, coverage);
      } catch (error) { addRow('conflict', [errorText(error)]); }
    }

    const shrink = deferredShrinks.get(found);
    if (shrink) {
      const row = rows[shrink.rowIndex]!;
      try {
        next = shots.setDuration(next, found, shrink.durationMs);
        shotSource.durationMs = shrink.durationMs;
        shotSource.scriptDurationMs = declaredDuration;
        rows[shrink.rowIndex] = { ...row, status: 'update' };
      } catch (error) {
        rows[shrink.rowIndex] = { ...row, status: row.status === 'update' ? 'update' : 'conflict',
          details: [...row.details ?? [], errorText(error)] };
      }
    }

    if (performances.some(row => row.cameraPreset === 'follow')) {
      const reports = rows.splice(firstPerformance);
      rows.push(...reports.sort((a, b) => (performanceOrder.get(a.key) ?? Infinity) - (performanceOrder.get(b.key) ?? Infinity)));
    }

    // Only unchanged baseline events may follow an accepted dialogue timing
    // edit into a new baseline. Hand-edited/missing actions stay protected.
    const current = shotAt(next, found)!;
    for (const perf of shotSource.performances) {
      if (claimedPerformances.has(perf.id) && perf.intent && rows.some(row => row.targetId === perf.id && row.status === 'update')) continue;
      const original = shotAt(project, found)!;
      if (cleanPerformance(original, perf)) {
        perf.events = perf.events.map(event => {
          const actual = current.timelineEvents.find(entry => entry.id === event.id);
          return actual ? { id: event.id, snapshot: snapshot(actual) } : event;
        });
        perf.anchors = perf.anchors?.map(saved => {
          const actual = current.dialogueAnchors?.find(anchor => anchor.id === saved.id);
          return actual ? { id: saved.id, snapshot: anchorSnapshot(current, actual) } : saved;
        });
      }
    }
    if (snapshot(live) !== snapshot(current)) changedShotIds.add(found);

    for (const baseline of [...shotSource.dialogues]) {
      if (claimedDialogues.has(baseline.dialogueId)) continue;
      const actual = shotAt(next, found)!.dialogues.find(item => item.id === baseline.dialogueId);
      if (!actual) continue;
      const removeRow: GenesisScriptUpdateRow = { key: 'remove:' + actual.id, kind: 'dialogue', label: actual.text, status: 'remove-candidate',
        shotId: found, targetId: actual.id, details: ['新剧本未认领这条生成对白；默认保留。'] };
      if (scope || !removals.has(actual.id) || (selected && !selected.has(removeRow.key))) { rows.push(removeRow); continue; }
      if (block.dialogues.some(draft => {
        const key = 'dialogue:' + draft.draftRowId;
        return rows.some(row => row.key === key && (row.status === 'conflict' || row.status === 'ambiguous'));
      }) || baseline.snapshot !== dialogueSnapshot(shotAt(next, found)!, actual)) {
        rows.push({ ...removeRow, status: 'conflict', details: ['存在未解决的对应项或此对白含手工改动，保留原对白。'] }); continue;
      }
      try {
        next = dialogues.remove(next, found, actual.id);
        shotSource.dialogues = shotSource.dialogues.filter(item => item.dialogueId !== actual.id);
        changedShotIds.add(found);
        rows.push({ ...removeRow, status: 'remove', details: undefined });
      } catch (error) { rows.push({ ...removeRow, status: 'conflict', details: [errorText(error)] }); }
    }

    for (const baseline of [...shotSource.performances]) {
      if (claimedPerformances.has(baseline.id) || !baseline.events.length && !baseline.keyframeDriven ||
        rows.some(row => row.targetId === baseline.id && row.status === 'add')) continue;
      const key = 'remove:' + baseline.id;
      const removeRow: GenesisScriptUpdateRow = { key, kind: 'performance', label: '未认领的已生成表演', status: 'remove-candidate',
        shotId: found, targetId: baseline.id, details: ['新剧本未认领该表演；默认保留。'] };
      if (scope || !removals.has(baseline.id) || (selected && !selected.has(key))) { rows.push(removeRow); continue; }
      const currentShot = shotAt(next, found)!;
      const cameraAnchor = currentShot.dialogueAnchors?.find(item => item.target.kind === 'camera' &&
        baseline.anchors?.some(saved => saved.id === item.id));
      if (!cleanPerformance(currentShot, baseline) || (baseline.keyframeDriven && !cameraAnchor) ||
        rows.some(row => row.kind === 'performance' && row.shotId === found &&
        (row.status === 'ambiguous' || row.status === 'conflict')) ||
        currentShot.layers.find(layer => layer.id === baseline.layerId)?.locked) {
        rows.push({ ...removeRow, status: 'conflict', details: ['表演含非独占关键帧、手工改动或目标已锁定，保留原表演。'] }); continue;
      }
      try {
        next = patchShot(next, { ...currentShot, timelineEvents: currentShot.timelineEvents.filter(event =>
          !baseline.events.some(item => item.id === event.id)),
          ...(cameraAnchor && currentShot.camera ? { camera: { ...currentShot.camera,
            keys: currentShot.camera.keys.filter(key => key.dialogueAnchorId !== cameraAnchor.id) } } : {}),
          dialogueAnchors: currentShot.dialogueAnchors?.filter(anchor => !baseline.anchors?.some(saved => saved.id === anchor.id)) });
        shotSource.performances = shotSource.performances.filter(item => item.id !== baseline.id);
        changedShotIds.add(found);
        rows.push({ ...removeRow, status: 'remove', details: undefined });
      } catch (error) { rows.push({ ...removeRow, status: 'conflict', details: [errorText(error)] }); }
    }
    if (cleanShot) shotSource.snapshot = snapshot(shotAt(next, found)!);
    if (request.revisionKey && changedShotIds.has(found)) shotSource.confirmationReceipt = receipt;
    else if (request.revisionKey && applyShot && cleanShot && rows.some(row => row.key === key && row.status === 'noop' && !row.details?.length))
      confirmedUnchanged.push(() => { shotSource.confirmationReceipt = receipt; });
  }

  for (const baseline of [...nextSource.shots]) {
    if (claimed.has(baseline.shotId)) continue;
    const live = shotAt(next, baseline.shotId);
    if (!live) continue;
    const row: GenesisScriptUpdateRow = { key: 'remove:' + live.id, kind: 'shot', label: live.name, status: 'remove-candidate',
      shotId: live.id, targetId: live.id, details: ['新剧本未认领此镜头；默认保留。'] };
    if (scope || !removals.has(live.id) || (selected && !selected.has(row.key))) { rows.push(row); continue; }
    if (baseline.snapshot !== snapshot(live) || rows.some(item => item.kind === 'shot' && item.status === 'ambiguous')) {
      rows.push({ ...row, status: 'conflict', details: ['镜头含人工改动或存在未解决的镜头对应，保留作品。'] });
      continue;
    }
    // Whole-Shot removal must not leave saved original-work evidence orphaned.
    // The causal review path can shorten a verified occurrence, but does not
    // infer a replacement target for an authored adaptation link.
    if (project.genesisScriptSources?.some(item => item.adaptationBindings?.some(binding => binding.shotId === live.id))) {
      rows.push({ ...row, status: 'conflict', details: ['镜头仍有原著依据绑定；请先明确合法迁移目标，保留原版。'] });
      continue;
    }
    try {
      next = shots.remove(next, live.id);
      nextSource.shots = nextSource.shots.filter(item => item.shotId !== live.id);
      changedShotIds.add(live.id);
      rows.push({ ...row, status: 'remove', details: undefined });
    } catch (error) { rows.push({ ...row, status: 'conflict', details: [errorText(error)] }); }
  }

  if (scope && operationKey && next !== project) {
    const shotIds = project.shots.filter(before => snapshot(before) !== snapshot(shotAt(next, before.id))).map(shot => shot.id);
    const changes = rehearsalChanges(project, { ...project, shots: next.shots }, shotIds);
    if (changes.length) {
      const previousRows: NonNullable<ScriptReworkReceipt['previousRows']> = rows.flatMap(row => {
        if (row.status !== 'update' || row.kind === 'shot' || !row.shotId || !row.targetId) return [];
        const a = source.shots.find(shot => shot.shotId === row.shotId), b = nextSource.shots.find(shot => shot.shotId === row.shotId);
        const old = row.kind === 'dialogue' ? a?.dialogues.find(entry => entry.dialogueId === row.targetId) : a?.performances.find(entry => entry.id === row.targetId);
        const updated = row.kind === 'dialogue' ? b?.dialogues.find(entry => entry.dialogueId === row.targetId) : b?.performances.find(entry => entry.id === row.targetId);
        // Baseline builders may explicitly carry undefined optional fields.
        // Receipts store their canonical persisted shape, not in-memory placeholders.
        return [{ shotId: row.shotId, kind: row.kind, id: row.targetId,
          ...(old ? { before: JSON.parse(snapshot(old)) } : {}),
          ...(updated ? { after: JSON.parse(snapshot(updated)) } : {}) }];
      });
      const receipt = ScriptReworkReceiptSchema.parse({ id: scope.operationId ?? crypto.randomUUID(), operationKey, scope,
        changedShotIds: shotIds, changes, previousRows });
      if (new TextEncoder().encode(JSON.stringify(receipt)).byteLength > 256_000) throw new Error('返工记录过大，请缩小选区。');
      nextSource.reworkReceipts = [...(source.reworkReceipts ?? []).slice(-23), receipt];
      receiptId = receipt.id;
    }
  }
  if (scope && next === project) return result(project);
  if (changedShotIds.size) for (const confirm of confirmedUnchanged) confirm();
  const changedProvenance = snapshot(source) !== snapshot(nextSource);
  if (changedProvenance || next !== project) {
    next = ProjectSchema.parse({ ...next, updatedAt: new Date().toISOString(),
      genesisScriptSources: project.genesisScriptSources!.map(item => item.id === source.id ? nextSource : item) });
  }
  // All local rework is scoped to the live take, including a first recording.
  return result(scope ? preserveShotTakes(project, next) : next);
}

export function applyGenesisScriptUpdate(current: Project, plan: GenesisScriptUpdatePlan): Project {
  if (current !== plan.baseProject && snapshot(current) !== snapshot(plan.baseProject)) throw new Error('工程已变更，请重新预览剧本差异。');
  return plan.changed ? plan.project : current;
}

/** Re-freeze only freshly adopted Shots after Main commits real artwork IDs. */
export function settleGenesisScriptMaterialization(project: Project, sourceId: string,
  createdShotIds: readonly string[], planned?: Project): Project {
  if (!createdShotIds.length && !planned) return project;
  const adopted = new Set(createdShotIds);
  return { ...project, genesisScriptSources: project.genesisScriptSources?.map(source => source.id !== sourceId
    ? source : { ...source, shots: source.shots.map(entry => {
      const actual = shotAt(project, entry.shotId);
      if (!actual) return entry;
      if (adopted.has(entry.shotId)) return { ...entry, snapshot: snapshot(actual), background: backgroundBaseline(actual) };
      const before = planned && shotAt(planned, entry.shotId);
      if (!before) return entry;
      const beforeBackground = backgroundBaseline(before);
      return {
        ...entry,
        ...(entry.snapshot === snapshot(before) ? { snapshot: snapshot(actual) } : {}),
        ...(entry.background && beforeBackground?.layerId === entry.background.layerId &&
          beforeBackground.snapshot === entry.background.snapshot ? { background: backgroundBaseline(actual) } : {}),
      };
    }) }) };
}
