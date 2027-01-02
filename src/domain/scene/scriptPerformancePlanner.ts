import { validateProjectEdit, withValidatedProjectBatch } from '../editor-project-edit';
import { shotTakeOverrides } from '../services/RehearsalChanges';
import type { ScriptDirection } from '../models/directorStyle';
import { hasActiveDirectorPreferences, resolveScopedDirectorPreferences } from './director-preferences';
import { applyDirectorStylePass, resolveDirectorStyle } from './director-style-pass';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { PROJECT_WIDTH, PROJECT_HEIGHT } from '../constants';
import { captureScriptDialogueAnchors, type ScriptAnchorCoverage } from '../services/DialogueAnchorService';
import {
  actionRecipeBindingOptions,
  applyActionRecipe,
  applyPresetEvents,
  createPresetEvents,
  getActionPreset,
  propertyOfType,
  type ActionRecipeBindings,
  type CreatePresetEventsParams,
} from '../actions';
import {
  ProjectSchema,
  type AudioAsset,
  type Character,
  type Project,
  type TimelineEvent,
} from '../models';
import type { ActionRecipe } from '../models/actionRecipe';
import { applyEnsembleRecipe, ensembleRecipeTimeRange } from '../actions/ensemble-recipe';
import {
  AutoSubtitleAudioService,
  canScheduleUnvoicedDialogue,
  dialogueDraftSpeakerKey,
  matchDialogueAudioRows,
  reconcileDialogueDraftRows,
  type DialogueAudioSchedulePlan,
  type ApplyDialogueAudioScheduleResult,
  type DialogueAudioMatchReport,
  type DialogueAudioMatchRequest,
  type DialogueAudioMatchRow,
  type DialogueDraftRowSeed,
  type StableDialogueDraftRow,
} from '../services/AutoSubtitleAudioService';
import {
  DEFAULT_CAMERA_PRESET_DURATION_MS,
  applyCameraMotionPreset,
  planCameraMotionPreset,
} from '../camera-motion-presets';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { DialogueService } from '../services/DialogueService';
import { layerCompositeKeyPropertiesAtTime, layerCompositeKeyTimes } from '../services/LayerMotionService';
import { ShotService } from '../services/ShotService';
import { normalizeSceneResourceName } from './sceneResolver';
import { frameDurationMs, snapToFrame } from '../timeline/frame-grid';
import { userMotionPresetRange } from '../user-motion-presets';
import { validatePresetApplication } from '../validators';
import {
  isAutoScenePlanStale,
  planAutoScenes,
  type AutoScenePlan,
  type AutoSceneStaleCheckResult,
  type PlanAutoScenesOptions,
  type PlannedSceneBlock,
  type ScenePlanOverrides,
} from './scenePlanner';
import {
  BASIC_PERFORMANCE_PRESET_IDS,
  PERFORMANCE_ACTION_LABELS,
  parseScriptPerformanceScenes,
  parseScriptSceneInput,
  type ParsedPerformanceDirective,
  type ParseScriptPerformanceResult,
  type ScriptDialogueDraftLine,
} from './scriptPerformanceInput';

const DEFAULT_CHARACTER_ACTION_DURATION_MS = 1_000;

const PROPERTY_LABELS: Readonly<Record<string, string>> = {
  position: '位置',
  scale: '缩放',
  opacity: '透明度',
  expression: '表情',
  flip: '翻转',
  visibility: '可见性',
  'character-action': '角色动作',
  camera: '运镜',
};

export interface ScriptDialogueAudioOverride {
  /** Explicit audio asset id, or `null` to skip audio for this dialogue line. */
  readonly audioAssetId?: string | null;
  readonly sourceStartMs?: number;
  readonly sourceEndMs?: number;
  /** Optional speaker key guard so speaker edits do not inherit stale audio overrides. */
  readonly speakerKey?: string;
}

export interface ScriptPerformanceOverrides {
  readonly scene?: ScenePlanOverrides;
  /** Quick workspace: valid lines without a voice or explicit duration enter the formal pending lane. */
  readonly pendingUnvoiced?: boolean;
  /** New episode drafts may time ordinary, unrecorded speech using the native rehearsal estimate. */
  readonly rehearseUnvoicedBlocks?: readonly number[];
  /** Quick workspace: keep draft row addresses during a temporary header error. */
  readonly retainInvalidHeaderDrafts?: boolean;
  /** Explicit subtitle duration in ms, only for rows without audio. */
  readonly dialogueDurationByDraftRowId?: Readonly<Record<string, number>>;
  /** Per stable `draftRowId` manual audio pick / source range. */
  readonly audioByDraftRowId?: Readonly<Record<string, ScriptDialogueAudioOverride>>;
  /** Explicit directive IDs excluded by the user/CLI to confirm a valid subset. */
  readonly excludedDirectiveIds?: readonly string[];
  /** Optional explicit recipe step bindings keyed by directiveId. */
  readonly recipeBindingsByDirectiveId?: Readonly<Record<string, ActionRecipeBindings>>;
  /** Episode input can bind a textual recipe slot to a concrete saved recipe. */
  readonly recipeByName?: Readonly<Record<string, string>>;
}

export interface PlanScriptPerformanceOptions extends PlanAutoScenesOptions {
  /** Submission-local syntax only, never a prior cast, permission or staging result. */
  readonly preparedSyntax?: (rawInput: string) => ReturnType<typeof parseScriptSceneInput>;
  /** Previous session dialogue draft rows so `draftRowId` stays stable across edits. */
  readonly previousDialogueRows?: readonly StableDialogueDraftRow[];
  readonly previousDialogueRowsAreMapped?: boolean;
  readonly overrides?: ScriptPerformanceOverrides;
  /**
   * When true, shots are extended via `ShotService.setDuration` if a performance
   * directive's end time exceeds the shot duration. Defaults to false so overflows
   * surface as explicit row-level feedback until confirmed.
   */
  readonly extendShotForPerformance?: boolean;
  readonly speechPace?: number;
  readonly direction?: ScriptDirection;
  readonly inheritDirectorPreferences?: boolean;
  readonly directorBaseline?: boolean;
  readonly defaultDurationMs?: number;
  readonly createDraftRowId?: () => string;
  /** Pin audition and offstage dialogue to the staged occurrences. */
  readonly bindSpeakerInstances?: boolean;
  readonly retainScheduledShots?: boolean;
  readonly preparedVoices?: {
    scenes: AutoScenePlan;
    take: (candidate: Project, plan: DialogueAudioSchedulePlan) => ApplyDialogueAudioScheduleResult | undefined;
  };
}

export type PlannedScriptDialogueStatus =
  | 'scheduled'
  | 'draft-unready'
  | 'parse-issue'
  | 'block-skipped';

export interface PlannedScriptDialogueRow {
  readonly draftRowId: string;
  readonly ordinal: number;
  readonly blockIndex: number;
  readonly sourceLineNumber: number;
  readonly speakerName: string;
  readonly speakerType: ScriptDialogueDraftLine['speakerType'];
  readonly characterId?: string;
  readonly text: string;
  readonly status: PlannedScriptDialogueStatus;
  readonly shotId: string | null;
  /** Formal `Dialogue.id` created in the candidate Project (null if not scheduled). */
  readonly dialogueId: string | null;
  readonly audioClipId: string | null;
  readonly audioMatch: DialogueAudioMatchRow | null;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly issueCode: string | null;
  readonly issueMessage: string | null;
}

export type PlannedPerformanceStatus = 'ready' | 'issue' | 'skipped';

export type PlannedPerformanceIssueCode =
  | 'PARSE_ISSUE'
  | 'DIALOGUE_UNRESOLVED'
  | 'DIALOGUE_BLOCK_MISMATCH'
  | 'TARGET_LAYER_UNRESOLVED'
  | 'EXPRESSION_NOT_FOUND'
  | 'CHARACTER_ACTION_NOT_FOUND'
  | 'RECIPE_NOT_FOUND'
  | 'RECIPE_DURATION_OVERRIDE_UNSUPPORTED'
  | 'OUT_OF_SHOT_BOUNDS'
  | 'PROPERTY_CONFLICT'
  | 'CAMERA_PRESET_FAILED'
  | 'VALIDATION_FAILED';

export interface PlannedPerformanceRow {
  readonly directiveId: string;
  readonly blockIndex: number;
  readonly sourceLineNumber: number;
  readonly raw: string;
  readonly dialogueOrdinal: number | null;
  /** Stable preview draftRowId resolved from `dialogueOrdinal`. */
  readonly draftRowId: string | null;
  /** Formal `Dialogue.id` resolved in candidateProject (null if dialogue unscheduled). */
  readonly dialogueId: string | null;
  readonly shotId: string | null;
  readonly shotName: string | null;
  readonly layerId: string | null;
  readonly characterId: string | null;
  readonly speakerName: string | null;
  readonly action: ParsedPerformanceDirective['action'];
  readonly actionLabel: string;
  readonly property: string | null;
  /** Requested cue even if the performance could not be placed. */
  readonly requestedAtMs?: number;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly requiredShotDurationMs: number | null;
  readonly status: PlannedPerformanceStatus;
  readonly eventIds: readonly string[];
  /** Real camera key times written by a camera-motion directive (not TimelineEvents). */
  readonly cameraKeyTimes?: readonly number[];
  readonly cameraPreset?: string;
  readonly recipeId?: string;
  /** Preview-only metadata; the marker still owns the generated group. */
  readonly ensembleGroup?: { readonly slots: Readonly<Record<string, string>>; readonly triggerDialogueId: string | null };
  /** Real root-motion key times written by a recipe motion step. */
  readonly motionKeyTimes?: readonly number[];
  /** Per-property identities actually created at those times. */
  readonly motionKeys?: readonly {
    readonly timeMs: number;
    readonly properties: readonly string[];
  }[];
  readonly anchorCoverage?: ScriptAnchorCoverage;
  readonly issueCode: PlannedPerformanceIssueCode | null;
  readonly issueMessage: string | null;
}

export interface ScriptPerformanceBlockSummary {
  readonly scene: PlannedSceneBlock;
  readonly finalDurationMs: number;
  readonly extendedForAudio: boolean;
  readonly extendedForPerformance: boolean;
  readonly dialogues: readonly PlannedScriptDialogueRow[];
  readonly performances: readonly PlannedPerformanceRow[];
}

export interface ScriptPerformanceStaleCheckToken {
  readonly referencedAudio: readonly {
    readonly id: string;
    readonly durationMs?: number;
    readonly status?: string;
  }[];
  readonly referencedRecipeIds: readonly string[];
  readonly referencedRecipes: readonly {
    readonly id: string;
    readonly snapshotJson: string;
  }[];
  readonly referencedMotionPresets: readonly {
    readonly id: string;
    readonly snapshotJson: string;
  }[];
}

export interface ScriptPerformancePlan {
  readonly adaptationPreview?: ReturnType<typeof import('./museAdaptation').resolveMuseAdaptation>;
  readonly baseProject: Project;
  readonly rawInput: string;
  readonly parsed: ParseScriptPerformanceResult;
  readonly scenePlan: AutoScenePlan;
  readonly dialogueDraftRows: readonly StableDialogueDraftRow[];
  readonly audioMatchReport: DialogueAudioMatchReport;
  readonly blocks: readonly ScriptPerformanceBlockSummary[];
  readonly dialogues: readonly PlannedScriptDialogueRow[];
  readonly performances: readonly PlannedPerformanceRow[];
  /** Preview draftRowId -> formal Dialogue.id mapping in candidateProject. */
  readonly dialogueIdByDraftRowId: Readonly<Record<string, string>>;
  readonly candidateProject: Project | null;
  /** Mixed-sheet references to the scheduled shots before any script performance. */
  readonly scheduledShots?: Project['shots'];
  readonly createdShotIds: readonly string[];
  readonly applicableBlockCount: number;
  readonly scheduledDialogueCount: number;
  readonly unreadyDialogueCount: number;
  readonly readyPerformanceCount: number;
  readonly issuePerformanceCount: number;
  readonly skippedPerformanceCount: number;
  readonly hasIssues: boolean;
  readonly overrides: ScriptPerformanceOverrides;
  readonly extendShotForPerformance: boolean;
  readonly speechPace: number;
  readonly direction?: ScriptDirection;
  readonly directorAffectedActorIds?: readonly string[];
  readonly directorBaselineApplied?: true;
  readonly staleToken: ScriptPerformanceStaleCheckToken;
}

export interface ApplyScriptPerformanceOptions extends PlanAutoScenesOptions {
  /**
   * When false, refuse to commit if any parse/dialogue/performance row has an
   * issue. Defaults to true so the user/CLI can explicitly confirm the valid
   * subset after reviewing row-level feedback.
   */
  readonly allowPartialConfirm?: boolean;
}

export type ScriptPerformanceApplyErrorCode =
  | 'STALE_PLAN'
  | 'NO_APPLICABLE_SCENES'
  | 'HAS_ISSUES'
  | 'APPLY_FAILED';

export type ScriptPerformanceApplyResult =
  | {
      readonly ok: true;
      readonly project: Project;
      readonly createdShotIds: readonly string[];
      readonly firstShotId: string;
      readonly dialogueIdByDraftRowId: Readonly<Record<string, string>>;
      readonly blocks: readonly ScriptPerformanceBlockSummary[];
      readonly dialogues: readonly PlannedScriptDialogueRow[];
      readonly performances: readonly PlannedPerformanceRow[];
      readonly scheduledDialogueCount: number;
      readonly readyPerformanceCount: number;
      readonly issuePerformanceCount: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: ScriptPerformanceApplyErrorCode;
      readonly message: string;
    };

function resolvePerformanceRef<T extends { id: string; name: string }>(items: readonly T[], value: string): T | undefined {
  if (value.startsWith('@id:')) return items.find(item => item.id === value.slice(4));
  const query = normalizeLookupName(value);
  return items.find(item => item.id === value) ?? items.find(item => normalizeLookupName(item.name) === query);
}

function normalizeLookupName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

/** A take only stores Shot overrides. Keep the real generated action definitions
 * those overrides reference; reuse equal ones instead of duplicating every take. */
function retainAlternateRetargetActions(primary: Project, alternate: Project, shotIds: readonly string[]) {
  const shotSet = new Set(shotIds);
  const retained = new Map(primary.characters.map(character => [character.id, character] as const));
  const alternateActors = new Map(alternate.characters.map(character => [character.id, character] as const));
  let changed = false;
  const shots = alternate.shots.map(shot => {
    if (!shotSet.has(shot.id) || shot.sharedSceneLink) return shot;
    const owners = new Map(shot.layers.flatMap(layer => layer.source.kind === 'character'
      ? [[layer.id, layer.source.characterId] as const] : []));
    const timelineEvents = shot.timelineEvents.map(event => {
      if (event.type !== 'character-action') return event;
      const actorId = owners.get(event.layerId);
      const target = actorId ? retained.get(actorId) : undefined;
      if (target?.mode !== 'adaptive-parts' || target.actions?.some(action => action.id === event.actionId)) return event;
      const source = alternateActors.get(target.id);
      if (source?.mode !== 'adaptive-parts') return event;
      const action = source.actions?.find(action => action.id === event.actionId);
      const provenance = source.universalMotionActionSources?.find(row => row.generatedActionId === event.actionId);
      if (!action || !('kind' in action) || !provenance) return event;
      const comparable = (record: typeof provenance) => JSON.stringify({ ...record, generatedActionId: undefined });
      const signature = JSON.stringify({ ...action, id: undefined, name: undefined });
      const same = target.actions?.find(candidate => 'kind' in candidate &&
        JSON.stringify({ ...candidate, id: undefined, name: undefined }) === signature &&
        target.universalMotionActionSources?.some(row => row.generatedActionId === candidate.id && comparable(row) === comparable(provenance)));
      if (same) return { ...event, actionId: same.id, name: same.name };
      const taken = new Set(target.actions?.map(item => normalizeLookupName(item.name)));
      let name = action.name;
      for (let n = 2; taken.has(normalizeLookupName(name)); n++) name = `${action.name.slice(0, 44)} (备选 ${n})`;
      retained.set(target.id, { ...target, actions: [...target.actions ?? [], { ...action, name }],
        universalMotionActionSources: [...target.universalMotionActionSources ?? [], provenance] });
      changed = true;
      return { ...event, name };
    });
    return { ...shot, timelineEvents };
  });
  return {
    primary: changed ? { ...primary, characters: primary.characters.map(actor => retained.get(actor.id) ?? actor) } : primary,
    alternate: { ...alternate, shots },
  };
}

function inferCharacterActionDurationMs(
  character: Character,
  actionId: string,
): number {
  const action = character.actions?.find((entry) => entry.id === actionId);
  if (!action) return DEFAULT_CHARACTER_ACTION_DURATION_MS;
  if ('tracks' in action && Array.isArray(action.tracks)) {
    let maxMs = 0;
    for (const track of action.tracks) {
      for (const key of track.keys) {
        if (key.timeMs > maxMs) maxMs = key.timeMs;
      }
    }
    if (maxMs > 0) return maxMs;
  }
  return DEFAULT_CHARACTER_ACTION_DURATION_MS;
}

function getRecipeRange(
  project: Project,
  recipe: ActionRecipe,
  startMs: number,
  bindings: ActionRecipeBindings,
  shotDurationMs: number,
): { startMs: number; requiredEndMs: number; endMs: number } {
  let firstStart = Number.POSITIVE_INFINITY;
  let requiredEndMs = startMs;
  const restoreTimes: number[] = [];
  for (const [index, step] of recipe.steps.entries()) {
    if (bindings[step.id] === null) continue;
    const stepStart = startMs + step.offsetMs;
    if (step.kind !== 'motion') {
      firstStart = Math.min(firstStart, stepStart);
      requiredEndMs = Math.max(requiredEndMs, stepStart + step.durationMs);
      continue;
    }
    const preset = project.userMotionPresets?.find((entry) => entry.id === step.presetId);
    if (!preset) throw new Error(`第 ${index + 1} 步：找不到选择的运动预设。`);
    const motionStart = snapToFrame(stepStart);
    const { endMs, restoreAtMs } = userMotionPresetRange(preset, motionStart);
    firstStart = Math.min(firstStart, motionStart);
    requiredEndMs = Math.max(requiredEndMs, endMs);
    if (restoreAtMs !== null) restoreTimes.push(restoreAtMs);
  }
  // The eventual shot must fit the authored steps. A restore key is only
  // written if it already fits in that duration.
  const finalDurationMs = Math.max(shotDurationMs, requiredEndMs);
  return {
    startMs: Number.isFinite(firstStart) ? firstStart : startMs,
    requiredEndMs,
    endMs: Math.max(requiredEndMs, ...restoreTimes.filter((time) => time <= finalDurationMs)),
  };
}

function motionPresetSnapshot(project: Project, id: string): string {
  const preset = project.userMotionPresets?.find((entry) => entry.id === id);
  return preset ? JSON.stringify([preset.durationFrames, preset.tracks]) : '';
}

export function resolveRecipeBindings(
  project: Project,
  shotId: string,
  layerId: string,
  recipeId: string,
  explicitBindings?: ActionRecipeBindings,
): ActionRecipeBindings {
  const recipe = project.actionRecipes?.find((entry) => entry.id === recipeId);
  if (!recipe) return {};
  const bindings: Record<string, string | null> = {};
  for (const step of recipe.steps) {
    if (explicitBindings && step.id in explicitBindings) {
      bindings[step.id] = explicitBindings[step.id] ?? null;
      continue;
    }
    if (step.kind === 'expression' || step.kind === 'action') {
      const options = actionRecipeBindingOptions(
        project,
        { shotId, layerId },
        step,
      );
      bindings[step.id] = options[0]?.id ?? null;
    }
  }
  return bindings;
}

function findPropertyOverlap(
  events: readonly TimelineEvent[],
  layerId: string,
  property: string,
  startMs: number,
  endMs: number,
): TimelineEvent | undefined {
  return events.find(
    (event) =>
      event.layerId === layerId &&
      propertyOfType(event.type) === property &&
      event.startMs < endMs &&
      startMs < event.endMs,
  );
}

/**
 * Check whether the current Project has changed in a way that invalidates a
 * previously built `ScriptPerformancePlan`.
 */
export function isScriptPerformancePlanStale(
  currentProject: Project,
  plan: ScriptPerformancePlan,
): AutoSceneStaleCheckResult {
  const sceneStale = isAutoScenePlanStale(currentProject, plan.scenePlan);
  if (sceneStale.stale) return sceneStale;

  const audioById = new Map(
    currentProject.assets
      .filter((asset): asset is AudioAsset => asset.kind === 'audio')
      .map((asset) => [asset.id, asset]),
  );
  for (const ref of plan.staleToken.referencedAudio) {
    const asset = audioById.get(ref.id);
    if (
      !asset ||
      asset.durationMs !== ref.durationMs ||
      asset.metadata?.status !== ref.status
    ) {
      return {
        stale: true,
        reason: '引用的配音素材已变动或删除，请重新解析剧本计划。',
      };
    }
  }

  if (JSON.stringify(currentProject.directorPreferences) !== JSON.stringify(plan.baseProject.directorPreferences))
    return { stale: true, reason: '已认可的范围偏好已变更，请重新排练。' };

  if (plan.direction) {
    try {
      const baseline = resolveDirectorStyle(currentProject, plan.direction.styleId);
      for (const shot of plan.candidateProject?.shots.filter(row => plan.createdShotIds.includes(row.id)) ?? []) {
        const snapshot = shot.direction;
        if (!snapshot) continue;
        const block = snapshot.preferenceReceipt?.block;
        const resolved = block === undefined ? undefined : resolveScopedDirectorPreferences(currentProject, plan.direction, block,
          baseline, id => resolveDirectorStyle(currentProject, id));
        if (JSON.stringify(snapshot.style) !== JSON.stringify(resolved?.style ?? baseline) ||
            JSON.stringify(snapshot.preferenceReceipt) !== JSON.stringify(resolved?.receipt))
          return { stale: true, reason: '原导演规则或范围偏好已变更，请重新排练。' };
      }
    } catch { return { stale: true, reason: '原导演规则已移除，请重新排练。' }; }
  }

  const recipesById = new Map(
    (currentProject.actionRecipes ?? []).map((recipe) => [recipe.id, recipe]),
  );
  for (const recipeRef of plan.staleToken.referencedRecipes) {
    const currentRecipe = recipesById.get(recipeRef.id);
    if (!currentRecipe || JSON.stringify(currentRecipe) !== recipeRef.snapshotJson) {
      return {
        stale: true,
        reason: '引用的操作配方已变动或删除，请重新解析剧本计划。',
      };
    }
  }

  for (const ref of plan.staleToken.referencedMotionPresets) {
    if (motionPresetSnapshot(currentProject, ref.id) !== ref.snapshotJson) {
      return {
        stale: true,
        reason: '引用的运动预设已变动或删除，请重新解析剧本计划。',
      };
    }
  }

  return { stale: false };
}

/**
 * Shared WF-04 planner reused identically by both UI (`AutoScenePanel`) and
 * desktop automation / CLI (`script.plan`, `script.apply`).
 *
 * Pipeline (pure — never mutates `project` or stores):
 * 1. Parse Chinese script blocks via WF-03 `parseStructuredSceneBlocks` with
 *    `allowExtraSections: ['对白', '表演']`.
 * 2. Reconcile dialogue lines into stable `draftRowId`s via WF-01
 *    `reconcileDialogueDraftRows` and match audio via WF-01
 *    `matchDialogueAudioRows`.
 * 3. Plan multi-shot staging via WF-03 `planAutoScenes`.
 * 4. Schedule ready dialogues & real audio per shot via WF-01
 *    `AutoSubtitleAudioService` (extending shots when audio requires it;
 *    never silently clipping audio) and map `draftRowId -> Dialogue.id`.
 * 5. Plan & apply performance directives (all 8 basic presets + official
 *    `CharacterActionEventService` + official `applyActionRecipe`) with
 *    row-level feedback for missing actions, same-property conflicts, and
 *    shot-bounds overflow.
 */
export function planScriptPerformance(
  project: Project,
  rawInput: string,
  options: PlanScriptPerformanceOptions = {},
): ScriptPerformancePlan {
  const plan = withValidatedProjectBatch(project, (validatedBase) => {
    const slot = validatedBase.seriesTemplate?.spec.slots.find(row => row.kind === 'director');
    const inheritedDirection: ScriptDirection | undefined = options.inheritDirectorPreferences !== false && hasActiveDirectorPreferences(validatedBase) ?
      { styleId: (slot && validatedBase.seriesTemplate?.resolved?.[slot.id]) ?? slot?.defaultId ?? 'restrained', preferences: { baseStyle: 'inherit' } } : undefined;
    return planScriptPerformanceStyle(validatedBase, rawInput, { ...options, direction: options.direction ?? inheritedDirection });
  });
  return { ...plan, baseProject: project };
}

export function resolveStagedSpeakers(project: Project, parsedScenes: ReturnType<typeof parseScriptSceneInput>, scenePlan: AutoScenePlan) {
  const placedByBlock = new Map(scenePlan.blocks.map(block => [block.blockIndex, block]));
  const matchingSlots = (blockIndex: number, speakerName: string) => {
    const role = normalizeSceneResourceName(speakerName);
    return placedByBlock.get(blockIndex)?.cast.filter(item =>
      normalizeSceneResourceName(item.match.queryName) === role) ?? [];
  };
  // Both parsing and scheduling see the same concrete, placed instances.
  // Keep two placements of one Character distinct so ambiguity is not lost.
  const validSpeakerSlots = (blockIndex: number, speakerName: string) => {
    const namedSlots = matchingSlots(blockIndex, speakerName);
    const role = normalizeSceneResourceName(speakerName);
    const named = project.characters.filter(character => normalizeSceneResourceName(character.name) === role);
    const real = named.filter(character => character.appearanceStatus !== 'placeholder');
    const eligible = new Set((real.length ? real : named).map(character => character.id));
    const scoped = namedSlots.length ? namedSlots : (placedByBlock.get(blockIndex)?.cast ?? [])
      .filter(slot => slot.match.selectedRef && eligible.has(slot.match.selectedRef.characterId));
    return scoped.flatMap(slot => slot.match.selectedRef && slot.layerId
      ? [{ characterId: slot.match.selectedRef.characterId, layerId: slot.layerId }] : []);
  };
  const parsed = parseScriptPerformanceScenes(parsedScenes, project.characters, (blockIndex, speakerName) => {
    const valid = validSpeakerSlots(blockIndex, speakerName);
    return valid.length ? valid.flatMap(slot => project.characters.filter(character => character.id === slot.characterId)) : undefined;
  });

  const speakerLayer = (line: ScriptDialogueDraftLine) => {
    const rawSpeaker = line.raw.split(/[:：]/u, 1)[0] ?? line.speakerName;
    const slots = validSpeakerSlots(line.blockIndex, rawSpeaker).filter(slot => slot.characterId === line.characterId);
    return slots.length === 1 ? slots[0]!.layerId : null;
  };
  return { parsed, placedByBlock, speakerLayer };
}

function planScriptPerformanceStyle(
  project: Project,
  rawInput: string,
  options: PlanScriptPerformanceOptions,
  sharedStaging?: ReturnType<typeof planAutoScenes>,
): ScriptPerformancePlan {
  const overrides = options.overrides ?? {};
  const recipeByName = new Map(Object.entries(overrides.recipeByName ?? {}).map(([name, id]) => [normalizeLookupName(name), id]));
  const extendShotForPerformance = options.extendShotForPerformance ?? false;
  const speechPace = options.speechPace ?? 1;
  const directionStyle = options.direction && resolveDirectorStyle(project, options.direction.styleId);
  const intent = options.direction?.intent;
  const preserveDialogueTiming = intent?.preserve?.some(item => item === 'audio' || item === 'dialogue');
  const beatByOrdinal = new Map((options.direction?.beats ?? []).map(row => [row.ordinal, row]));
  const createId = options.createId ?? (() => crypto.randomUUID());

  const parsedScenes = !overrides.retainInvalidHeaderDrafts && options.defaultDurationMs === undefined && options.preparedSyntax
    ? options.preparedSyntax(rawInput)
    : parseScriptSceneInput(rawInput, {
    retainInvalidHeaderDrafts: overrides.retainInvalidHeaderDrafts,
    ...(options.defaultDurationMs !== undefined ? { defaultDurationMs: options.defaultDurationMs } : {}),
  });
  // Stage first: explicit cast remaps must carry the same logical identity
  // into dialogue reconciliation, audio matching, and the formal actor layer.
  const scenePlan = sharedStaging ?? options.preparedVoices?.scenes ?? planAutoScenes(project, parsedScenes.blocks, overrides.scene ?? {}, options);
  const { parsed, placedByBlock, speakerLayer } = resolveStagedSpeakers(project, parsedScenes, scenePlan);
  const blockByIndex = new Map(parsedScenes.blocks.map(block => [block.index, block]));

  // Step 1: Stable draft-row reconciliation (WF-01)
  const parked = (blockIndex: number) => overrides.retainInvalidHeaderDrafts && !placedByBlock.get(blockIndex)?.applicable;
  const mappedByLine = overrides.retainInvalidHeaderDrafts && options.previousDialogueRowsAreMapped
    ? new Map(options.previousDialogueRows?.map(row => [row.sourceLineNumber, row])) : undefined;
  const dialogueSeeds: DialogueDraftRowSeed[] = parsed.dialogues.map(line => {
    const text = line.text || line.raw;
    const prior = parked(line.blockIndex) ? mappedByLine?.get(line.sourceLineNumber) : undefined;
    // A blocked draft has no placed speaker, so don't let an unresolved alias
    // erase its already-mapped row. It is revalidated when the shot can be staged.
    if (prior && prior.logicalOrdinal === line.ordinal && prior.text === text) return prior;
    return {
      sourceLineNumber: line.sourceLineNumber,
      logicalOrdinal: line.ordinal,
      text,
      speakerType: line.speakerType,
      ...(line.characterId ? { characterId: line.characterId } : {}),
      speakerName: line.speakerName,
    };
  });
  const reconciledDraftRows = reconcileDialogueDraftRows(
    options.previousDialogueRows ?? [],
    dialogueSeeds,
    options.createDraftRowId,
    options.previousDialogueRowsAreMapped,
  );
  const draftRowIdByOrdinal = new Map<number, string>();
  parsed.dialogues.forEach((line, index) => {
    const draftRow = reconciledDraftRows[index]!;
    draftRowIdByOrdinal.set(line.ordinal, draftRow.draftRowId);
  });

  // Step 2: Audio matching (WF-01) — preserve confirmed audioAssetId, formal
  // Dialogue.id, and source range across edits/inserts/reorders while ignoring
  // stale speaker-mismatched manual overrides and respecting explicit clears.
  const matchRequests: DialogueAudioMatchRequest[] = [];
  const activeManualByDraftRowId = new Map<string, ScriptDialogueAudioOverride>();
  parsed.dialogues.forEach((line, index) => {
    if (line.parseIssue || parked(line.blockIndex)) return;
    const draftRow = reconciledDraftRows[index]!;
    const speakerKey = dialogueDraftSpeakerKey(draftRow);
    const rawManual = overrides.audioByDraftRowId?.[draftRow.draftRowId];
    const manual =
      rawManual &&
      (rawManual.speakerKey === undefined || rawManual.speakerKey === speakerKey)
        ? rawManual
        : undefined;
    if (manual) {
      activeManualByDraftRowId.set(draftRow.draftRowId, manual);
    }

    const manualChangedAsset =
      manual?.audioAssetId !== undefined &&
      manual.audioAssetId !== draftRow.confirmedAudioAssetId;
    const effectiveSourceStartMs =
      manual?.sourceStartMs !== undefined
        ? manual.sourceStartMs
        : manualChangedAsset
          ? undefined
          : draftRow.sourceStartMs;
    const effectiveSourceEndMs =
      manual?.sourceEndMs !== undefined
        ? manual.sourceEndMs
        : manualChangedAsset
          ? undefined
          : draftRow.sourceEndMs;

    matchRequests.push({
      draftRowId: draftRow.draftRowId,
      ordinal: line.ordinal,
      sourceLineNumber: line.sourceLineNumber,
      text: line.text,
      speakerType: line.speakerType,
      ...(line.characterId ? { characterId: line.characterId } : {}),
      speakerName: line.speakerName,
      ...(draftRow.existingDialogueId
        ? { existingDialogueId: draftRow.existingDialogueId }
        : {}),
      ...(draftRow.confirmedAudioAssetId
        ? { confirmedAudioAssetId: draftRow.confirmedAudioAssetId }
        : {}),
      ...(manual?.audioAssetId !== undefined
        ? { manualAudioAssetId: manual.audioAssetId }
        : {}),
      ...(effectiveSourceStartMs !== undefined
        ? { sourceStartMs: effectiveSourceStartMs }
        : {}),
      ...(effectiveSourceEndMs !== undefined
        ? { sourceEndMs: effectiveSourceEndMs }
        : {}),
    });
  });
  const audioMatchReport = matchDialogueAudioRows(project, matchRequests);
  const audioMatchByDraftRowId = new Map<string, DialogueAudioMatchRow>(
    audioMatchReport.rows.map((row) => [row.draftRowId, row]),
  );

  // Hydrate returned dialogueDraftRows with confirmed bindings & source ranges
  // so subsequent inserts/reorders preserve deterministic audio assignments
  // without falling back to ordinal guessing, while explicit clears drop prior bindings.
  const dialogueDraftRows: StableDialogueDraftRow[] = reconciledDraftRows.map(
    (row) => {
      const match = audioMatchByDraftRowId.get(row.draftRowId);
      const manual = activeManualByDraftRowId.get(row.draftRowId);
      if (manual?.audioAssetId === null) {
        const cleared: StableDialogueDraftRow = {
          draftRowId: row.draftRowId,
          sourceLineNumber: row.sourceLineNumber,
          ...(row.logicalOrdinal !== undefined
            ? { logicalOrdinal: row.logicalOrdinal }
            : {}),
          text: row.text,
          speakerType: row.speakerType,
          ...(row.characterId ? { characterId: row.characterId } : {}),
          speakerName: row.speakerName,
          ...(row.existingDialogueId
            ? { existingDialogueId: row.existingDialogueId }
            : {}),
        };
        return cleared;
      }
      if (match?.ready && match.audioAssetId) {
        return {
          ...row,
          confirmedAudioAssetId: match.audioAssetId,
          confirmedSpeakerKey: dialogueDraftSpeakerKey(row),
          ...(match.sourceStartMs !== null
            ? { sourceStartMs: match.sourceStartMs }
            : {}),
          ...(match.sourceEndMs !== null
            ? { sourceEndMs: match.sourceEndMs }
            : {}),
        };
      }
      return row;
    },
  );

  const shotService = new ShotService({
    createId,
    ...(options.now ? { now: options.now } : {}),
  });
  // Staging returned a fully parsed private candidate. Reuse only that exact
  // snapshot for the next dialogue edit; extended shots still take the full path.
  let candidate: Project | null = scenePlan.candidateProject;
  const dialogueService = new DialogueService({
    createId,
    ownsValidatedSnapshot: snapshot => snapshot === candidate,
    ...(options.now ? { now: options.now } : {}),
  });
  const autoSubtitleAudio = new AutoSubtitleAudioService(
    dialogueService,
    shotService,
  );

  const sceneBlockByIndex = new Map<number, PlannedSceneBlock>(
    scenePlan.blocks.map((block) => [block.blockIndex, block]),
  );

  const plannedDialogues: PlannedScriptDialogueRow[] = [];
  const plannedDialogueByDraftRowId = new Map<string, PlannedScriptDialogueRow>();
  const dialogueIdByDraftRowId: Record<string, string> = {};
  const extendedForAudioByBlock = new Set<number>();
  const extendedForPerformanceByBlock = new Set<number>();
  const referencedAudioIds = new Set<string>();
  const referencedRecipeIds = new Set<string>();
  const referencedMotionPresetIds = new Set<string>();

  // Step 4: Per-shot WF-01 dialogue + audio timing
  for (const parsedBlock of parsed.blocks) {
    const blockIndex = parsedBlock.scene.index;
    const sceneBlock = sceneBlockByIndex.get(blockIndex);
    const shotId = sceneBlock?.applicable ? sceneBlock.createdShotId : null;

    if (!candidate || !shotId) {
      for (const line of parsedBlock.dialogues) {
        const draftRowId = draftRowIdByOrdinal.get(line.ordinal)!;
        const row: PlannedScriptDialogueRow = {
          draftRowId,
          ordinal: line.ordinal,
          blockIndex,
          sourceLineNumber: line.sourceLineNumber,
          speakerName: line.speakerName,
          speakerType: line.speakerType,
          ...(line.characterId ? { characterId: line.characterId } : {}),
          text: line.text,
          status: line.parseIssue ? 'parse-issue' : 'block-skipped',
          shotId: null,
          dialogueId: null,
          audioClipId: null,
          audioMatch: audioMatchByDraftRowId.get(draftRowId) ?? null,
          startMs: null,
          endMs: null,
          issueCode: line.parseIssue?.code ?? 'BLOCK_SKIPPED',
          issueMessage:
            line.parseIssue?.message ?? '所属镜头未包含或无法生成，对白已跳过。',
        };
        plannedDialogues.push(row);
        plannedDialogueByDraftRowId.set(draftRowId, row);
      }
      continue;
    }

    const readyLinesForShot: {
      line: ScriptDialogueDraftLine;
      draftRowId: string;
      match: DialogueAudioMatchRow | null;
    }[] = [];

    for (const line of parsedBlock.dialogues) {
      const draftRowId = draftRowIdByOrdinal.get(line.ordinal)!;
      if (line.parseIssue) {
        const row: PlannedScriptDialogueRow = {
          draftRowId,
          ordinal: line.ordinal,
          blockIndex,
          sourceLineNumber: line.sourceLineNumber,
          speakerName: line.speakerName,
          speakerType: line.speakerType,
          ...(line.characterId ? { characterId: line.characterId } : {}),
          text: line.text,
          status: 'parse-issue',
          shotId,
          dialogueId: null,
          audioClipId: null,
          audioMatch: null,
          startMs: null,
          endMs: null,
          issueCode: line.parseIssue.code,
          issueMessage: line.parseIssue.message,
        };
        plannedDialogues.push(row);
        plannedDialogueByDraftRowId.set(draftRowId, row);
        continue;
      }

      const match = audioMatchByDraftRowId.get(draftRowId) ?? null;
      const explicitTiming = overrides.dialogueDurationByDraftRowId?.[draftRowId] !== undefined;
      const rehearse = line.characterId && overrides.rehearseUnvoicedBlocks?.includes(blockIndex) && canScheduleUnvoicedDialogue(match);
      if (!match?.ready && !rehearse && (overrides.pendingUnvoiced ? !explicitTiming : !canScheduleUnvoicedDialogue(match))) {
        let formalId: string | null = null;
        if (overrides.pendingUnvoiced) {
          candidate = dialogueService.createMany(candidate, { shotId, pointTimeMs: 0, lines: [{
            text: line.text, speakerType: line.speakerType, characterId: line.characterId,
            ...(line.characterId ? { speakerLayerId: speakerLayer(line) } : {}),
          }] });
          formalId = candidate.shots.find(shot => shot.id === shotId)?.dialogues.at(-1)?.id ?? null;
          if (formalId) dialogueIdByDraftRowId[draftRowId] = formalId;
        }
        const row: PlannedScriptDialogueRow = {
          draftRowId, ordinal: line.ordinal, blockIndex, sourceLineNumber: line.sourceLineNumber,
          speakerName: line.speakerName, speakerType: line.speakerType, ...(line.characterId ? { characterId: line.characterId } : {}),
          text: line.text, status: 'draft-unready', shotId, dialogueId: formalId, audioClipId: null,
          audioMatch: match, startMs: null, endMs: null,
          issueCode: formalId ? null : match?.issue ?? 'AUDIO_NOT_FOUND',
          issueMessage: formalId ? '保留为正式待安排对白。' : match?.issueMessage ??
            `第 ${line.ordinal} 句缺少就绪配音，保留为草稿（不阻断其他就绪台词）。`,
        };
        plannedDialogues.push(row);
        plannedDialogueByDraftRowId.set(draftRowId, row);
        continue;
      }

      if (match?.audioAssetId) referencedAudioIds.add(match.audioAssetId);
      readyLinesForShot.push({ line, draftRowId, match });
    }

    if (readyLinesForShot.length > 0) {
      // The schedule is sequential within a Shot; line-scoped intent must not
      // shift other lines. Full-Shot timing is only styled in targeted blocks.
      const exchangeClock = intent?.exchanges?.some(exchange => readyLinesForShot.some(({ line }) => line.ordinal === exchange.ordinal));
      const clockStyle = !preserveDialogueTiming && !exchangeClock && !intent?.ordinals &&
        (!intent?.blocks || intent.blocks.includes(blockIndex)) ? directionStyle && options.direction ?
          resolveScopedDirectorPreferences(project, options.direction, blockIndex, directionStyle,
            id => resolveDirectorStyle(project, id))?.style ?? directionStyle : undefined : undefined;
      const effectiveSpeechPace = clockStyle ? Math.max(0.5, Math.min(2, speechPace * clockStyle.pace)) : speechPace;
      const gapMs = clockStyle ? Math.round(clockStyle.reactionMs / 3) : undefined;
      const scheduleRows = readyLinesForShot.map(({ line, draftRowId, match }) => {
        const speakerLayerId = speakerLayer(line);
        return {
          draftRowId,
          sourceLineNumber: line.sourceLineNumber,
          text: line.text,
          speakerType: line.speakerType,
          ...(line.characterId ? { characterId: line.characterId } : {}),
          ...(options.bindSpeakerInstances && line.characterId ? { speakerLayerId } : {}),
          ...(match?.ready && match.audioAssetId ? {
            audioAssetId: match.audioAssetId,
            ...(match.sourceStartMs !== null ? { sourceStartMs: match.sourceStartMs } : {}),
            ...(match.sourceEndMs !== null ? { sourceEndMs: match.sourceEndMs } : {}),
          } : {}),
          durationMs: overrides.dialogueDurationByDraftRowId?.[draftRowId],
          pauseAfterMs: beatByOrdinal.get(line.ordinal)?.pauseMs ?? (beatByOrdinal.get(line.ordinal)?.kind === 'pause' ? 300 : undefined),
        };
      });

      const schedulePlan = autoSubtitleAudio.plan(candidate, {
        shotId,
        startMs: 0,
        speechPace: effectiveSpeechPace,
        gapMs,
        rows: scheduleRows,
      });

      if (schedulePlan.ready) {
        const applied = options.preparedVoices?.take(candidate, schedulePlan) ?? autoSubtitleAudio.apply(candidate, {
          shotId,
          startMs: 0,
          speechPace: effectiveSpeechPace,
          gapMs,
          rows: scheduleRows,
          ...(schedulePlan.needsShotExtension && schedulePlan.extensionToMs !== null
            ? { extendShotToMs: schedulePlan.extensionToMs }
            : {}),
        });
        candidate = applied.project;
        if (applied.nextShotDurationMs > applied.previousShotDurationMs) {
          extendedForAudioByBlock.add(blockIndex);
        }

        readyLinesForShot.forEach(({ line, draftRowId, match }, idx) => {
          const formalDialogueId = applied.dialogueIds[idx]!;
          const formalAudioClipId = applied.audioClipIds[idx] ?? null;
          const plannedRow = applied.plan.rows[idx]!;
          dialogueIdByDraftRowId[draftRowId] = formalDialogueId;
          const row: PlannedScriptDialogueRow = {
            draftRowId,
            ordinal: line.ordinal,
            blockIndex,
            sourceLineNumber: line.sourceLineNumber,
            speakerName: line.speakerName,
            speakerType: line.speakerType,
            ...(line.characterId ? { characterId: line.characterId } : {}),
            text: line.text,
            status: 'scheduled',
            shotId,
            dialogueId: formalDialogueId,
            audioClipId: formalAudioClipId,
            audioMatch: match,
            startMs: plannedRow.startMs,
            endMs: plannedRow.endMs,
            issueCode: null,
            issueMessage: null,
          };
          plannedDialogues.push(row);
          plannedDialogueByDraftRowId.set(draftRowId, row);
        });
      } else {
        const fallbackBlocker = schedulePlan.blockers[0];
        readyLinesForShot.forEach(({ line, draftRowId, match }) => {
          const rowBlocker =
            schedulePlan.blockers.find((b) => b.draftRowId === draftRowId) ??
            fallbackBlocker;
          const row: PlannedScriptDialogueRow = {
            draftRowId,
            ordinal: line.ordinal,
            blockIndex,
            sourceLineNumber: line.sourceLineNumber,
            speakerName: line.speakerName,
            speakerType: line.speakerType,
            ...(line.characterId ? { characterId: line.characterId } : {}),
            text: line.text,
            status: 'draft-unready',
            shotId,
            dialogueId: null,
            audioClipId: null,
            audioMatch: match,
            startMs: null,
            endMs: null,
            issueCode: rowBlocker?.code ?? 'SCHEDULE_FAILED',
            issueMessage: rowBlocker?.message ?? '对白排轴失败。',
          };
          plannedDialogues.push(row);
          plannedDialogueByDraftRowId.set(draftRowId, row);
        });
      }
    }
  }

  // Sort plannedDialogues back into script ordinal order.
  plannedDialogues.sort((a, b) => a.ordinal - b.ordinal);

  const scheduledShots = options.retainScheduledShots ? candidate?.shots : undefined;
  // Step 5: Performance directives (8 basic presets + character actions + action recipes)
  const excludedSet = new Set(overrides.excludedDirectiveIds ?? []);
  const plannedPerformances: PlannedPerformanceRow[] = [];

  // Measure the actual staged motion even when the author wrote the camera beat first.
  const followBlocks = new Set(parsed.performances.filter(row =>
    row.cameraPreset === 'follow' && !excludedSet.has(row.directiveId)).map(row => row.blockIndex));
  const cameraTime = (row: ParsedPerformanceDirective) => {
    if (row.action !== 'camera-motion') return -Infinity;
    const draft = row.dialogueOrdinal !== null && draftRowIdByOrdinal.get(row.dialogueOrdinal);
    const line = draft ? plannedDialogueByDraftRowId.get(draft) : undefined;
    return (row.shotTimeMs ?? (row.anchor === 'end' ? line?.endMs : line?.startMs) ?? 0) + row.offsetMs;
  };
  const directives = followBlocks.size ? [...parsed.performances].sort((a, b) =>
    a.blockIndex - b.blockIndex || (followBlocks.has(a.blockIndex) ? cameraTime(a) - cameraTime(b) : 0)) : parsed.performances;
  for (const directive of directives) {
    const resolvedDraftRowId =
      directive.dialogueOrdinal !== null
        ? (draftRowIdByOrdinal.get(directive.dialogueOrdinal) ?? null)
        : null;
    const targetDialogue = resolvedDraftRowId
      ? (plannedDialogueByDraftRowId.get(resolvedDraftRowId) ?? null)
      : null;

    if (excludedSet.has(directive.directiveId)) {
      plannedPerformances.push({
        directiveId: directive.directiveId,
        blockIndex: directive.blockIndex,
        sourceLineNumber: directive.sourceLineNumber,
        raw: directive.raw,
        dialogueOrdinal: directive.dialogueOrdinal,
        draftRowId: resolvedDraftRowId,
        dialogueId: targetDialogue?.dialogueId ?? null,
        shotId: targetDialogue?.shotId ?? null,
        shotName: sceneBlockByIndex.get(directive.blockIndex)?.shotName ?? null,
        layerId: null,
        characterId: targetDialogue?.characterId ?? null,
        speakerName: targetDialogue?.speakerName ?? null,
        action: directive.action,
        actionLabel: directive.actionLabel,
        property: null,
        startMs: null,
        endMs: null,
        requiredShotDurationMs: null,
        status: 'skipped',
        eventIds: [],
        issueCode: null,
        issueMessage: '已手动跳过此表演指令。',
      });
      continue;
    }

    const requestedAnchor = directive.shotTimeMs ?? (directive.anchor === 'end' ? targetDialogue?.endMs : targetDialogue?.startMs);
    const pushIssue = (
      issueCode: PlannedPerformanceIssueCode,
      issueMessage: string,
      extra: Partial<PlannedPerformanceRow> = {},
    ): void => {
      plannedPerformances.push({
        directiveId: directive.directiveId,
        blockIndex: directive.blockIndex,
        sourceLineNumber: directive.sourceLineNumber,
        raw: directive.raw,
        dialogueOrdinal: directive.dialogueOrdinal,
        draftRowId: resolvedDraftRowId,
        dialogueId: targetDialogue?.dialogueId ?? null,
        shotId: targetDialogue?.shotId ?? null,
        shotName: sceneBlockByIndex.get(directive.blockIndex)?.shotName ?? null,
        layerId: null,
        characterId: targetDialogue?.characterId ?? null,
        speakerName: targetDialogue?.speakerName ?? null,
        action: directive.action,
        actionLabel: directive.actionLabel,
        property: null,
        startMs: null,
        endMs: null,
        requiredShotDurationMs: null,
        ...(requestedAnchor == null ? {} : { requestedAtMs: requestedAnchor + directive.offsetMs }),
        status: 'issue',
        eventIds: [],
        issueCode,
        issueMessage,
        ...extra,
      });
    };

    const independent = directive.shotTimeMs !== undefined;
    const timingLabel = independent ? '独立表演' : `第 ${directive.dialogueOrdinal} 句`;
    if (directive.parseIssue || !directive.action || (!independent && directive.dialogueOrdinal === null)) {
      pushIssue('PARSE_ISSUE', directive.parseIssue?.message ?? `第 ${directive.sourceLineNumber} 行表演指令无法解析。`);
      continue;
    }
    if (!independent && (!targetDialogue || targetDialogue.status !== 'scheduled' || !targetDialogue.shotId ||
      !targetDialogue.dialogueId || targetDialogue.startMs === null || targetDialogue.endMs === null)) {
      pushIssue('DIALOGUE_UNRESOLVED', `${timingLabel}尚未排入时间轴，可先安排对白、改用镜头时间或跳过此动作。`);
      continue;
    }
    if (!independent && targetDialogue?.blockIndex !== directive.blockIndex) {
      pushIssue('DIALOGUE_BLOCK_MISMATCH',
        `${timingLabel}对白属于第 ${targetDialogue?.blockIndex} 镜头，与当前第 ${directive.blockIndex} 镜头不匹配。`);
      continue;
    }
    const sceneBlock = sceneBlockByIndex.get(directive.blockIndex);
    if (!candidate || !sceneBlock?.createdShotId) {
      pushIssue('TARGET_LAYER_UNRESOLVED', `第 ${directive.blockIndex} 镜头未生成，无法应用表演「${directive.actionLabel}」。`);
      continue;
    }
    const targetShotId = sceneBlock.createdShotId;
    const anchorBaseMs = directive.shotTimeMs ?? (directive.anchor === 'end' ? targetDialogue!.endMs! : targetDialogue!.startMs!);
    const resolveSlot = (slot: NonNullable<ParsedPerformanceDirective['targetSlot']>) => {
      const placed = slot.kind === 'cast' ? sceneBlock.cast : sceneBlock.props;
      if (!slot.draftRelative) return placed.find(item => item.index === slot.index)?.layerId ?? null;
      const draft = blockByIndex.get(directive.blockIndex);
      const declared = slot.kind === 'cast' ? draft?.cast : draft?.props;
      // The scene planner adds template slots before (never in place of) the
      // declared slots, and keeps placeholders for unresolved/skipped slots.
      if (!declared || slot.index >= declared.length || placed.length < declared.length) return null;
      return placed[placed.length - declared.length + slot.index]?.layerId ?? null;
    };

    if (directive.action === 'camera-motion') {
      const followLayerId = directive.cameraPreset === 'follow' && directive.targetSlot?.kind === 'cast'
        ? resolveSlot(directive.targetSlot) : null;
      if (directive.cameraPreset === 'follow' && !followLayerId) {
        pushIssue('TARGET_LAYER_UNRESOLVED', '当前镜头找不到指定的跟拍角色，请检查出场列表。');
        continue;
      }
      if (directive.targetSlot?.draftRelative && !followLayerId) {
        pushIssue('TARGET_LAYER_UNRESOLVED', '运镜作用于镜头，不能指定角色或道具作为写入目标。');
        continue;
      }
      const cameraShot = candidate.shots.find(
        (entry) => entry.id === targetShotId,
      );
      if (!cameraShot) {
        pushIssue(
          'TARGET_LAYER_UNRESOLVED',
          `镜头「${sceneBlock.shotName}」在候选工程中不可用。`,
        );
        continue;
      }
      const cameraStartMs = anchorBaseMs + directive.offsetMs;
      const cameraDurationMs =
        directive.durationMs ?? DEFAULT_CAMERA_PRESET_DURATION_MS;
      const requestedEndMs = cameraStartMs + cameraDurationMs;
      if (cameraStartMs < 0) {
        pushIssue(
          'OUT_OF_SHOT_BOUNDS',
          `${timingLabel}的运镜起点 ${cameraStartMs}ms 小于 0ms。`,
          { shotId: cameraShot.id, startMs: cameraStartMs, endMs: requestedEndMs },
        );
        continue;
      }
      // A scripted camera directive is an explicit authoring intent: convert
      // static/speaker-focus shots to manual only when the directive runs.
      const cameraReadyProject =
        cameraShot.camera?.mode === 'manual' ||
        cameraShot.camera?.mode === 'hybrid'
          ? candidate
          : validateProjectEdit(candidate, {
              ...candidate,
              shots: candidate.shots.map((entry) =>
                entry.id === cameraShot.id
                  ? {
                      ...entry,
                      camera: {
                        ...(entry.camera ?? { keys: [] }),
                        mode: 'manual' as const,
                      },
                    }
                  : entry,
              ),
            });
      try {
        const presetInput = {
          preset: directive.cameraPreset ?? 'push-in',
          ...(followLayerId && { targetLayerId: followLayerId }),
          startTimeMs: cameraStartMs,
          durationMs: cameraDurationMs,
          ...(directive.cameraAmplitude !== undefined
            ? { amplitude: directive.cameraAmplitude }
            : {}),
        };
        // Ask the official preset planner on a provisionally long shot so the
        // real 24fps-snapped range decides whether extension is needed (e.g.
        // start=21ms snaps up to 42ms, pushing 21+979=1000ms out to 1042ms).
        const snapHeadroomMs = Math.ceil(frameDurationMs()) * 2 + 1;
        const provisionalDurationMs = Math.max(
          cameraShot.durationMs,
          requestedEndMs + snapHeadroomMs,
        );
        const presetBase =
          provisionalDurationMs > cameraShot.durationMs
            ? shotService.setDuration(
                cameraReadyProject,
                cameraShot.id,
                provisionalDurationMs,
              )
            : cameraReadyProject;
        // Consume the official preset plan so the report reflects the real
        // 24fps-snapped keys. Filtering the un-snapped request window used to
        // drop legitimately snapped keys (e.g. 100ms -> 83ms at 24fps).
        const presetPlan = planCameraMotionPreset(
          presetBase,
          cameraShot.id,
          presetInput,
        );
        if (followBlocks.has(directive.blockIndex) && plannedPerformances.some(row =>
          row.shotId === cameraShot.id && row.status === 'ready' && row.property === 'camera' &&
          (row.cameraPreset === 'follow' || followLayerId) && row.endMs !== null && row.endMs > presetPlan.startTimeMs)) {
          pushIssue('PROPERTY_CONFLICT', '跟拍时段与已有运镜重叠，请错开两段运镜。',
            { shotId: cameraShot.id, startMs: presetPlan.startTimeMs, endMs: presetPlan.rangeEndMs, property: 'camera' });
          continue;
        }
        const requiredShotDurationMs = Math.max(
          cameraShot.durationMs,
          presetPlan.rangeEndMs,
        );
        const cameraNeedsExtension =
          requiredShotDurationMs > cameraShot.durationMs;
        // The authorized performance extension is the only way a directive may
        // grow the shot; an unauthorized overflow stays a local diagnostic.
        if (cameraNeedsExtension && !extendShotForPerformance) {
          pushIssue(
            'OUT_OF_SHOT_BOUNDS',
            `${timingLabel}的运镜时段 ${presetPlan.startTimeMs}–${presetPlan.rangeEndMs}ms 超出镜头「${sceneBlock.shotName}」时长 ${cameraShot.durationMs}ms；可确认延长镜头至 ${requiredShotDurationMs}ms 或跳过此行。`,
            {
              shotId: cameraShot.id,
              startMs: presetPlan.startTimeMs,
              endMs: presetPlan.rangeEndMs,
              requiredShotDurationMs,
            },
          );
          continue;
        }
        const cameraTargetProject = cameraNeedsExtension
          ? shotService.setDuration(
              cameraReadyProject,
              cameraShot.id,
              requiredShotDurationMs,
            )
          : cameraReadyProject;
        // Apply the **snapped** span, never the raw request: re-planning 2800ms
        // +600ms against a shot that was only grown to the snapped 3375ms end
        // would look out of bounds even though the real keys fit.
        const existingKeys = new Map(cameraShot.camera?.keys.map(key => [key.timeMs, key]));
        if (overrides.pendingUnvoiced && presetPlan.keysToWrite.some(key => {
          const previous = existingKeys.get(key.timeMs);
          return previous && JSON.stringify(previous) !== JSON.stringify(key);
        })) {
          pushIssue('PROPERTY_CONFLICT', '运镜关键帧与已有动作重叠，保留已有动作。',
            { shotId: cameraShot.id, startMs: presetPlan.startTimeMs, endMs: presetPlan.rangeEndMs, property: 'camera' });
          continue;
        }
        const applied = applyCameraMotionPreset(
          cameraTargetProject,
          cameraShot.id,
          {
            ...presetInput,
            startTimeMs: presetPlan.startTimeMs,
            durationMs: presetPlan.endTimeMs - presetPlan.startTimeMs,
          },
        );
        const declaredKeyTimes = [
          ...new Set(presetPlan.keysToWrite.map((key) => key.timeMs)),
        ].sort((left, right) => left - right);
        const appliedShot = applied.shots.find(
          (entry) => entry.id === cameraShot.id,
        )!;
        const appliedKeyTimes = new Set(
          (appliedShot.camera?.keys ?? []).map((key) => key.timeMs),
        );
        // Report only keys the real product actually holds; a plan key that did
        // not land is never claimed as written.
        const cameraKeyTimes = declaredKeyTimes.filter((timeMs) =>
          appliedKeyTimes.has(timeMs),
        );
        candidate = applied;
        if (requiredShotDurationMs > cameraShot.durationMs) {
          extendedForPerformanceByBlock.add(directive.blockIndex);
        }
        plannedPerformances.push({
          directiveId: directive.directiveId,
          blockIndex: directive.blockIndex,
          sourceLineNumber: directive.sourceLineNumber,
          raw: directive.raw,
          dialogueOrdinal: directive.dialogueOrdinal,
          draftRowId: resolvedDraftRowId,
          dialogueId: targetDialogue?.dialogueId ?? null,
          shotId: cameraShot.id,
          shotName: sceneBlock.shotName ?? null,
          layerId: followLayerId,
          characterId: null,
          speakerName: null,
          action: directive.action,
          actionLabel: directive.actionLabel,
          property: 'camera',
          startMs: presetPlan.startTimeMs,
          endMs: presetPlan.rangeEndMs,
          requiredShotDurationMs:
            requiredShotDurationMs > cameraShot.durationMs
              ? requiredShotDurationMs
              : null,
          status: 'ready',
          eventIds: [],
          cameraKeyTimes,
          cameraPreset: directive.cameraPreset ?? 'push-in',
          issueCode: null,
          issueMessage: null,
        });
      } catch (error) {
        pushIssue(
          'CAMERA_PRESET_FAILED',
          error instanceof Error
            ? error.message
            : `${timingLabel}运镜失败。`,
          { shotId: cameraShot.id, startMs: cameraStartMs, endMs: cameraStartMs + cameraDurationMs },
        );
      }
      continue;
    }

    const shot = candidate.shots.find(entry => entry.id === targetShotId);
    const requestedRecipe = directive.recipeName ?? '';
    const recipes = candidate.actionRecipes ?? [];
    const boundRecipe = recipeByName.get(normalizeLookupName(requestedRecipe));
    const matchedRecipe = directive.action === 'action-recipe' ? (boundRecipe
      ? recipes.find(recipe => recipe.id === boundRecipe) : resolvePerformanceRef(recipes, requestedRecipe)) : undefined;
    if (directive.action === 'action-recipe' && (matchedRecipe?.ensemble || directive.ensembleSlots)) {
      const ensemble = matchedRecipe?.ensemble;
      const startMs = anchorBaseMs + directive.offsetMs;
      if (!matchedRecipe || !ensemble) {
        pushIssue(matchedRecipe ? 'VALIDATION_FAILED' : 'RECIPE_NOT_FOUND',
          matchedRecipe ? '只有多人配方支持「槽」映射。' : `找不到多人配方「${directive.recipeName ?? ''}」。`);
        continue;
      }
      if (!shot) {
        pushIssue('TARGET_LAYER_UNRESOLVED', '多人配方的镜头未生成。');
        continue;
      }
      const target = { shotId: shot.id, shotName: shot.name, property: 'ensemble-recipe', recipeId: matchedRecipe.id, startMs };
      if (directive.targetSlot || directive.recipePresetOverrides || directive.durationMs !== undefined) {
        pushIssue('VALIDATION_FAILED', '多人配方请使用「槽」逐一选演员和道具，并沿用配方原时长与参数。', target);
        continue;
      }
      const requestedSlots = directive.ensembleSlots ?? {};
      if (Object.keys(requestedSlots).some(role => !ensemble.roles.some(item => item.id === role))) {
        pushIssue('TARGET_LAYER_UNRESOLVED', '多人配方含有未知的槽名。', target);
        continue;
      }
      const slots: Record<string, string> = Object.create(null);
      const used = new Set<string>();
      const missing: string[] = [];
      for (const role of ensemble.roles) {
        const selector = requestedSlots[role.id];
        const id = selector && resolveSlot(selector);
        const layer = shot.layers.find(row => row.id === id && row.id !== shot.backgroundLayerId && !row.locked);
        const requiredKind = role.kind === 'actor' ? 'cast' : 'prop';
        if (!layer || selector?.kind !== requiredKind || used.has(layer.id)) {
          missing.push(`${role.label}（${role.id}）`);
          continue;
        }
        slots[role.id] = layer.id;
        used.add(layer.id);
      }
      if (missing.length) {
        pushIssue('TARGET_LAYER_UNRESOLVED', `请为多人配方指定不同的兼容图层：${missing.join('、')}。例如「槽=receiver:角色2」。`, target);
        continue;
      }
      const stepBindings = { ...overrides.recipeBindingsByDirectiveId?.[directive.directiveId], ...directive.recipeBindings };
      if (Object.entries(stepBindings).some(([id, value]) => {
        const step = ensemble.steps.find(item => item.id === id);
        return !step || (value !== null && step.kind !== 'action' && step.kind !== 'expression');
      })) {
        pushIssue('VALIDATION_FAILED', '多人配方绑定引用未知步骤，或目标不是动作／表情。', target);
        continue;
      }
      const { earliestMs, endMs } = ensembleRecipeTimeRange(ensemble, startMs, candidate.fps, stepBindings);
      const needsExtension = endMs > shot.durationMs;
      if (earliestMs < 0 || (needsExtension && !extendShotForPerformance)) {
        pushIssue('OUT_OF_SHOT_BOUNDS', `多人配方「${matchedRecipe.name}」必须完整落在镜头内（${earliestMs}–${endMs}ms）。`,
          { ...target, endMs, ...(needsExtension ? { requiredShotDurationMs: endMs } : {}) });
        continue;
      }
      referencedRecipeIds.add(matchedRecipe.id);
      for (const step of ensemble.steps) {
        if (stepBindings[step.id] === null) continue;
        const audioId = step.kind === 'sound' ? step.assetId : step.kind === 'dialogue' ? step.audioAssetId : undefined;
        if (audioId) referencedAudioIds.add(audioId);
      }
      try {
        const input = needsExtension ? shotService.setDuration(candidate, shot.id, endMs) : candidate;
        const planned = applyEnsembleRecipe(input, { shotId: shot.id, recipeId: matchedRecipe.id, startMs,
          slotBindings: slots, stepBindings, tempo: 1, strength: 1, spacing: 1 });
        const messages = [...planned.warnings, ...planned.steps.flatMap(step =>
          step.status === 'skipped' && stepBindings[step.stepId] !== null && step.reason ? [step.reason] : [])];
        if (!planned.applied) {
          pushIssue('VALIDATION_FAILED', messages.join('；') || '多人配方没有可应用的步骤。', { ...target, endMs });
          continue;
        }
        candidate = planned.project;
        if (needsExtension) extendedForPerformanceByBlock.add(directive.blockIndex);
        // The recipe marker owns all its linked actors, props, sound and effects.
        // Do not additionally give these objects to a single dialogue/layer owner.
        plannedPerformances.push({
          ...target, directiveId: directive.directiveId, blockIndex: directive.blockIndex, sourceLineNumber: directive.sourceLineNumber,
          raw: directive.raw, dialogueOrdinal: directive.dialogueOrdinal, draftRowId: resolvedDraftRowId, dialogueId: null,
          layerId: null, characterId: null, speakerName: null, action: directive.action,
          actionLabel: `多人配方：${matchedRecipe.name}`, endMs, requiredShotDurationMs: null, status: 'ready',
          eventIds: planned.steps.flatMap(step => step.eventIds ?? []),
          ensembleGroup: { slots, triggerDialogueId: targetDialogue?.dialogueId ?? null },
          issueCode: null, issueMessage: messages.length ? [...new Set(messages)].join('；') : null,
        });
      } catch (error) {
        pushIssue('VALIDATION_FAILED', error instanceof Error ? error.message : '多人配方生成失败。', { ...target, endMs });
      }
      continue;
    }
    const speaker = shot?.dialogues.find(dialogue => dialogue.id === targetDialogue?.dialogueId);
    const speakerSlots = targetDialogue?.characterId ? sceneBlock.castLayerIdsByCharacterId[targetDialogue.characterId] ?? [] : [];
    const layerId = directive.targetSlot ? resolveSlot(directive.targetSlot)
      : speaker?.speakerLayerId !== undefined ? speaker.speakerLayerId : speakerSlots[0] ?? null;
    const layer = shot?.layers.find(item => item.id === layerId);
    if (!layerId || !shot || !layer) {
      pushIssue('TARGET_LAYER_UNRESOLVED', `${timingLabel}缺少可用的舞台对象，无法应用「${directive.actionLabel}」。`);
      continue;
    }
    const characterId = layer.source.kind === 'character' ? layer.source.characterId : null;
    const character = candidate.characters.find(entry => entry.id === characterId);
    const targetName = character?.name ?? layer.name;
    const startMs = anchorBaseMs + directive.offsetMs;

    // Resolve action-specific target + duration
    if (directive.action === 'character-action') {
      if (!character) {
        pushIssue('TARGET_LAYER_UNRESOLVED', '角色动作只支持角色实例。', { layerId });
        continue;
      }
      const actions = character.actions ?? [];
      const matchedAction = resolvePerformanceRef(actions, directive.characterActionName ?? '');
      if (!matchedAction) {
        pushIssue(
          'CHARACTER_ACTION_NOT_FOUND',
          `角色「${character.name}」没有名为「${directive.characterActionName ?? ''}」的角色动作。`,
          { layerId, property: 'character-action' },
        );
        continue;
      }

      const durationMs =
        directive.durationMs ??
        inferCharacterActionDurationMs(character, matchedAction.id);
      const endMs = startMs + durationMs;

      if (startMs < 0) {
        pushIssue(
          'OUT_OF_SHOT_BOUNDS',
          `${timingLabel}角色动作「${matchedAction.name}」起点 ${startMs}ms 小于 0ms。`,
          { layerId, property: 'character-action', startMs, endMs },
        );
        continue;
      }

      let targetProject = candidate;
      if (endMs > shot.durationMs) {
        if (extendShotForPerformance) {
          targetProject = shotService.setDuration(candidate, shot.id, endMs);
        } else {
          pushIssue(
            'OUT_OF_SHOT_BOUNDS',
            `镜头「${shot.name}」时长 ${shot.durationMs}ms，${timingLabel}角色动作「${matchedAction.name}」（${startMs}–${endMs}ms）超出镜头边界；可确认延长镜头至 ${endMs}ms 或跳过此行。`,
            {
              layerId,
              property: 'character-action',
              startMs,
              endMs,
              requiredShotDurationMs: endMs,
            },
          );
          continue;
        }
      }

      const currentShot = targetProject.shots.find((s) => s.id === shot.id)!;
      const conflict = findPropertyOverlap(
        currentShot.timelineEvents,
        layerId,
        'character-action',
        startMs,
        endMs,
      );
      if (conflict) {
        pushIssue(
          'PROPERTY_CONFLICT',
          `镜头「${shot.name}」${timingLabel}角色「${character.name}」的${PROPERTY_LABELS['character-action']}在 ${startMs}–${endMs}ms 与已有动作冲突，保留已有动作。`,
          { layerId, property: 'character-action', startMs, endMs },
        );
        continue;
      }

      try {
        const beforeIds = new Set(currentShot.timelineEvents.map((e) => e.id));
        candidate = upsertCharacterActionEvent(
          targetProject,
          shot.id,
          layerId,
          { actionId: matchedAction.id, startMs, endMs },
          createId,
        );
        if (endMs > shot.durationMs) extendedForPerformanceByBlock.add(directive.blockIndex);
        const afterShot = candidate.shots.find((s) => s.id === shot.id)!;
        const createdIds = afterShot.timelineEvents
          .filter((e) => !beforeIds.has(e.id))
          .map((e) => e.id);
        plannedPerformances.push({
          directiveId: directive.directiveId,
          blockIndex: directive.blockIndex,
          sourceLineNumber: directive.sourceLineNumber,
          raw: directive.raw,
          dialogueOrdinal: directive.dialogueOrdinal,
          draftRowId: resolvedDraftRowId,
          dialogueId: targetDialogue?.dialogueId ?? null,
          shotId: shot.id,
          shotName: shot.name,
          layerId,
          characterId,
          speakerName: targetName,
          action: directive.action,
          actionLabel: `${PERFORMANCE_ACTION_LABELS[directive.action]}：${matchedAction.name}`,
          property: 'character-action',
          startMs,
          endMs,
          requiredShotDurationMs: null,
          status: 'ready',
          eventIds: createdIds,
          issueCode: null,
          issueMessage: null,
        });
      } catch (error) {
        pushIssue(
          'VALIDATION_FAILED',
          error instanceof Error
            ? `${timingLabel}角色动作应用失败：${error.message}`
            : `${timingLabel}角色动作应用失败。`,
          { layerId, property: 'character-action', startMs, endMs },
        );
      }
      continue;
    }

    if (directive.action === 'action-recipe') {
      if (!matchedRecipe) {
        pushIssue(
          'RECIPE_NOT_FOUND',
          `工程中找不到名为「${directive.recipeName ?? ''}」的操作配方。`,
          { layerId, property: 'action-recipe' },
        );
        continue;
      }

      if (Object.entries(directive.recipeBindings ?? {}).some(([id, target]) => {
        const step = matchedRecipe.steps.find(item => item.id === id);
        return !step || (target !== null && step.kind !== 'action' && step.kind !== 'expression');
      })) {
        pushIssue('VALIDATION_FAILED', '配方绑定引用了未知步骤，或为非动作／表情步骤指定了目标。', { layerId, property: 'action-recipe' });
        continue;
      }

      referencedRecipeIds.add(matchedRecipe.id);
      const bindings = resolveRecipeBindings(
        candidate,
        shot.id,
        layerId,
        matchedRecipe.id,
        {
          ...overrides.recipeBindingsByDirectiveId?.[directive.directiveId],
          ...directive.recipeBindings,
        },
      );
      for (const step of matchedRecipe.steps) {
        if (step.kind === 'motion' && bindings[step.id] !== null) {
          referencedMotionPresetIds.add(step.presetId);
        }
      }

      let range: ReturnType<typeof getRecipeRange>;
      try {
        range = getRecipeRange(candidate, matchedRecipe, startMs, bindings, shot.durationMs);
      } catch (error) {
        pushIssue(
          'VALIDATION_FAILED',
          error instanceof Error ? error.message : '无法读取配方运动时段。',
          { layerId, property: 'action-recipe', startMs },
        );
        continue;
      }
      const { startMs: rangeStartMs, endMs, requiredEndMs } = range;

      if (directive.durationMs !== undefined) {
        pushIssue(
          'RECIPE_DURATION_OVERRIDE_UNSUPPORTED',
          `配方「${matchedRecipe.name}」使用原时长 ${endMs - rangeStartMs}ms，请移除此行的「时长」参数后重试。`,
          { layerId, property: 'action-recipe', startMs: rangeStartMs, endMs },
        );
        continue;
      }

      if (startMs < 0) {
        pushIssue(
          'OUT_OF_SHOT_BOUNDS',
          `${timingLabel}操作配方「${matchedRecipe.name}」起点 ${startMs}ms 小于 0ms。`,
          { layerId, property: 'action-recipe', startMs, endMs },
        );
        continue;
      }

      const needsExtension = requiredEndMs > shot.durationMs;
      if (needsExtension && !extendShotForPerformance) {
        pushIssue(
          'OUT_OF_SHOT_BOUNDS',
          `镜头「${shot.name}」时长 ${shot.durationMs}ms，${timingLabel}配方「${matchedRecipe.name}」（${rangeStartMs}–${endMs}ms）超出镜头边界；可确认延长镜头至 ${requiredEndMs}ms 或跳过此行。`,
          {
            layerId,
            property: 'action-recipe',
            startMs: rangeStartMs,
            endMs,
            requiredShotDurationMs: requiredEndMs,
          },
        );
        continue;
      }

      try {
        const recipeProject = needsExtension
          ? shotService.setDuration(candidate, shot.id, requiredEndMs)
          : candidate;
        const beforeShot = recipeProject.shots.find((s) => s.id === shot.id)!;
        const beforeIds = new Set(beforeShot.timelineEvents.map(event => event.id));
        const beforeLayer = beforeShot.layers.find(entry => entry.id === layerId);
        const motionSteps = matchedRecipe.steps.some(step => step.kind === 'motion' && bindings[step.id] !== null);
        const conflictingKey = beforeLayer && motionSteps && layerCompositeKeyTimes(beforeLayer)
          .some(time => time > 0 && time >= rangeStartMs && time <= endMs);
        if (overrides.pendingUnvoiced && conflictingKey) {
          pushIssue('PROPERTY_CONFLICT', '配方会覆盖已有运动关键帧，已保留原表演。', { layerId, property: 'action-recipe', startMs: rangeStartMs, endMs });
          continue;
        }
        const appliedRecipe = applyActionRecipe(recipeProject, matchedRecipe.id, { shotId: shot.id, layerId, startMs }, bindings,
          directive.recipePresetOverrides);
        const afterShot = appliedRecipe.shots.find(entry => entry.id === shot.id)!;
        const added = afterShot.timelineEvents.filter(event => !beforeIds.has(event.id));
        const afterById = new Map(afterShot.timelineEvents.map(event => [event.id, event]));
        if (overrides.pendingUnvoiced && (beforeShot.timelineEvents.some(event =>
          JSON.stringify(event) !== JSON.stringify(afterById.get(event.id))) || added.some(event =>
          findPropertyOverlap(beforeShot.timelineEvents, event.layerId, propertyOfType(event.type), event.startMs, event.endMs)))) {
          pushIssue('PROPERTY_CONFLICT', '配方与已有动作重叠，已保留原表演。', { layerId, property: 'action-recipe', startMs: rangeStartMs, endMs });
          continue;
        }
        candidate = appliedRecipe;
        if (needsExtension) extendedForPerformanceByBlock.add(directive.blockIndex);
        const createdIds = added.map(event => event.id);
        const afterLayer = afterShot.layers.find(entry => entry.id === layerId);
        // Real per-property artifacts: a property key created at a timestamp
        // that already owned another property must still be claimed.
        const motionKeys = afterLayer
          ? layerCompositeKeyTimes(afterLayer)
              .filter((timeMs) => timeMs >= rangeStartMs && timeMs <= endMs)
              .flatMap((timeMs) => {
                const beforeProperties = new Set(
                  beforeLayer
                    ? layerCompositeKeyPropertiesAtTime(beforeLayer, timeMs)
                    : [],
                );
                const properties = layerCompositeKeyPropertiesAtTime(
                  afterLayer,
                  timeMs,
                ).filter((property) => !beforeProperties.has(property));
                return properties.length > 0 ? [{ timeMs, properties }] : [];
              })
          : [];
        const motionKeyTimes = motionKeys.map((entry) => entry.timeMs);
        plannedPerformances.push({
          directiveId: directive.directiveId,
          blockIndex: directive.blockIndex,
          sourceLineNumber: directive.sourceLineNumber,
          raw: directive.raw,
          dialogueOrdinal: directive.dialogueOrdinal,
          draftRowId: resolvedDraftRowId,
          dialogueId: targetDialogue?.dialogueId ?? null,
          shotId: shot.id,
          shotName: shot.name,
          layerId,
          characterId,
          speakerName: targetName,
          action: directive.action,
          actionLabel: `${PERFORMANCE_ACTION_LABELS[directive.action]}：${matchedRecipe.name}`,
          recipeId: matchedRecipe.id,
          property: 'action-recipe',
          startMs: rangeStartMs,
          endMs,
          requiredShotDurationMs: null,
          status: 'ready',
          eventIds: createdIds,
          ...(motionKeyTimes.length > 0 ? { motionKeyTimes } : {}),
          ...(motionKeys.length > 0 ? { motionKeys } : {}),
          issueCode: null,
          issueMessage: null,
        });
      } catch (error) {
        pushIssue(
          'VALIDATION_FAILED',
          error instanceof Error
            ? `${timingLabel}配方「${matchedRecipe.name}」应用失败：${error.message}`
            : `${timingLabel}配方「${matchedRecipe.name}」应用失败。`,
          { layerId, property: 'action-recipe', startMs: rangeStartMs, endMs },
        );
      }
      continue;
    }

    // 8 legacy basic actions -> official ActionPreset + createPresetEvents + validatePresetApplication + applyPresetEvents
    const presetId = BASIC_PERFORMANCE_PRESET_IDS[directive.action];
    const preset = getActionPreset(presetId);
    const property = propertyOfType(preset.eventType);
    const durationMs = directive.durationMs ?? preset.defaultDurationMs;
    const endMs = startMs + durationMs;

    let expressionId: string | undefined;
    if (directive.action === 'expression') {
      if (!character) {
        pushIssue('TARGET_LAYER_UNRESOLVED', '表情动作只支持角色实例。', { layerId, property });
        continue;
      }
      if (character.mode === 'adaptive-parts' && !character.faceBinding) {
        pushIssue(
          'EXPRESSION_NOT_FOUND',
          `角色「${character.name}」尚未配置脸部表情绑定，无法应用表情「${directive.expressionName ?? ''}」。`,
          { layerId, property, startMs, endMs },
        );
        continue;
      }
      const query = normalizeLookupName(directive.expressionName ?? '');
      const expressions = character.expressions ?? [];
      const matches = expressions.filter(
        (expr) =>
          directive.expressionName?.startsWith('@id:') ? expr.id === directive.expressionName.slice(4)
            : expr.id === directive.expressionName || normalizeLookupName(expr.name) === query,
      );
      if (matches.length !== 1) {
        pushIssue(
          'EXPRESSION_NOT_FOUND',
          `角色「${character.name}」的表情「${directive.expressionName ?? ''}」匹配到 ${matches.length} 项，无法应用。`,
          { layerId, property, startMs, endMs },
        );
        continue;
      }
      expressionId = matches[0]!.id;
    }

    if (startMs < 0) {
      pushIssue(
        'OUT_OF_SHOT_BOUNDS',
        `${timingLabel}「${directive.actionLabel}」起点 ${startMs}ms 小于 0ms。`,
        { layerId, property, startMs, endMs },
      );
      continue;
    }

    let targetProject = candidate;
    if (endMs > shot.durationMs) {
      if (extendShotForPerformance) {
        targetProject = shotService.setDuration(candidate, shot.id, endMs);
      } else {
        pushIssue(
          'OUT_OF_SHOT_BOUNDS',
          `镜头「${shot.name}」时长 ${shot.durationMs}ms，${timingLabel}「${directive.actionLabel}」（${startMs}–${endMs}ms）超出镜头边界；可确认延长镜头至 ${endMs}ms 或跳过此行。`,
          {
            layerId,
            property,
            startMs,
            endMs,
            requiredShotDurationMs: endMs,
          },
        );
        continue;
      }
    }

    const currentShot = targetProject.shots.find((s) => s.id === shot.id)!;
    const conflict = findPropertyOverlap(
      currentShot.timelineEvents,
      layerId,
      property,
      startMs,
      endMs,
    );
    if (conflict) {
      pushIssue(
        'PROPERTY_CONFLICT',
        `镜头「${shot.name}」${timingLabel}「${targetName}」的${PROPERTY_LABELS[property] ?? property}在 ${startMs}–${endMs}ms 与已有动作重叠，保留已有动作。`,
        { layerId, property, startMs, endMs },
      );
      continue;
    }

    const params: CreatePresetEventsParams = { startMs, durationMs };
    if (directive.action === 'move') {
      params.targetX = directive.targetX;
      params.targetY = directive.targetY;
      if (directive.positionReference) {
        const referenceId = resolveSlot(directive.positionReference);
        const nativeLayers = currentShot.layers;
        const moving = nativeLayers.find(item => item.id === layerId);
        const reference = nativeLayers.find(item => item.id === referenceId);
        if (!moving || !reference || moving.id === reference.id ||
            [moving, reference].some(item => item.parentLayerId || item.parentKeys?.length || item.cameraSpace === 'screen')) {
          pushIssue('TARGET_LAYER_UNRESOLVED', '相对移动需要本镜头中两个不同、未挂父级的世界空间对象。',
            { layerId, property, startMs, endMs });
          continue;
        }
        const pose = evaluateShotAtTime(currentShot, startMs, targetProject).layers.find(item => item.id === reference.id);
        if (!pose || pose.control || pose.parentSpace || pose.effectiveCameraSpace === 'screen') {
          pushIssue('TARGET_LAYER_UNRESOLVED', '参考对象在移动开始时没有可用的舞台位置。', { layerId, property, startMs, endMs });
          continue;
        }
        params.targetX = pose.x + (directive.targetX ?? 0);
        params.targetY = pose.y + (directive.targetY ?? 0);
        if (!Number.isFinite(params.targetX) || !Number.isFinite(params.targetY) ||
          params.targetX < 0 || params.targetX > PROJECT_WIDTH || params.targetY < 0 || params.targetY > PROJECT_HEIGHT) {
          pushIssue('VALIDATION_FAILED', '相对移动的目标点超出可写舞台坐标；请减小偏移或直接编辑时间轴。', { layerId, property, startMs, endMs });
          continue;
        }
      }
    } else if (directive.action === 'scale') {
      params.scaleFactor = directive.scaleFactor;
    } else if (directive.action === 'shake') {
      if (directive.amplitudeX !== undefined) params.amplitudeX = directive.amplitudeX;
      if (directive.amplitudeY !== undefined) params.amplitudeY = directive.amplitudeY;
      if (directive.frequencyHz !== undefined) params.frequencyHz = directive.frequencyHz;
    } else if (directive.action === 'expression') {
      params.expressionId = expressionId;
    }

    let events: TimelineEvent[];
    try {
      events = createPresetEvents(
        targetProject,
        shot.id,
        layerId,
        presetId,
        params,
        { createId },
      );
    } catch (error) {
      pushIssue(
        'VALIDATION_FAILED',
        error instanceof Error
          ? `${timingLabel}「${directive.actionLabel}」生成失败：${error.message}`
          : `${timingLabel}「${directive.actionLabel}」生成失败。`,
        { layerId, property, startMs, endMs },
      );
      continue;
    }

    const validation = validatePresetApplication(
      targetProject,
      shot.id,
      layerId,
      events,
    );
    if (!validation.ok) {
      pushIssue(
        'VALIDATION_FAILED',
        `${timingLabel}「${directive.actionLabel}」校验未通过：${validation.errors.join('；')}`,
        { layerId, property, startMs, endMs },
      );
      continue;
    }

    candidate = applyPresetEvents(targetProject, shot.id, events);
    if (endMs > shot.durationMs) extendedForPerformanceByBlock.add(directive.blockIndex);
    plannedPerformances.push({
      directiveId: directive.directiveId,
      blockIndex: directive.blockIndex,
      sourceLineNumber: directive.sourceLineNumber,
      raw: directive.raw,
      dialogueOrdinal: directive.dialogueOrdinal,
      draftRowId: resolvedDraftRowId,
      dialogueId: targetDialogue?.dialogueId ?? null,
      shotId: shot.id,
      shotName: shot.name,
      layerId,
      characterId,
      speakerName: targetName,
      action: directive.action,
      actionLabel: directive.actionLabel,
      property,
      startMs,
      endMs,
      requiredShotDurationMs: null,
      status: 'ready',
      eventIds: events.map((e) => e.id),
      issueCode: null,
      issueMessage: null,
    });
  }

  if (followBlocks.size) {
    const order = new Map(parsed.performances.map((row, i) => [row.directiveId, i]));
    plannedPerformances.sort((a, b) => order.get(a.directiveId)! - order.get(b.directiveId)!);
  }
  const anchors = new Map(parsed.performances.map(row => [row.directiveId, row.anchor]));
  const anchorCoverage = new Map<string, ScriptAnchorCoverage>();
  let directorAffectedActorIds: string[] | undefined;
  let directorBaselineApplied: true | undefined;
  let comparison: { project: Project; name: string; primaryName: string } | undefined;
  if (candidate && options.direction && directionStyle) {
    const plain = candidate;
    const blocksByShotId = options.direction.cameraChoices || options.direction.preferences || hasActiveDirectorPreferences(project) ? new Map(scenePlan.blocks.flatMap(
      block => block.createdShotId ? [[block.createdShotId, block.blockIndex] as const] : [],
    )) : undefined;
    const staged = applyDirectorStylePass(plain, scenePlan.createdShotIds, rawInput, options.direction,
      directionStyle, plannedDialogues, createId, blocksByShotId);
    candidate = staged.project;
    if (options.direction.keepTake) {
      const otherId = options.direction.alternateStyleId;
      const other = otherId && otherId !== directionStyle.id ? resolveDirectorStyle(plain, otherId) : undefined;
      // Both takes start from the same staged identities, not from one take's
      // finished dialogue clock. Reuse draft-row identities so actual audio
      // bindings and user-locked source windows stay attached to the lines.
      const alternate = other ? planScriptPerformanceStyle(project, rawInput, {
        ...options, previousDialogueRows: reconciledDraftRows, previousDialogueRowsAreMapped: true,
        direction: { ...options.direction, styleId: other.id, alternateStyleId: undefined, keepTake: false,
          ...(options.direction.preferences || hasActiveDirectorPreferences(project) ? { preferences: { ...options.direction.preferences, baseStyle: 'selected' as const } } : {}) },
      }, scenePlan).candidateProject : plain;
      if (alternate) comparison = { project: alternate, primaryName: directionStyle.name,
        name: other ? (other.name === directionStyle.name ? `${other.name} B` : other.name) : '无风格基准' };
    }
    for (const reaction of staged.reactions) {
      const dialogue = plannedDialogues.find(row => row.dialogueId === reaction.dialogueId);
      const shot = candidate.shots.find(row => row.id === reaction.shotId);
      const layer = shot?.layers.find(row => row.id === reaction.layerId);
      const prefix = `director:${reaction.ordinal}:`;
      const suffix = reaction.roleKey ? ':' + reaction.roleKey : '';
      const directiveId = prefix + reaction.phase + suffix;
      const excluded = overrides.excludedDirectiveIds ?? [];
      // Explicit pulse pairs are one artistic choice. Dropping either half
      // may leave settled scale wrong or make the reverse pulse jump.
      if (excluded.includes(directiveId) || (reaction.roleKey &&
          (excluded.includes(prefix + 'reaction' + suffix) || excluded.includes(prefix + 'recover' + suffix)))) {
        candidate = { ...candidate, shots: candidate.shots.map(scene => scene.id === reaction.shotId ? { ...scene,
          timelineEvents: scene.timelineEvents.filter(row => row.id !== reaction.eventId) } : scene) };
        continue;
      }
      anchors.set(directiveId, 'end');
      plannedPerformances.push({ directiveId, blockIndex: dialogue?.blockIndex ?? 1, sourceLineNumber: dialogue?.sourceLineNumber ?? 0,
        raw: reaction.label, dialogueOrdinal: reaction.ordinal, draftRowId: dialogue?.draftRowId ?? null, dialogueId: reaction.dialogueId,
        shotId: reaction.shotId, shotName: shot?.name ?? null, layerId: reaction.layerId,
        characterId: layer?.source.kind === 'character' ? layer.source.characterId : null,
        speakerName: dialogue?.speakerName ?? null, action: 'scale', actionLabel: reaction.label, property: 'scale',
        startMs: reaction.startMs, endMs: reaction.endMs, requiredShotDurationMs: null,
        status: 'ready', eventIds: [reaction.eventId], issueCode: null, issueMessage: null });
    }
    // Compare the actual styled content before adding source anchors, which
    // are metadata and must not make an unchanged actor appear directed.
    directorAffectedActorIds = scenePlan.createdShotIds.flatMap(shotId => {
      const before = plain.shots.find(row => row.id === shotId);
      const after = candidate?.shots.find(row => row.id === shotId);
      if (!before || !after) return [];
      return after.layers.flatMap(layer => {
        if (layer.source.kind !== 'character') return [];
        const original = before.layers.find(row => row.id === layer.id);
        const events = (shot: typeof before) => shot.timelineEvents.filter(row => row.layerId === layer.id);
        return original && (layer.x !== original.x || JSON.stringify(events(before)) !== JSON.stringify(events(after))) ? [layer.id] : [];
      });
    });
  }
  let finalCandidate =
    candidate && scenePlan.applicableCount > 0
      ? validateProjectEdit(candidate, captureScriptDialogueAnchors(candidate, plannedPerformances.map(row => ({
        ...row, anchor: anchors.get(row.directiveId) ?? 'start',
      })), createId, (row, coverage) => anchorCoverage.set(row.directiveId, coverage)))
      : null;
  if (finalCandidate && comparison) {
    const alternate = comparison;
    const chooseBaseline = options.directorBaseline && alternate.name === '无风格基准';
    if (chooseBaseline) {
      directorBaselineApplied = true;
      directorAffectedActorIds = [];
      const nonDirector = plannedPerformances.filter(row => !row.directiveId.startsWith('director:'));
      plannedPerformances.splice(0, plannedPerformances.length, ...nonDirector);
      anchorCoverage.clear();
      const baseline = ProjectSchema.parse(captureScriptDialogueAnchors(alternate.project,
        nonDirector.map(row => ({ ...row, anchor: anchors.get(row.directiveId) ?? 'start' })), createId,
        (row, coverage) => anchorCoverage.set(row.directiveId, coverage)));
      const styled = finalCandidate;
      finalCandidate = baseline;
      alternate.project = styled;
      [alternate.name, alternate.primaryName] = [alternate.primaryName, alternate.name];
    }
    const prepared = retainAlternateRetargetActions(finalCandidate, alternate.project, scenePlan.createdShotIds);
    const primary = prepared.primary;
    const takes = scenePlan.createdShotIds.flatMap(shotId => {
      const current = primary.shots.find(row => row.id === shotId);
      const other = prepared.alternate.shots.find(row => row.id === shotId);
      if (!current || !other || current.sharedSceneLink) return [];
      const activeId = createId();
      return [{ shotId, activeId, takes: [{ id: activeId, name: alternate.primaryName, overrides: [] },
        { id: createId(), name: alternate.name, overrides: shotTakeOverrides(current, other) }] }];
    });
    if (takes.length) finalCandidate = ProjectSchema.parse({ ...primary, shotTakes: [...(primary.shotTakes ?? []), ...takes] });
  }
  for (const [index, row] of plannedPerformances.entries()) {
    const coverage = anchorCoverage.get(row.directiveId);
    if (coverage) plannedPerformances[index] = { ...row, anchorCoverage: coverage };
  }

  const blockSummaries: ScriptPerformanceBlockSummary[] = scenePlan.blocks.map(
    (sceneBlock) => {
      const finalShot =
        finalCandidate && sceneBlock.createdShotId
          ? finalCandidate.shots.find((s) => s.id === sceneBlock.createdShotId)
          : undefined;
      return {
        scene: sceneBlock,
        finalDurationMs: finalShot?.durationMs ?? sceneBlock.durationMs,
        extendedForAudio: extendedForAudioByBlock.has(sceneBlock.blockIndex),
        extendedForPerformance: extendedForPerformanceByBlock.has(
          sceneBlock.blockIndex,
        ),
        dialogues: plannedDialogues.filter(
          (d) => d.blockIndex === sceneBlock.blockIndex,
        ),
        performances: plannedPerformances.filter(
          (p) => p.blockIndex === sceneBlock.blockIndex,
        ),
      };
    },
  );

  const scheduledDialogueCount = plannedDialogues.filter(
    (d) => d.status === 'scheduled',
  ).length;
  const unreadyDialogueCount = plannedDialogues.filter(
    (d) => (d.status === 'draft-unready' && !d.dialogueId) || d.status === 'parse-issue',
  ).length;
  const readyPerformanceCount = plannedPerformances.filter(
    (p) => p.status === 'ready',
  ).length;
  const issuePerformanceCount = plannedPerformances.filter(
    (p) => p.status === 'issue',
  ).length;
  const skippedPerformanceCount = plannedPerformances.filter(
    (p) => p.status === 'skipped',
  ).length;

  const audioById = new Map(
    project.assets
      .filter((asset): asset is AudioAsset => asset.kind === 'audio')
      .map((asset) => [asset.id, asset]),
  );
  const recipesById = new Map(
    (project.actionRecipes ?? []).map((recipe) => [recipe.id, recipe]),
  );
  const sortedRecipeIds = [...referencedRecipeIds].sort();
  const staleToken: ScriptPerformanceStaleCheckToken = {
    referencedAudio: [...referencedAudioIds].sort().map((id) => {
      const asset = audioById.get(id);
      return {
        id,
        ...(asset?.durationMs !== undefined ? { durationMs: asset.durationMs } : {}),
        ...(asset?.metadata?.status ? { status: asset.metadata.status } : {}),
      };
    }),
    referencedRecipeIds: sortedRecipeIds,
    referencedRecipes: sortedRecipeIds.map((id) => {
      const recipe = recipesById.get(id);
      return {
        id,
        snapshotJson: recipe ? JSON.stringify(recipe) : '',
      };
    }),
    referencedMotionPresets: [...referencedMotionPresetIds].sort().map((id) => ({
      id,
      snapshotJson: motionPresetSnapshot(project, id),
    })),
  };

  const hasIssues =
    parsed.sceneParseIssues.length > 0 ||
    scenePlan.blockedCount > 0 ||
    (options.bindSpeakerInstances === true && scenePlan.blocks.some(block => block.included && block.issues.length > 0)) ||
    unreadyDialogueCount > 0 ||
    issuePerformanceCount > 0;

  return {
    baseProject: project,
    rawInput,
    parsed,
    scenePlan,
    dialogueDraftRows,
    audioMatchReport,
    blocks: blockSummaries,
    dialogues: plannedDialogues,
    performances: plannedPerformances,
    dialogueIdByDraftRowId,
    candidateProject: finalCandidate,
    ...(scheduledShots && { scheduledShots }),
    createdShotIds: scenePlan.createdShotIds,
    applicableBlockCount: scenePlan.applicableCount,
    scheduledDialogueCount,
    unreadyDialogueCount,
    readyPerformanceCount,
    issuePerformanceCount,
    skippedPerformanceCount,
    hasIssues,
    overrides,
    extendShotForPerformance,
    speechPace,
    ...(options.direction ? { direction: options.direction } : {}),
    ...(directorAffectedActorIds ? { directorAffectedActorIds } : {}),
    ...(directorBaselineApplied ? { directorBaselineApplied } : {}),
    staleToken,
  };
}

/**
 * Apply a `ScriptPerformancePlan` onto `currentProject`, verifying staleness
 * and explicit partial-confirmation policy, and returning a single validated
 * `Project` for ONE `editorProjectStore.updateProject` (1 Undo/Redo).
 */
export function applyScriptPerformancePlan(
  currentProject: Project,
  plan: ScriptPerformancePlan,
  options: ApplyScriptPerformanceOptions = {},
): ScriptPerformanceApplyResult {
  const stale = isScriptPerformancePlanStale(currentProject, plan);
  if (stale.stale) {
    return {
      ok: false,
      errorCode: 'STALE_PLAN',
      message: stale.reason ?? '工程或引用素材已变化，请重新解析剧本计划。',
    };
  }

  if (
    plan.applicableBlockCount === 0 ||
    !plan.candidateProject ||
    plan.createdShotIds.length === 0
  ) {
    return {
      ok: false,
      errorCode: 'NO_APPLICABLE_SCENES',
      message: '没有可生成的有效镜头。',
    };
  }

  if (options.allowPartialConfirm === false && plan.hasIssues) {
    const firstPerfIssue = plan.performances.find((p) => p.status === 'issue');
    const firstDialogueIssue = plan.dialogues.find(
      (d) => d.status === 'draft-unready' || d.status === 'parse-issue',
    );
    const firstSceneIssue = plan.parsed.sceneParseIssues[0];
    return {
      ok: false,
      errorCode: 'HAS_ISSUES',
      message:
        firstPerfIssue?.issueMessage ??
        firstDialogueIssue?.issueMessage ??
        firstSceneIssue?.message ??
        '剧本计划存在未处理的行级问题；请修正后重试或显式确认仅应用合法子集。',
    };
  }

  if (currentProject === plan.baseProject) {
    return {
      ok: true,
      project: ProjectSchema.parse(plan.candidateProject),
      createdShotIds: plan.createdShotIds,
      firstShotId: plan.createdShotIds[0]!,
      dialogueIdByDraftRowId: plan.dialogueIdByDraftRowId,
      blocks: plan.blocks,
      dialogues: plan.dialogues,
      performances: plan.performances,
      scheduledDialogueCount: plan.scheduledDialogueCount,
      readyPerformanceCount: plan.readyPerformanceCount,
      issuePerformanceCount: plan.issuePerformanceCount,
    };
  }

  // Re-plan cleanly against the updated currentProject while preserving
  // resolved draftRowIds and overrides.
  const replanned = planScriptPerformance(currentProject, plan.rawInput, {
    ...options,
    previousDialogueRows: plan.dialogueDraftRows,
    previousDialogueRowsAreMapped: true,
    overrides: plan.overrides,
    extendShotForPerformance: plan.extendShotForPerformance,
    speechPace: plan.speechPace,
    direction: plan.direction,
  });

  if (
    replanned.applicableBlockCount === 0 ||
    !replanned.candidateProject ||
    replanned.createdShotIds.length === 0
  ) {
    return {
      ok: false,
      errorCode: 'APPLY_FAILED',
      message: '重新应用剧本表演计划失败，请重新解析后再试。',
    };
  }

  if (options.allowPartialConfirm === false && replanned.hasIssues) {
    const firstPerfIssue = replanned.performances.find((p) => p.status === 'issue');
    const firstDialogueIssue = replanned.dialogues.find(
      (d) => d.status === 'draft-unready' || d.status === 'parse-issue',
    );
    const firstSceneIssue = replanned.parsed.sceneParseIssues[0];
    return {
      ok: false,
      errorCode: 'HAS_ISSUES',
      message:
        firstPerfIssue?.issueMessage ??
        firstDialogueIssue?.issueMessage ??
        firstSceneIssue?.message ??
        '重新解析后剧本计划存在未处理的行级问题；请重新确认后再应用。',
    };
  }

  return {
    ok: true,
    project: replanned.candidateProject,
    createdShotIds: replanned.createdShotIds,
    firstShotId: replanned.createdShotIds[0]!,
    dialogueIdByDraftRowId: replanned.dialogueIdByDraftRowId,
    blocks: replanned.blocks,
    dialogues: replanned.dialogues,
    performances: replanned.performances,
    scheduledDialogueCount: replanned.scheduledDialogueCount,
    readyPerformanceCount: replanned.readyPerformanceCount,
    issuePerformanceCount: replanned.issuePerformanceCount,
  };
}
