import { GenesisPlanCompareControl } from './GenesisPlanCompareControl';
import { MuseAdaptationDraftControl } from './MuseAdaptationDraftControl';
import type { MuseAdaptation } from '../../../domain/models/museAdaptation';
import { ProductionMaterialNeedSchema, type ProductionMaterialNeed } from '../../../shared/production-material-needs';
import { inspectProductionSceneNeeds } from '../../../domain/scene/productionSceneNeeds';
import { DirectorStyleControls } from './DirectorStyleControls';
import type { ScriptDirection } from '../../../domain/models/directorStyle';
import { Button, useConfirmDialog } from '../../ui';
import { QuickSceneTemplates } from './QuickSceneTemplates';
import { AssetAudioPreview } from '../assets/AssetAudioPreview';
import { QuickScenePerformance } from './QuickScenePerformance';
import { QuickSceneResourcePicker } from './QuickSceneResourcePicker';
import { applyQuickSceneBatch } from './quickScenePlacement';
import { QuickSceneDraftList } from './QuickSceneDraftList';
import { carryQuickSceneBindings, changeQuickSceneField, quickSceneParseOptions, quickSceneSlotMap, quickSceneTextOffset, readQuickSceneDrafts, rebaseQuickSceneDirectives, reconcileQuickSceneDirectives, writeQuickSceneDrafts, type QuickSceneDraft } from './quickSceneDraft';
import { findSceneTemplate, templateSceneSlots } from '../../../domain/scene/templateScene';
import { GenesisScriptUpdatePanel } from './GenesisScriptUpdatePanel';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import '../../styles/features/shots/wf03-auto-scene.css';
import {
  applyScriptPerformancePlan,
  createDraftRowIdGenerator,
  dialogueDraftSpeakerKey,
  isAudioAssetReady,
  isScriptPerformancePlanStale,
  listUsableBackgroundCandidates,
  listUsableCharacterCandidates,
  listUsablePropCandidates,
  normalizeSceneResourceName,
  parseScriptPerformanceInput,
  parseScriptSceneInput,
  type SceneBlockOverrides,
  planScriptPerformance,
  type AudioAsset,
  type PlannedScriptDialogueRow,
  type Project,
  type SceneBackgroundRef,
  type SceneDraftBlock,
  type ScenePlanOverrides,
  type ScenePropRef,
  type ShotTemplate,
  type Shot,
  type ScriptDialogueAudioOverride,
  type ScriptPerformanceBlockSummary,
  type ScriptPerformancePlan,
  type StableDialogueDraftRow,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import type { GenesisScriptCommitResponse } from '../../../shared/genesis-script-api';
import { GenesisScriptContext } from './GenesisScriptContext';
import { scenePreviewStore } from '../../stores/scenePreviewStore';
import { shotStore } from '../../stores/shotStore';
import { dialoguePerformanceLinkStore } from '../../stores/dialoguePerformanceLinkStore';

export interface AutoScenePanelProps {
  snapshot: EditorProjectSnapshot | null;
  onBack: () => void;
  /** The Shot activity is the visible resource activity. */
  active?: boolean;
  /** The hosting resource panel is visible (not closed or folded). */
  panelVisible?: boolean;
  /** The formal editor playback owner is preparing or playing. */
  playbackActive?: boolean;
  quick?: boolean;
  onDraftPresence?: (present: boolean) => void;
}

function quickSceneTransition(project: Project | null, before: string, after: string, choice?: SceneBlockOverrides) {
  const previous = parseScriptSceneInput(before, quickSceneParseOptions).blocks[0];
  const next = parseScriptSceneInput(after, quickSceneParseOptions).blocks[0];
  const templateId = previous?.templateName === next?.templateName ? choice?.templateId : undefined;
  const oldTemplate = project && previous ? findSceneTemplate(project, previous, choice) : undefined;
  const newTemplate = project && next ? findSceneTemplate(project, next, { templateId }) : undefined;
  const oldSlots = oldTemplate && templateSceneSlots(oldTemplate.snapshot);
  const newSlots = newTemplate && templateSceneSlots(newTemplate.snapshot);
  const cast = quickSceneSlotMap(previous?.cast ?? [], next?.cast ?? [],
    oldSlots?.cast.map(layer => `${oldTemplate?.id}:${layer.id}`) ?? [],
    newSlots?.cast.map(layer => `${newTemplate?.id}:${layer.id}`) ?? []);
  const prop = quickSceneSlotMap(previous?.props ?? [], next?.props ?? [],
    oldSlots?.props.map(layer => `${oldTemplate?.id}:${layer.id}`) ?? [],
    newSlots?.props.map(layer => `${newTemplate?.id}:${layer.id}`) ?? []);
  const remap = <T,>(slots: ReadonlyMap<number, number>, overrides: Readonly<Record<number, T>> | undefined) =>
    overrides && Object.fromEntries([...slots].flatMap(([oldIndex, index]) =>
      overrides[oldIndex] === undefined ? [] : [[index, overrides[oldIndex]]]));
  return {
    slots: { cast, prop,
      draftCast: quickSceneSlotMap(previous?.cast ?? [], next?.cast ?? [], [], []),
      draftProps: quickSceneSlotMap(previous?.props ?? [], next?.props ?? [], [], []),
    },
    choice: choice && {
      included: choice.included, templateId, durationMs: choice.durationMs,
      background: previous?.backgroundName === next?.backgroundName ? choice.background : undefined,
      cast: remap(cast, choice.cast), props: remap(prop, choice.props),
      castPositions: remap(cast, choice.castPositions), propPositions: remap(prop, choice.propPositions),
      stance: previous?.stance.raw === next?.stance.raw ? choice.stance : undefined,
    },
  };
}

function uniqueSceneIndices(blocks: readonly SceneDraftBlock[]): Map<string, number | null> {
  const indices = new Map<string, number | null>();
  for (const block of blocks) {
    const key = JSON.stringify([
      block.shotName, block.durationMs, block.durationExplicit,
      block.backgroundName, block.cast, block.props, block.stance,
    ]);
    indices.set(key, indices.has(key) ? null : block.index);
  }
  return indices;
}

function buildExampleTemplate(project: Project | null): string {
  const bg = project
    ? listUsableBackgroundCandidates(project).find((c) => c.usable)?.name
    : undefined;
  const chars = project
    ? listUsableCharacterCandidates(project)
        .filter((c) => c.usable)
        .map((c) => c.name)
    : [];
  const bgLine = bg ? `背景：${bg}` : '背景：无';
  const cast1 = chars[0] ? `出场：${chars[0]}` : '出场：无';
  const cast2 =
    chars.length >= 2
      ? `出场：${chars[0]}、${chars[1]}\n站位：双人对话`
      : chars[0]
        ? `出场：${chars[0]}\n站位：居中`
        : '出场：无';

  return [
    '镜头：开场空镜',
    bgLine,
    cast1,
    '时长：3s',
    '---',
    '镜头：对话镜头',
    bgLine,
    cast2,
    '时长：4s',
  ].join('\n');
}

function buildScriptPerformanceExample(project: Project | null): string {
  const bg = project
    ? listUsableBackgroundCandidates(project).find((c) => c.usable)?.name
    : undefined;
  const chars = project
    ? listUsableCharacterCandidates(project)
        .filter((c) => c.usable)
        .map((c) => c.name)
    : [];
  const c1 = chars[0] ?? '师兄';
  const c2 = chars[1] ?? '小师妹';
  const bgLine = bg ? `背景：${bg}` : '背景：排练室';
  const castLine = `出场：${c1}、${c2}\n站位：双人对话`;

  return [
    '镜头：第一幕',
    bgLine,
    ...(bg ? [] : ['道具：圆凳']),
    castLine,
    '对白：',
    `${c1}：听我解释。`,
    `${c2}：你又偷懒了！`,
    '表演：',
    '1｜左入场',
    '2｜抖动',
    '---',
    '镜头：第二幕',
    bgLine,
    castLine,
    '对白：',
    `${c2}：快去修炼。`,
    `${c1}：知道了。`,
    '表演：',
    '3｜淡入',
    '4｜移动｜x=1260｜y=760',
  ].join('\n');
}

function encodeBackgroundRef(ref: SceneBackgroundRef): string {
  if (ref.kind === 'empty') return 'empty';
  if (ref.kind === 'image') return `image:${ref.assetId}`;
  return `graphic:${ref.animationId}`;
}

function decodeBackgroundRef(value: string): SceneBackgroundRef {
  if (value === 'empty') return { kind: 'empty' };
  if (value.startsWith('image:')) {
    return { kind: 'image', assetId: value.slice('image:'.length) };
  }
  if (value.startsWith('graphic:')) {
    return { kind: 'graphic', animationId: value.slice('graphic:'.length) };
  }
  return { kind: 'empty' };
}

function encodePropRef(ref: ScenePropRef | null): string {
  if (!ref) return 'skip';
  if (ref.kind === 'image') return `image:${ref.assetId}`;
  return `animation:${ref.animationId}`;
}

function decodePropRef(value: string): ScenePropRef | 'skip' {
  if (value === 'skip') return 'skip';
  if (value.startsWith('image:')) {
    return { kind: 'image', assetId: value.slice('image:'.length) };
  }
  if (value.startsWith('animation:')) {
    return { kind: 'animation', animationId: value.slice('animation:'.length) };
  }
  return 'skip';
}

function withChoice<T>(choices: Readonly<Record<number, T>> | undefined, index: number, choice: T | undefined): Record<number, T> {
  const next = { ...choices };
  if (choice === undefined) delete next[index];
  else next[index] = choice;
  return next;
}

export function AutoScenePanel({
  snapshot,
  onBack,
  active = true,
  panelVisible = true,
  playbackActive = false,
  quick = false,
  onDraftPresence,
}: AutoScenePanelProps): React.JSX.Element {
  const project = snapshot?.project ?? null;
  const { requestConfirmResult, confirmDialog } = useConfirmDialog();
  const genesis = useContext(GenesisScriptContext);
  const [submitting, setSubmitting] = useState(false);
  const [updateMode, setUpdateMode] = useState(false);
  const submission = useRef<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [rawInput, setRawInput] = useState('');
  const [sourceDraft, setSourceDraft] = useState<{ script: string; adaptation: MuseAdaptation; sessionKey: string }>();
  const [needCheck, setNeedCheck] = useState<{ key: string; snapshot: EditorProjectSnapshot; result: ReturnType<typeof inspectProductionSceneNeeds> }>();
  const [materialDraft, setMaterialDraft] = useState<{ key: string; rows: ProductionMaterialNeed[] }>();
  const [materialInput, setMaterialInput] = useState({ blockIndex: '1', kind: 'effect' as ProductionMaterialNeed['kind'], name: '', castSlot: '1' });
  const [needOrderText, setNeedOrderText] = useState('');
  const [needOrderError, setNeedOrderError] = useState('');
  const [directorDirection, setDirectorDirection] = useState<ScriptDirection>();
  const [rawDirector, setRawDirector] = useState(false);
  const selectionAfterRebase = useRef<{ field: HTMLTextAreaElement; start: number; end: number } | null>(null);
  useLayoutEffect(() => {
    const selection = selectionAfterRebase.current;
    selectionAfterRebase.current = null;
    if (selection && document.activeElement === selection.field) selection.field.setSelectionRange(selection.start, selection.end);
  }, [rawInput]);
  const [drafts, setDrafts] = useState<readonly QuickSceneDraft[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [textMode, setTextMode] = useState(false);
  const [templateBrowse, setTemplateBrowse] = useState(false);
  const [auditionRow, setAuditionRow] = useState<string | null>(null);
  const closeAudition = useCallback(() => setAuditionRow(null), []);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [previewRequested, setPreviewRequested] = useState(false);
  const nextQuickId = useRef(0);
  const createQuickId = () => `quick-${++nextQuickId.current}`;
  const selectedDraftId = drafts.some(row => row.id === activeDraftId) ? activeDraftId : drafts[0]?.id ?? null;
  const [sceneOverrides, setSceneOverrides] = useState<ScenePlanOverrides>({});
  const [audioOverrideState, setAudioOverrideState] = useState<{
    sessionKey: string;
    entries: Readonly<Record<string, ScriptDialogueAudioOverride>>;
  }>({ sessionKey: '', entries: {} });
  const [excludedDirectiveIds, setExcludedDirectiveIds] = useState<readonly string[]>([]);
  const [extendShotForPerformance, setExtendShotForPerformance] = useState(false);
  const [speechOptions, setSpeechOptions] = useState<{
    sessionKey: string;
    pace: number;
    durations: Readonly<Record<string, number>>;
  } | null>(null);
  const [selectedPreviewIndex, setSelectedPreviewIndex] = useState<number | null>(
    null,
  );
  const [pinnedEntry, setPinnedEntry] = useState<{
    readonly key: string;
    readonly plan: ScriptPerformancePlan | null;
    readonly revision: number;
    readonly token?: string;
  } | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [errorMessage, setErrorMessage] = useState('');
  const previousDialogueRowsRef = useRef<readonly StableDialogueDraftRow[]>([]);
  const nextDraftRowIdRef = useRef<() => string>(createDraftRowIdGenerator());
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const projectSessionKey = `${projectInstanceId ?? 'none'}::${snapshot?.projectRoot ?? ''}::${project?.id ?? ''}`;
  const lastProjectSessionKeyRef = useRef<string>(projectSessionKey);

  if (lastProjectSessionKeyRef.current !== projectSessionKey) {
    lastProjectSessionKeyRef.current = projectSessionKey;
    previousDialogueRowsRef.current = [];
    nextDraftRowIdRef.current = createDraftRowIdGenerator();
  }

  const audioOverrides = useMemo(
    () =>
      audioOverrideState.sessionKey === projectSessionKey
        ? audioOverrideState.entries
        : {},
    [audioOverrideState, projectSessionKey],
  );

  useEffect(() => {
    setAudioOverrideState({ sessionKey: projectSessionKey, entries: {} });
    setSceneOverrides({});
    setExcludedDirectiveIds([]);
    setPinnedEntry(null);
    setDirectorDirection(undefined);
    setRawDirector(false);
    setNeedOrderText('');
    setNeedOrderError('');
    setNeedCheck(undefined);
    setErrorMessage('');
  }, [projectSessionKey]);

  const currentSourceDraft = sourceDraft?.sessionKey === projectSessionKey ? sourceDraft : undefined;
  const adaptationStale = Boolean(currentSourceDraft && currentSourceDraft.script !== rawInput);
  const adaptation = adaptationStale ? undefined : currentSourceDraft?.adaptation;
  const activeSpeechOptions = speechOptions?.sessionKey === projectSessionKey ? speechOptions : null;
  const inputKey = useMemo(
    () =>
      `${projectSessionKey}::${refreshNonce}::${extendShotForPerformance ? '1' : '0'}::${rawInput}::${JSON.stringify(sceneOverrides)}::${JSON.stringify(audioOverrides)}::${JSON.stringify(excludedDirectiveIds)}::${JSON.stringify(activeSpeechOptions)}::${JSON.stringify(directorDirection)}::${rawDirector}::${JSON.stringify(currentSourceDraft)}`,
    [
      activeSpeechOptions,
      currentSourceDraft,
      directorDirection,
      rawDirector,
      audioOverrides,
      excludedDirectiveIds,
      extendShotForPerformance,
      projectSessionKey,
      rawInput,
      refreshNonce,
      sceneOverrides,
    ],
  );

  const materialKey = JSON.stringify([projectSessionKey, rawInput]);
  // Script ordinals and declared cast slots are tied only to this exact draft;
  // resolving materials, refreshing or changing scene overrides must not erase them.
  const activeMaterialNeeds = materialDraft?.key === materialKey ? materialDraft.rows : [];
  useEffect(() => { setMaterialDraft(undefined); setNeedCheck(undefined); }, [materialKey]);
  const liveInputKey = useRef(inputKey);
  liveInputKey.current = inputKey;

  // Plan once per inputKey, pinning the plan to the project snapshot that
  // generated it so external project/reference mutations trigger stale-plan guard.
  const activePlan: ScriptPerformancePlan | null = useMemo(() => {
    if ((quick && (!active || !panelVisible || playbackActive)) || updateMode || !project || !rawInput.trim()) {
      return null;
    }
    if (pinnedEntry && pinnedEntry.key === inputKey && (!quick || pinnedEntry.revision === snapshot?.revision)) {
      return pinnedEntry.plan;
    }
    if (genesis) return null;
    return planScriptPerformance(project, rawInput, {
      previousDialogueRows: previousDialogueRowsRef.current,
      previousDialogueRowsAreMapped: quick,
      createDraftRowId: nextDraftRowIdRef.current,
      overrides: {
        scene: sceneOverrides,
        pendingUnvoiced: quick,
        retainInvalidHeaderDrafts: quick,
        audioByDraftRowId: audioOverrides,
        dialogueDurationByDraftRowId: activeSpeechOptions?.durations,
        excludedDirectiveIds,
      },
      extendShotForPerformance,
      speechPace: activeSpeechOptions?.pace,
      direction: directorDirection,
      inheritDirectorPreferences: !rawDirector,
    });
  }, [
    activeSpeechOptions,
    directorDirection,
    rawDirector,
    audioOverrides,
    excludedDirectiveIds,
    extendShotForPerformance,
    genesis,
    inputKey,
    pinnedEntry,
    project,
    rawInput,
    sceneOverrides, updateMode, quick, active, panelVisible, playbackActive, snapshot?.revision,
  ]);

  useEffect(() => {
    if (!project || !rawInput.trim()) {
      previousDialogueRowsRef.current = [];
      setAudioOverrideState((current) =>
        current.sessionKey === projectSessionKey &&
        Object.keys(current.entries).length === 0
          ? current
          : { sessionKey: projectSessionKey, entries: {} },
      );
      if (pinnedEntry !== null) setPinnedEntry(null);
      return;
    }
    if (activePlan) {
      previousDialogueRowsRef.current = activePlan.dialogueDraftRows;
      const activeIds = new Set(
        activePlan.dialogueDraftRows.map((row) => row.draftRowId),
      );
      setAudioOverrideState((current) => {
        if (current.sessionKey !== projectSessionKey) return current;
        const keys = Object.keys(current.entries);
        if (keys.every((id) => activeIds.has(id))) return current;
        const pruned: Record<string, ScriptDialogueAudioOverride> = {};
        for (const id of keys) {
          if (activeIds.has(id)) pruned[id] = current.entries[id]!;
        }
        return { sessionKey: projectSessionKey, entries: pruned };
      });
    }
    if (!genesis && (pinnedEntry?.key !== inputKey || (quick && pinnedEntry.revision !== snapshot?.revision))) {
      setPinnedEntry({
        key: inputKey,
        plan: activePlan,
        revision: snapshot?.revision ?? -1,
      });
    }
  }, [
    activePlan,
    genesis,
    inputKey,
    pinnedEntry,
    project,
    projectSessionKey,
    rawInput,
    snapshot?.revision,
  ]);

  useEffect(() => {
    if (adaptationStale || submitting || (quick && (!active || !panelVisible || playbackActive)) || updateMode || !genesis || !snapshot || projectInstanceId === null || !rawInput.trim() || (pinnedEntry?.key === inputKey && (!quick || pinnedEntry.revision === snapshot.revision))) return;
    let live = true;
    const timer = window.setTimeout(() => {
      void genesis.plan({
        projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        openInstanceId: projectInstanceId, script: rawInput, scene: sceneOverrides, pendingUnvoiced: quick,
        retainInvalidHeaderDrafts: quick,
        previousDialogueRows: [...previousDialogueRowsRef.current], previousDialogueRowsAreMapped: quick,
        audioByDraftRowId: { ...audioOverrides }, dialogueDurationByDraftRowId: activeSpeechOptions?.durations,
        speechPace: activeSpeechOptions?.pace, direction: directorDirection, ...(rawDirector && { inheritDirectorPreferences: false as const }), extendShotForPerformance,
        excludedDirectiveIds: [...excludedDirectiveIds], adaptation,
      }).then(result => {
        if (!live) return;
        if (result.ok) {
          setErrorMessage('');
          setPinnedEntry({ key: inputKey, revision: snapshot.revision, token: result.token, plan: result.plan });
        }
        else setErrorMessage(result.message);
      }).catch(() => { if (live) setErrorMessage('无法解析，检查工程是否仍然打开。'); });
    }, 120);
    return () => { live = false; window.clearTimeout(timer); };
  }, [adaptation, adaptationStale, activeSpeechOptions, directorDirection, rawDirector, audioOverrides, excludedDirectiveIds, extendShotForPerformance, genesis, inputKey,
    pinnedEntry?.key, pinnedEntry?.revision, projectInstanceId, rawInput, sceneOverrides, snapshot, updateMode, quick, active, panelVisible, playbackActive, submitting]);

  const staleCheck = useMemo(() => {
    if (!project || !activePlan) return { stale: false };
    const referenceCheck = pinnedEntry?.token ? { stale: false } : isScriptPerformancePlanStale(project, activePlan);
    if (referenceCheck.stale) return referenceCheck;
    // A plan is only confirmable for the revision it was planned against. A
    // same-name or same-reference edit elsewhere still invalidates the plan.
    if (
      pinnedEntry !== null &&
      pinnedEntry.revision !== (snapshot?.revision ?? -1)
    ) {
      return {
        stale: true,
        reason: '工程内容已变更，请重新解析剧本计划。',
      };
    }
    return referenceCheck;
  }, [activePlan, pinnedEntry, project, snapshot?.revision]);

  // Hidden/folded panel, another resource activity or playback suspends the
  // read-only canvas preview. The script, configuration and selected preview
  // shot stay as a legal draft and are re-validated when the workspace returns.
  const workspaceSuspended = !active || !panelVisible || playbackActive;
  useEffect(() => {
    if (workspaceSuspended || submitting) closeAudition();
  }, [closeAudition, submitting, workspaceSuspended]);
  const suspendReason = playbackActive
    ? '播放中暂不能生成，暂停后会恢复预览。'
    : '资源面板未显示，展开后会自动恢复预览。';

  const changeDrafts = (next: readonly QuickSceneDraft[],
    clone?: { readonly sourceId: string; readonly draftId: string }, settling = false, authoredText?: string) => {
    if (!settling && submission.current) return;
    const previous = new Map(drafts.map((row, index) => [row.id, index + 1]));
    const transitions = new Map(next.flatMap(row => {
      const oldIndex = previous.get(clone?.draftId === row.id ? clone.sourceId : row.id);
      return oldIndex === undefined ? [] : [[row.id,
        quickSceneTransition(project, drafts[oldIndex - 1]!.text, row.text, sceneOverrides[oldIndex])] as const];
    }));
    const change = reconcileQuickSceneDirectives(drafts, next, clone,
      new Map([...transitions].map(([id, transition]) => [id, transition.slots])));
    const revisedText = writeQuickSceneDrafts(change.rows, authoredText);
    const bindings = carryQuickSceneBindings(drafts, change, excludedDirectiveIds,
      previousDialogueRowsRef.current, nextDraftRowIdRef.current, rawInput, revisedText);
    previousDialogueRowsRef.current = bindings.dialogueRows;
    const retainedDialogueIds = new Set(bindings.dialogueRows.map(row => row.draftRowId));
    const keep = <T,>(entries: Readonly<Record<string, T>>) =>
      Object.fromEntries(Object.entries(entries).flatMap(([id, entry]) => {
        const cloneId = bindings.copiedDialogueIds.get(id);
        return [...(retainedDialogueIds.has(id) ? [[id, entry] as const] : []),
          ...(cloneId ? [[cloneId, entry] as const] : [])];
      }));
    setSpeechOptions(current => current && ({ ...current, durations: keep(current.durations) }));
    setAudioOverrideState(current => ({ ...current, entries: keep(current.entries) }));
    setSceneOverrides(Object.fromEntries(change.rows.flatMap((row, index) => {
      const choice = transitions.get(row.id)?.choice;
      return choice ? [[index + 1, choice]] : [];
    })));
    setDrafts(change.rows);
    onDraftPresence?.(change.rows.length > 0);
    setRawInput(revisedText);
    setPinnedEntry(null);
    setExcludedDirectiveIds(bindings.excluded);
    setSelectedPreviewIndex(null);
    setErrorMessage('');
    return revisedText;
  };

  const appendIncomingScript = (input: string) => {
    const added = readQuickSceneDrafts(input, [], createQuickId);
    changeDrafts(rebaseQuickSceneDirectives(added, [...drafts, ...added]));
  };

  const handleInputChange = (nextText: string, replace = false, field?: HTMLTextAreaElement): void => {
    if (submission.current) return;
    if (quick) {
      const revised = changeDrafts(readQuickSceneDrafts(nextText, replace ? [] : drafts, createQuickId), undefined, false, nextText);
      if (field && revised !== undefined && revised !== nextText && revised !== rawInput) selectionAfterRebase.current = {
        field, start: quickSceneTextOffset(nextText, revised, field.selectionStart),
        end: quickSceneTextOffset(nextText, revised, field.selectionEnd),
      };
      return;
    }
    if (
      project && activePlan && nextText !== rawInput &&
      (Object.keys(sceneOverrides).length > 0 || excludedDirectiveIds.length > 0)
    ) {
      const previous = activePlan.parsed;
      const next = parseScriptPerformanceInput(nextText, project.characters);
      const previousIndices = uniqueSceneIndices(previous.sceneBlocks);
      const nextIndices = uniqueSceneIndices(next.sceneBlocks);
      const retainedIndices = new Map<number, number>();
      for (const [key, oldIndex] of previousIndices) {
        const newIndex = nextIndices.get(key);
        if (oldIndex != null && newIndex != null) {
          retainedIndices.set(oldIndex, newIndex);
        }
      }
      // Ordinals can be reused by edited or inserted scenes. Carry choices
      // forward only for uniquely identical parsed scene inputs.
      setSceneOverrides((current) => {
        const retained: Record<number, ScenePlanOverrides[number]> = {};
        for (const [oldIndex, newIndex] of retainedIndices) {
          const choice = current[oldIndex];
          if (choice) retained[newIndex] = choice;
        }
        return retained;
      });
      setExcludedDirectiveIds((current) => current.filter((id) => {
        const oldRow = previous.performances.find((row) => row.directiveId === id);
        const nextRow = next.performances.find((row) => row.directiveId === id);
        if (
          !oldRow || !nextRow || oldRow.raw !== nextRow.raw ||
          retainedIndices.get(oldRow.blockIndex) !== nextRow.blockIndex
        ) return false;
        const oldAnchor = previous.dialogues.find((row) => row.ordinal === oldRow.dialogueOrdinal);
        const nextAnchor = next.dialogues.find((row) => row.ordinal === nextRow.dialogueOrdinal);
        return oldAnchor?.raw === nextAnchor?.raw &&
          (oldAnchor === undefined || retainedIndices.get(oldAnchor.blockIndex) === nextAnchor?.blockIndex);
      }));
    }
    setRawInput(nextText);
    setErrorMessage('');
  };

  const latestPasteContextRef = useRef({
    snapshot,
    rawInput,
    drafts,
    quick,
    textMode,
    workspaceSuspended,
    handleInputChange,
    appendIncomingScript,
  });
  latestPasteContextRef.current = {
    snapshot,
    rawInput,
    drafts,
    quick,
    textMode,
    workspaceSuspended,
    handleInputChange,
    appendIncomingScript,
  };

  const updateBlockOverride = (
    blockIndex: number,
    updater: (
      current: ScenePlanOverrides[number] | undefined,
    ) => ScenePlanOverrides[number],
  ): void => {
    if (submission.current) return;
    setErrorMessage('');
    setSceneOverrides((current) => ({
      ...current,
      [blockIndex]: updater(current[blockIndex]),
    }));
  };

  const updateAudioOverride = (
    draftRowId: string,
    audioAssetId: string | null,
    speakerKey: string,
    sourceRange?: { readonly sourceStartMs?: number; readonly sourceEndMs?: number },
  ): void => {
    if (submission.current) return;
    setErrorMessage('');
    setAudioOverrideState((current) => ({
      sessionKey: projectSessionKey,
      entries: {
        ...(current.sessionKey === projectSessionKey ? current.entries : {}),
        [draftRowId]: { audioAssetId, speakerKey, ...sourceRange },
      },
    }));
  };

  const toggleDirectiveExcluded = (directiveId: string): void => {
    if (submission.current) return;
    setErrorMessage('');
    setExcludedDirectiveIds((current) =>
      current.includes(directiveId)
        ? current.filter((id) => id !== directiveId)
        : [...current, directiveId],
    );
  };

  const usableBackgrounds = useMemo(
    () => (project ? listUsableBackgroundCandidates(project).filter((c) => c.usable) : []),
    [project],
  );
  const usableCharacters = useMemo(
    () => (project ? listUsableCharacterCandidates(project).filter((c) => c.usable) : []),
    [project],
  );
  const usableProps = useMemo(
    () => (project ? listUsablePropCandidates(project).filter((c) => c.usable) : []),
    [project],
  );
  const readyAudioAssets = useMemo(
    () =>
      project
        ? project.assets.filter(
            (asset): asset is AudioAsset =>
              asset.kind === 'audio' && isAudioAssetReady(asset),
          )
        : [],
    [project],
  );

  const applicableBlocks = useMemo(
    () =>
      activePlan?.blocks.filter((b) => b.scene.applicable && b.scene.createdShotId) ??
      [],
    [activePlan],
  );

  const effectivePreviewBlock: ScriptPerformanceBlockSummary | null = useMemo(() => {
    if (applicableBlocks.length === 0) return null;
    const selectedIndex = quick && selectedDraftId ? drafts.findIndex(row => row.id === selectedDraftId) + 1 : selectedPreviewIndex;
    if (selectedIndex !== null) {
      const matched = applicableBlocks.find(
        (b) => b.scene.blockIndex === selectedIndex,
      );
      if (matched) return matched;
    }
    return quick && selectedIndex ? null : applicableBlocks[0] ?? null;
  }, [applicableBlocks, drafts, quick, selectedDraftId, selectedPreviewIndex]);

  // Sync read-only preview to the main canvas without mutating EditorProjectStore.
  useEffect(() => {
    if (
      workspaceSuspended || submitting ||
      (quick && !previewRequested) ||
      !activePlan ||
      !activePlan.candidateProject ||
      !effectivePreviewBlock?.scene.createdShotId ||
      staleCheck.stale
    ) {
      scenePreviewStore.clear();
      return;
    }
    const shotIndex = applicableBlocks.findIndex(
      (b) => b.scene.blockIndex === effectivePreviewBlock.scene.blockIndex,
    );
    scenePreviewStore.setPreview({
      previewProject: activePlan.candidateProject,
      previewShotId: effectivePreviewBlock.scene.createdShotId,
      previewShotName: effectivePreviewBlock.scene.shotName,
      shotIndex: Math.max(0, shotIndex),
      shotCount: applicableBlocks.length,
      placeLayer: quick ? (layerId, x, y) => {
        if (submission.current || liveInputKey.current !== inputKey || !Number.isFinite(x) || !Number.isFinite(y)) return;
        const block = effectivePreviewBlock.scene;
        const cast = block.cast.find(item => item.layerId === layerId);
        const prop = block.props.find(item => item.layerId === layerId);
        if (!cast && !prop) return;
        setSceneOverrides(current => {
          const choice = current[block.blockIndex];
          return { ...current, [block.blockIndex]: {
            ...choice,
            ...(cast ? { castPositions: { ...choice?.castPositions, [cast.index]: { x, y } } }
              : { propPositions: { ...choice?.propPositions, [prop!.index]: { x, y } } }),
          } };
        });
      } : undefined,
    });
  }, [
    activePlan,
    applicableBlocks,
    effectivePreviewBlock,
    staleCheck.stale,
    quick, previewRequested, submitting, inputKey,
    workspaceSuspended,
  ]);

  // Always clear preview on unmount.
  useEffect(() => {
    return () => {
      scenePreviewStore.clear();
    };
  }, []);

  const handleCancel = (): void => {
    if (submission.current) return;
    if (quick && drafts.length && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    if (quick) changeDrafts([]);
    setConfirmDiscard(false);
    setPreviewRequested(false);
    scenePreviewStore.clear();
    onBack();
  };

  const finishQuickBatch = (blocks: readonly ScriptPerformanceBlockSummary[], createdIds?: readonly string[]) => {
    if (!quick) return;
    const confirmedIds = createdIds && new Set(createdIds);
    const generated = new Set(blocks.filter(row => row.scene.applicable &&
      (!confirmedIds || row.scene.createdShotId && confirmedIds.has(row.scene.createdShotId))).map(row => row.scene.blockIndex));
    changeDrafts(drafts.filter((_, index) => !generated.has(index + 1)), undefined, true);
    setPreviewRequested(false);
  };

  const handleConfirm = async (): Promise<void> => {
    const currentSnapshot = editorProjectStore.getSnapshot();
    if (!currentSnapshot || !activePlan) return;
    // The button is disabled in these states; the handler repeats the check so
    // a queued click or a programmatic invocation can never write while the
    // workspace is hidden, playback owns the canvas, or the plan is stale. The
    // visible suspend note / stale banner already owns the explanation.
    if (adaptationStale || activePlan.adaptationPreview?.unboundLinks.length || workspaceSuspended || staleCheck.stale || submission.current) return;
    if (genesis) {
      if (!pinnedEntry?.token || projectInstanceId === null || currentSnapshot.revision !== pinnedEntry.revision) return;
      const token = pinnedEntry.token;
      submission.current = token;
      setSubmitting(true);
      const currentSession = () => mounted.current && editorProjectStore.getProjectInstanceId() === projectInstanceId;
      const settled = (response: GenesisScriptCommitResponse) => {
        if (!currentSession() || submission.current !== token || (!response.ok && response.uncertain)) return;
        if (response.ok) finishQuickBatch(activePlan.blocks, response.createdShotIds);
        else setErrorMessage(response.message);
        submission.current = null;
        setSubmitting(false);
      };
      try {
        const response = await genesis.commit({
          projectRoot: currentSnapshot.projectRoot, project: currentSnapshot.project,
          baseRevision: currentSnapshot.revision, openInstanceId: projectInstanceId,
          token, allowPartialConfirm: true,
        }, `剧本布景生成（${activePlan.createdShotIds.length} 镜头）`, shotId => {
          if (!currentSession()) return false;
          scenePreviewStore.clear();
          shotStore.select(shotId);
          onBack();
          return true;
        }, settled);
        settled(response);
      } catch (error) {
        settled({ ok: false, message: error instanceof Error ? error.message : '无法生成作品。' });
      }
      return;
    }
    const result = applyScriptPerformancePlan(currentSnapshot.project, activePlan, {
      allowPartialConfirm: true,
    });
    if (!result.ok) {
      setErrorMessage(result.message);
      return;
    }
    scenePreviewStore.clear();
    // Capture the applied result, not the earlier preview: a re-plan can hand
    // back fresh dialogue/event IDs that the preview never saw.
    const isScriptMode = activePlan.parsed.hasDialogueOrPerformance;
    const label = isScriptMode
      ? `剧本表演生成（${result.createdShotIds.length} 镜头 / ${result.scheduledDialogueCount} 对白 / ${result.readyPerformanceCount} 动作）`
      : result.createdShotIds.length > 1
        ? `自动布景（${result.createdShotIds.length} 个镜头）`
        : `自动布景：${result.blocks.find((b) => b.scene.applicable)?.scene.shotName ?? '新镜头'}`;
    try {
      if (editorProjectStore.getProjectInstanceId() !== projectInstanceId || editorProjectStore.getSnapshot() !== currentSnapshot) {
        setErrorMessage('工程已变更，草稿已保留。');
        return;
      }
      editorProjectStore.editProject(() => result.project, label);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '生成失败，草稿已保留。');
      return;
    }
    dialoguePerformanceLinkStore.capture(
      result.project.id,
      result.performances,
      result.project,
    );
    shotStore.select(result.firstShotId);
    finishQuickBatch(result.blocks);
    onBack();
  };

  const appendSceneItem = (index: number, field: '出场' | '道具', name: string) => {
    const row = drafts[index - 1];
    const value = name.trim();
    if (!row || !value) return;
    const previous = row.text.match(new RegExp(`^\\s*${field}\\s*[:：]([^\\r\\n]*)`, 'mu'))?.[1]?.trim();
    const joined = previous && !/^(无|空|没有|none|empty|-)$/iu.test(previous) ? `${previous}、${value}` : value;
    changeDrafts(drafts.map(item => item.id === row.id ? { ...item, text: changeQuickSceneField(row.text, field, joined) } : item));
  };

  const appendQuickSection = (index: number, section: '对白' | '表演', text: string) => {
    const row = drafts[index - 1];
    if (!row) return;
    changeDrafts(drafts.map(item => item.id === row.id ? { ...item, text: `${item.text.trimEnd()}\n${section}：\n${text}` } : item));
  };

  const replaceQuickSectionLine = (blockIndex: number, section: '对白' | '表演', index: number, text: string) => {
    const row = drafts[blockIndex - 1];
    const local = row && parseScriptSceneInput(row.text).blocks[0]?.extraSections?.[section]?.[index];
    if (!row || !local) return;
    const lines = row.text.split('\n');
    const lineIndex = local.lineNumber - 1;
    const inline = lines[lineIndex]?.match(new RegExp(`^\\s*${section}\\s*[:：]\\s*`, 'u'))?.[0] ?? '';
    lines[lineIndex] = inline + text;
    changeDrafts(drafts.map(item => item.id === row.id ? { ...item, text: lines.join('\n') } : item));
  };

  const addTemplateDrafts = (template: ShotTemplate, baseName: string, count: number) => {
    if (workspaceSuspended || submission.current) return;
    const names = new Set([...project?.shots.map(shot => shot.name) ?? [], ...drafts.flatMap(row =>
      parseScriptSceneInput(row.text).blocks.map(block => block.shotName))].map(normalizeSceneResourceName));
    const appended: QuickSceneDraft[] = [];
    let charCount = rawInput.length;
    let nextSuffix = 2;
    let name = baseName;
    for (let index = 0; index < count; index++) {
      while (names.has(normalizeSceneResourceName(name))) name = `${baseName} ${nextSuffix++}`;
      names.add(normalizeSceneResourceName(name));
      const text = `镜头：${name}\n模板：${template.name}\n时长：${template.snapshot.durationMs}ms`;
      charCount += text.length + 5;
      if (genesis && charCount > 32_000) throw new Error('超出当前剧本文本容量，请分批添加镜头。');
      appended.push({ id: createQuickId(), text });
    }
    changeDrafts([...drafts, ...appended]);
    setSceneOverrides(current => ({ ...current, ...Object.fromEntries(appended.map((_, index) =>
      [drafts.length + index + 1, { templateId: template.id }])) }));
    setActiveDraftId(appended[0]?.id ?? null);
    setTemplateBrowse(false);
  };

  const templateOperation = (operation: () => void) => {
    if (workspaceSuspended || submission.current || editorProjectStore.getProjectInstanceId() !== projectInstanceId) {
      throw new Error('工程已切换或工作台已挂起。');
    }
    operation();
  };

  const previewTemplate = (shot: Shot) => {
    if (!project || workspaceSuspended || submission.current) return false;
    const candidate = { ...project, shots: [shot] };
    return genesis ? genesis.preview(candidate, shot.id) : scenePreviewStore.setPreview({
      previewProject: candidate, previewShotId: shot.id, previewShotName: shot.name, shotIndex: 0, shotCount: 1,
    });
  };

  const handleRefreshStale = (): void => {
    setPinnedEntry(null);
    setRefreshNonce((n) => n + 1);
    setErrorMessage('');
  };

  const hasPerformanceOverflow = Boolean(
    activePlan?.performances.some((p) => p.issueCode === 'OUT_OF_SHOT_BOUNDS'),
  );
  const parseIssues = activePlan?.parsed.sceneParseIssues ?? [];
  const canConfirm = Boolean(
    snapshot &&
      activePlan &&
      activePlan.applicableBlockCount > 0 &&
      !staleCheck.stale && !adaptationStale && !activePlan.adaptationPreview?.unboundLinks.length &&
      !workspaceSuspended && !submitting,
  );

  if (updateMode && snapshot && genesis) return <GenesisScriptUpdatePanel key={projectSessionKey} snapshot={snapshot}
    actions={genesis} initialScript={rawInput} disabled={workspaceSuspended}
    back={() => setUpdateMode(false)} done={() => { setUpdateMode(false); onBack(); }} />;

  return (
    <section
      aria-label={quick ? '快速创作' : '自动布景与剧本表演'}
      className="auto-scene-panel"
      data-testid="auto-scene-panel"
    >
      <fieldset className="auto-scene-draft-controls" disabled={submitting}>
      {quick && <div className="auto-scene-toolbar-actions" aria-label="创作方式">
        <button type="button" className="auto-scene-secondary-btn" aria-pressed={!textMode} onClick={() => setTextMode(false)}>可视化</button>
        <button type="button" className="auto-scene-secondary-btn" aria-pressed={textMode} onClick={() => setTextMode(true)}>剧本文本</button>
      </div>}
      {quick && !textMode && project && snapshot && <>
        <button className="auto-scene-secondary-btn" type="button" aria-expanded={templateBrowse} disabled={workspaceSuspended || submitting}
          onClick={() => {
            if (templateBrowse && !genesis) scenePreviewStore.clear();
            setTemplateBrowse(value => !value);
          }}>镜头模板</button>
        {templateBrowse && <QuickSceneTemplates project={project} projectRoot={snapshot.projectRoot}
          currentShot={project.shots.find(shot => shot.id === shotStore.getCurrentShotId())}
          disabled={workspaceSuspended || submitting} onPreview={previewTemplate} onAdd={addTemplateDrafts}
          onSave={(shotId, name, audio) => templateOperation(() => { shotStore.saveShotTemplate(shotId, name, audio); })}
          onRename={(templateId, name) => templateOperation(() => { shotStore.renameShotTemplate(templateId, name); })}
          onDelete={templateId => templateOperation(() => { shotStore.deleteShotTemplate(templateId); })} />}
      </>}
      {quick && !textMode && <QuickSceneDraftList rows={drafts} selectedId={selectedDraftId}
        disabled={!snapshot || submitting || workspaceSuspended} formalNames={project?.shots.map(shot => shot.name) ?? []}
        included={index => sceneOverrides[index]?.included !== false} createId={createQuickId}
        onInclude={(index, included) => updateBlockOverride(index, current => ({ ...current, included }))}
        onChange={changeDrafts} onSelect={setActiveDraftId} />}
      <div className="auto-scene-toolbar">
        <div className="auto-scene-toolbar-actions">
          {genesis && Boolean(project?.genesisScriptSources?.length) && <button className="auto-scene-secondary-btn" type="button"
            disabled={workspaceSuspended || submitting} onClick={() => { if (!submission.current) setUpdateMode(true); }}>更新已有剧本</button>}
          <button
            className="auto-scene-secondary-btn"
            data-testid="auto-scene-fill-example"
            disabled={!snapshot}
            onClick={() => { if (submission.current) return; setTextMode(true); if (quick) appendIncomingScript(buildExampleTemplate(project)); else handleInputChange(buildExampleTemplate(project)); }}
            type="button"
          >
            填入示例
          </button>
          <button
            className="auto-scene-secondary-btn"
            data-testid="auto-scene-fill-script-example"
            disabled={!snapshot}
            onClick={() => { if (submission.current) return; setTextMode(true); if (quick) appendIncomingScript(buildScriptPerformanceExample(project)); else handleInputChange(buildScriptPerformanceExample(project)); }}
            type="button"
          >
            剧本示例
          </button>
        </div>
        {activePlan && activePlan.applicableBlockCount > 0 ? (
          <span className="auto-scene-count" data-testid="auto-scene-summary">
            可生成 {activePlan.applicableBlockCount} / {activePlan.blocks.length}{' '}
            个镜头
            {activePlan.parsed.hasDialogueOrPerformance
              ? ` · ${activePlan.scheduledDialogueCount} 对白 · ${activePlan.readyPerformanceCount} 动作`
              : ''}
          </span>
        ) : null}
      </div>

      {genesis && !quick && project && <MuseAdaptationDraftControl key={projectSessionKey} project={project} script={rawInput}
        disabled={workspaceSuspended || submitting} current={currentSourceDraft?.adaptation} stale={adaptationStale}
        change={value => { if (!submission.current) { setPinnedEntry(null); setNeedCheck(undefined);
          setSourceDraft(value ? { script: rawInput, adaptation: value, sessionKey: projectSessionKey } : undefined); } }} />}
      {genesis && !quick && adaptation && !!activePlan?.adaptationPreview?.unboundLinks.length && <ul className="auto-scene-issues">
        {activePlan.adaptationPreview.unboundLinks.map(row => <li key={row.index}>第 {row.block} 镜{row.dialogueOrdinal ? ' / 台词 ' + row.dialogueOrdinal : ''}：{row.reasonUnbound}，请修改绑定或补齐缺件。</li>)}
      </ul>}
      {genesis && !quick && snapshot && !updateMode && <details><summary>{adaptation ? '查当前改编缺件' : '整集备料清单'}</summary>
        <label>开拍顺序（可选，镜头编号）<input aria-label="开拍顺序" value={needOrderText} placeholder="3,2,1"
          disabled={workspaceSuspended || submitting} onChange={event => { setNeedOrderText(event.currentTarget.value); setNeedOrderError(''); setNeedCheck(undefined); }} /></label>
        <fieldset disabled={workspaceSuspended || submitting}>
          <legend>显式补充选材需求（不自动绑定）</legend>
          <label>镜头编号<input aria-label="补充选材镜头" value={materialInput.blockIndex} onChange={event => setMaterialInput({ ...materialInput, blockIndex: event.currentTarget.value })} /></label>
          <label>类别<select aria-label="补充选材类别" value={materialInput.kind} onChange={event => setMaterialInput({ ...materialInput, kind: event.currentTarget.value as ProductionMaterialNeed['kind'] })}>
            <option value="effect">光效素材</option><option value="sfx">音效</option><option value="bgm">背景音乐</option><option value="action">演员动作</option>
          </select></label>
          {materialInput.kind === 'action' && <label>剧本演员槽位（从1起）<input aria-label="剧本演员槽位" value={materialInput.castSlot} onChange={event => setMaterialInput({ ...materialInput, castSlot: event.currentTarget.value })} /></label>}
          <label>名称<input aria-label="补充选材名称" value={materialInput.name} maxLength={160} onChange={event => setMaterialInput({ ...materialInput, name: event.currentTarget.value })} /></label>
          <Button variant="secondary" disabled={activeMaterialNeeds.length >= 64 || !activePlan} onClick={() => {
            const result = ProductionMaterialNeedSchema.safeParse({ blockIndex: Number(materialInput.blockIndex), kind: materialInput.kind, name: materialInput.name,
              ...(materialInput.kind === 'action' && { castIndex: Number(materialInput.castSlot) - 1 }) });
            if (!result.success) { setNeedOrderError('请填写合法镜头编号、名称与演员槽位。'); return; }
            setMaterialDraft({ key: materialKey, rows: [...activeMaterialNeeds, result.data] });
            setNeedCheck(undefined); setNeedOrderError(''); setMaterialInput(row => ({ ...row, name: '' }));
          }}>添加选材需求</Button>
          {activeMaterialNeeds.map((row, index) => <div key={index}>镜头 {row.blockIndex} · {row.kind} · {row.name}{row.kind === 'action' && ` · 演员槽位 ${row.castIndex + 1}`}
            <Button variant="secondary" aria-label={`移除补充选材 ${index + 1}`} onClick={() => { setMaterialDraft({ key: materialKey, rows: activeMaterialNeeds.filter((_, i) => i !== index) }); setNeedCheck(undefined); setNeedOrderError(''); }}>移除</Button></div>)}
        </fieldset>
        <Button variant="secondary" disabled={workspaceSuspended || submitting || !activePlan} onClick={() => {
          setNeedCheck(undefined);
          setNeedOrderError('');
          try {
            const text = needOrderText.trim();
            const tokens = text ? text.split(/[,，]/u).map(token => token.trim()) : undefined;
            if (tokens?.some(token => !/^\d+$/u.test(token))) throw Error('请填写以逗号分隔的镜头编号。');
            const byOrdinal = Object.fromEntries(activePlan?.dialogues.flatMap(row => audioOverrides[row.draftRowId] ?
              [[String(row.ordinal), audioOverrides[row.draftRowId]!]] : []) ?? []);
            setNeedCheck({ key: inputKey, snapshot, result: inspectProductionSceneNeeds(snapshot.project, rawInput, sceneOverrides, byOrdinal, tokens?.map(Number), activeMaterialNeeds) });
          } catch (error) { setNeedOrderError(error instanceof Error ? error.message : '无法检查备料清单。'); }
        }}>检查背景、演员、道具和录音</Button>
        {needOrderError && <p role="alert">{needOrderError}</p>}
        {needCheck?.key === inputKey && needCheck.snapshot === snapshot && <ul className="auto-scene-issues">
          {needCheck.result.shootOrder && <li>按开拍顺序 {needCheck.result.shootOrder.join(' → ')} 查看工程匹配与缺口；不自动导入。</li>}
          {needCheck.result.unresolvedTemplates.map(row => <li key={row.blockIndex}>镜头 {row.blockIndex} 模板待选择</li>)}
          {needCheck.result.parseIssues.map((row, i) => <li key={i}>{row.message}</li>)}
          {needCheck.result.needs.filter(row => 'mediaFilesChecked' in row || needCheck.result.shootOrder || ['missing', 'unusable', 'ambiguous', 'placeholder', 'unverified'].includes(row.status)).map(row =>
            <li key={row.id}>{row.kind} · {row.name ?? '无名'} · {row.status}{'mediaFilesChecked' in row && <>
              {' · 仅检查工程登记，媒体文件及演出未核对'}
              {row.selectedName && row.selectedName !== row.name && ` · 已登记名称 ${row.selectedName}`}
              {row.issueCode === 'TARGET_CAST_UNRESOLVED' && ' · 剧本演员槽位尚未唯一匹配'}
              {row.status !== 'matched' && row.candidates.map(candidate => <span key={'assetId' in candidate.ref ? candidate.ref.assetId : candidate.ref.actionId}>
                {' · 候选 ' + candidate.name + '（' + ('assetId' in candidate.ref ? candidate.ref.assetId : candidate.ref.actionId) + '）'}
                {candidate.reason && ' ' + candidate.reason}</span>)}
              {row.candidateCount > row.candidates.length && ` · 另有 ${row.candidateCount - row.candidates.length} 项候选未列出`}
            </>}{(needCheck.result.shootOrder || 'mediaFilesChecked' in row) && ` · 镜头 ${row.occurrences.map(item => item.blockIndex).join('、')}`}</li>)}
          {!needCheck.result.unresolvedTemplates.length && !needCheck.result.parseIssues.length &&
            needCheck.result.needs.every(row => !['missing', 'unusable', 'ambiguous', 'placeholder', 'unverified'].includes(row.status)) && <li>未发现待选择素材。</li>}
        </ul>}
      </details>}
      {genesis?.compare && snapshot && projectInstanceId !== null && (!quick || rawInput.trim()) && !updateMode &&
        <GenesisPlanCompareControl snapshot={snapshot} instanceId={projectInstanceId} scope={materialKey}
          token={activePlan && pinnedEntry?.key === inputKey && pinnedEntry.revision === snapshot.revision ? pinnedEntry.token : undefined}
          blocks={activePlan?.blocks.map(row => row.scene.blockIndex) ?? []} plan={activePlan} compare={genesis.compare}
          disabled={workspaceSuspended || submitting} />}
      {project && !updateMode && <DirectorStyleControls project={project} direction={directorDirection} raw={rawDirector}
        change={(direction, rawScript) => { setDirectorDirection(direction); setRawDirector(rawScript === true); }} plan={activePlan} disabled={workspaceSuspended || submitting} />}
      <textarea
        aria-label="布景或剧本结构化文本"
        className="auto-scene-input"
        hidden={quick && !textMode}
        data-testid="auto-scene-input"
        disabled={!snapshot}
        onChange={event => handleInputChange(event.currentTarget.value, false, event.currentTarget)}
        onPaste={event => {
          if (submission.current) { event.preventDefault(); return; }
          if (!quick) return;
          const pasted = event.clipboardData.getData('text/plain');
          if (!/^\s*镜头\s*[:：]/mu.test(pasted)) return;
          event.preventDefault();
          const field = event.currentTarget;
          const replace = field.selectionStart === 0 && field.selectionEnd === rawInput.length;
          if (replace && rawInput.trim()) {
            const target = {
              projectRoot: snapshot?.projectRoot,
              projectId: project?.id,
              rawInput,
              drafts,
              openInstanceId: editorProjectStore.getProjectInstanceId(),
              field,
            };
            void requestConfirmResult({
              title: '粘贴剧本',
              description: '以粘贴的剧本替换所有草稿？取消则追加。',
              confirmLabel: '替换草稿',
              cancelLabel: '追加',
              danger: true,
            }).then((result) => {
              if (!mounted.current) return;
              if (result.reason !== 'confirm' && result.reason !== 'cancel') return;
              const live = latestPasteContextRef.current;
              if (
                submission.current ||
                live.workspaceSuspended ||
                !live.quick ||
                !live.textMode ||
                target.openInstanceId === null ||
                editorProjectStore.getProjectInstanceId() !== target.openInstanceId ||
                live.snapshot?.projectRoot !== target.projectRoot ||
                live.snapshot?.project?.id !== target.projectId ||
                live.rawInput !== target.rawInput ||
                live.drafts !== target.drafts ||
                !target.field.isConnected
              ) {
                setErrorMessage('工程会话或草稿内容已变化，未应用粘贴内容，请重新粘贴。');
                return;
              }
              if (result.reason === 'confirm') live.handleInputChange(pasted, true, target.field);
              else live.appendIncomingScript(pasted);
            });
            return;
          }
          if (replace) handleInputChange(pasted, true); else appendIncomingScript(pasted);
        }}
        placeholder={
          '镜头：排练室开场\n背景：排练室\n道具：圆凳\n出场：小明、小红[整图]\n站位：双人对话\n对白：\n小明：你好。\n表演：\n1｜抖动\n---\n镜头：第二镜头\n...'
        }
        rows={8}
        value={rawInput}
      />

      {parseIssues.length > 0 ? (
        <ul className="auto-scene-issues" data-testid="auto-scene-parse-issues">
          {parseIssues.map((issue, idx) => (
            <li key={`${issue.code}-${idx}`}>{issue.lineNumber ? `第 ${issue.lineNumber} 行：` : ''}{issue.message}</li>
          ))}
        </ul>
      ) : null}

      {staleCheck.stale ? (
        <div className="auto-scene-stale" data-testid="auto-scene-stale-banner">
          <span>{staleCheck.reason ?? '工程内容已变更，请重新解析。'}</span>
          <button
            className="auto-scene-secondary-btn"
            onClick={handleRefreshStale}
            type="button"
          >
            重新解析
          </button>
        </div>
      ) : null}

      {hasPerformanceOverflow || extendShotForPerformance ? (
        <label className="auto-scene-option-row">
          <input
            checked={extendShotForPerformance}
            data-testid="auto-scene-extend-for-perf"
            onChange={event => { if (!submission.current) setExtendShotForPerformance(event.target.checked); }}
            type="checkbox"
          />
          <span>表演超出镜头时长时自动延长镜头</span>
        </label>
      ) : null}

      {activePlan?.dialogues.some((line) => line.status === 'scheduled' && !line.audioClipId) && (
        <label className="auto-scene-option-row">对白估时语速
          <select value={activeSpeechOptions?.pace ?? 1}
            onChange={({ currentTarget }) => {
              if (!submission.current) setSpeechOptions({
                sessionKey: projectSessionKey, pace: Number(currentTarget.value),
                durations: activeSpeechOptions?.durations ?? {},
              });
            }}>
            <option value={0.75}>慢</option><option value={1}>正常</option><option value={1.25}>快</option>
          </select>
        </label>
      )}
      {activePlan && activePlan.blocks.length > 0 ? (
        <div className="auto-scene-blocks" data-testid="auto-scene-blocks">
          {activePlan.blocks.filter(entry => !quick || textMode || drafts[entry.scene.blockIndex - 1]?.id === selectedDraftId).map((blockSummary) => {
            const block = blockSummary.scene;
            const isPreviewing =
              effectivePreviewBlock?.scene.blockIndex === block.blockIndex;
            const bgNeedsPick = Boolean(genesis) ||
              block.background.status === 'ambiguous' ||
              block.background.status === 'missing' ||
              block.background.status === 'unusable';

            const selectedShot = activePlan.candidateProject?.shots.find(shot => shot.id === block.createdShotId);
            const thumbId = (kind: string, id: string) => kind === 'image' ? id : project?.animations.find(animation => animation.id === id)?.frames[0]?.assetId ?? undefined;
            const bind = (slot: 'background' | 'cast' | 'props', index = 0) => {
              if (submission.current) return;
              setSceneOverrides(current => applyQuickSceneBatch(drafts, current, block.blockIndex, slot, index, activePlan.blocks.map(entry => entry.scene.draft)));
            };
            const placement = (slot: 'castPositions' | 'propPositions', index: number, layerId: string | null) => {
              const layer = selectedShot?.layers.find(item => item.id === layerId);
              if (!quick || !layer) return null;
              const point = sceneOverrides[block.blockIndex]?.[slot]?.[index] ?? { x: layer.x, y: layer.y };
              return <div className="quick-scene-fields">
                {(['x', 'y'] as const).map(axis => <label key={axis}>{axis.toUpperCase()}
                  <input aria-label={`${layer.name} ${axis.toUpperCase()}`} type="number" step="any" disabled={workspaceSuspended || submitting}
                    key={point[axis]} defaultValue={point[axis]} onBlur={event => {
                      const value = event.currentTarget.valueAsNumber;
                      if (!Number.isFinite(value)) { event.currentTarget.value = String(point[axis]); return; }
                      if (value !== point[axis]) updateBlockOverride(block.blockIndex, current => ({
                        ...current, [slot]: { ...current?.[slot], [index]: { ...point, [axis]: value } },
                      }));
                    }} /></label>)}
              </div>;
            };
            const resourceProps = project && snapshot ? { project, projectRoot: snapshot.projectRoot, disabled: workspaceSuspended || submitting } : null;
            return (
              <div
                className={`auto-scene-block${isPreviewing ? ' is-previewing' : ''}${block.applicable ? '' : ' is-unavailable'}`}
                data-block-index={block.blockIndex}
                data-testid={`auto-scene-block-${block.blockIndex}`}
                key={block.blockIndex}
              >
                <div className="auto-scene-block-header">
                  {activePlan.blocks.length > 1 ? (
                    <input
                      aria-label={`包含镜头 ${block.shotName}`}
                      checked={block.included}
                      onChange={(event) =>
                        updateBlockOverride(block.blockIndex, (cur) => ({
                          ...cur,
                          included: event.target.checked,
                        }))
                      }
                      type="checkbox"
                    />
                  ) : null}
                  <button
                    className="auto-scene-preview-trigger"
                    data-testid={`auto-scene-preview-${block.blockIndex}`}
                    disabled={!block.applicable}
                    onClick={() => {
                      setSelectedPreviewIndex(block.blockIndex);
                      if (quick) {
                        setActiveDraftId(drafts[block.blockIndex - 1]?.id ?? null);
                        setPreviewRequested(true);
                      }
                    }}
                    type="button"
                  >
                    <strong>{block.shotName || `镜头 ${block.blockIndex}`}</strong>
                    <span>
                      {(blockSummary.finalDurationMs / 1000).toFixed(1)}s
                      {blockSummary.extendedForAudio ? ' · 对白排轴延长' : ''}
                      {blockSummary.extendedForPerformance ? ' · 动作延长' : ''}
                    </span>
                  </button>
                </div>

                <div className="auto-scene-row">
                  <span className="auto-scene-row-label">背景</span>
                  {quick && resourceProps ? <QuickSceneResourcePicker {...resourceProps} label="背景"
                    selected={sceneOverrides[block.blockIndex]?.background === undefined ? 'auto' : encodeBackgroundRef(block.background.selectedRef)}
                    options={[{ value: 'auto', label: `自动（${block.background.selectedName ?? '空背景'}）` },
                      { value: 'empty', label: '空背景' }, ...usableBackgrounds.map(item => ({
                        value: encodeBackgroundRef(item.ref), label: item.name, assetId: thumbId(item.kind, item.id),
                      }))]}
                    onChoose={value => updateBlockOverride(block.blockIndex, current => ({
                      ...current, background: value === 'auto' ? undefined : decodeBackgroundRef(value),
                    }))}
                    onBatch={block.draft.backgroundName ? () => bind('background') : undefined} />
                  : bgNeedsPick ? (
                    <select
                      aria-label={`镜头 ${block.blockIndex} 背景选择`}
                      data-testid={`auto-scene-bg-select-${block.blockIndex}`}
                      onChange={(event) =>
                        updateBlockOverride(block.blockIndex, (cur) => ({
                          ...cur,
                          background: event.target.value === 'auto' ? undefined : decodeBackgroundRef(event.target.value),
                        }))
                      }
                      value={genesis && sceneOverrides[block.blockIndex]?.background === undefined
                        ? 'auto' : encodeBackgroundRef(block.background.selectedRef)}
                    >
                      {genesis && <option value="auto">自动（{block.background.selectedName ?? '空背景'}）</option>}
                      <option value="empty">空背景</option>
                      {(block.background.status === 'ambiguous'
                        ? block.background.candidates
                        : usableBackgrounds
                      ).map((candidate) => (
                        <option
                          key={candidate.id}
                          value={encodeBackgroundRef(candidate.ref)}
                        >
                          {candidate.name}
                          {candidate.kind === 'graphic' ? '（元件）' : ''}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="auto-scene-row-value">
                      {block.background.selectedName ?? '空背景'}
                    </span>
                  )}
                  {!quick && block.draft.backgroundName && sceneOverrides[block.blockIndex]?.background !== undefined && activePlan.blocks.length > 1 ? (
                    <Button type="button" variant="secondary" onClick={() => bind('background')} disabled={workspaceSuspended || submitting}>
                      填入同名待匹配背景
                    </Button>
                  ) : null}
                </div>

                {quick && <div className="quick-scene-fields">
                  <label>站位 <select value={sceneOverrides[block.blockIndex]?.stance ?? ''} disabled={workspaceSuspended || submitting}
                    onChange={event => {
                      const stance = event.currentTarget.value || undefined;
                      updateBlockOverride(block.blockIndex, current => ({ ...current, stance, castPositions: undefined, propPositions: undefined }));
                    }}>
                    <option value="">保留草稿站位</option>
                    {['双人对话', '居中', '左', '右', '均分'].map(stance => <option key={stance}>{stance}</option>)}
                  </select></label>
                  {(['出场', '道具'] as const).map(field => <form key={field} onSubmit={event => {
                    event.preventDefault();
                    const data = new FormData(event.currentTarget);
                    appendSceneItem(block.blockIndex, field, String(data.get('name') ?? ''));
                    event.currentTarget.reset();
                  }}><input required name="name" disabled={workspaceSuspended || submitting} aria-label={`添加${field}名称`} />
                    <button type="submit" className="auto-scene-secondary-btn" disabled={workspaceSuspended || submitting}>添加{field}</button>
                  </form>)}
                </div>}
                {block.cast.length > 0 ? (
                  <div className="auto-scene-row-group">
                    <span className="auto-scene-row-label">出场</span>
                    <div className="auto-scene-item-list">
                      {block.cast.map((castItem) => {
                        const needsPick = Boolean(genesis) ||
                          castItem.match.status === 'ambiguous' ||
                          castItem.match.status === 'missing' ||
                          castItem.match.status === 'unusable';
                        return (
                          <div className="auto-scene-item" key={castItem.index}>
                            <span>{castItem.match.queryName}</span>
                            {quick && resourceProps ? <QuickSceneResourcePicker {...resourceProps} label={`角色 ${castItem.match.queryName}`}
                              selected={(() => {
                                const choice = sceneOverrides[block.blockIndex]?.cast?.[castItem.index];
                                return choice === undefined || choice === 'skip' ? choice ?? 'auto' : JSON.stringify([choice.characterId, choice.expressionId ?? null]);
                              })()}
                              options={[{ value: 'auto', label: `自动（${castItem.match.selectedName ?? '待匹配'}）` }, { value: 'skip', label: '跳过角色' },
                                ...usableCharacters.flatMap(candidate => {
                                  const character = project?.characters.find(item => item.id === candidate.characterId);
                                  return [{ value: JSON.stringify([candidate.characterId, null]), label: candidate.name,
                                    assetId: character?.expressions?.[0]?.assetId ?? undefined },
                                    ...(character?.expressions ?? []).map(expression => ({
                                      value: JSON.stringify([candidate.characterId, expression.id]), label: `${candidate.name} · ${expression.name}`,
                                      assetId: expression.assetId ?? undefined,
                                    }))];
                                })]}
                              onChoose={value => {
                                const selection: [string, string | null] | null = value === 'auto' || value === 'skip' ? null : JSON.parse(value);
                                updateBlockOverride(block.blockIndex, current => ({
                                  ...current, cast: withChoice(current?.cast, castItem.index,
                                    selection ? { characterId: selection[0], ...(selection[1] ? { expressionId: selection[1] } : {}) } : value === 'auto' ? undefined : 'skip'),
                                }));
                              }} onBatch={() => bind('cast', castItem.index)} />
                            : needsPick ? (
                              <select
                                aria-label={`镜头 ${block.blockIndex} 角色 ${castItem.match.queryName} 选择`}
                                data-testid={`auto-scene-cast-select-${block.blockIndex}-${castItem.index}`}
                                onChange={(event) => {
                                  const val = event.target.value;
                                  updateBlockOverride(block.blockIndex, (cur) => ({
                                    ...cur,
                                    cast: withChoice(cur?.cast, castItem.index, val === 'auto' ? undefined :
                                      val === 'skip' ? 'skip' : { characterId: val }),
                                  }));
                                }}
                                value={
                                  genesis && sceneOverrides[block.blockIndex]?.cast?.[castItem.index] === undefined
                                    ? 'auto' : castItem.match.selectedRef?.characterId ?? 'skip'
                                }
                              >
                                {genesis && <option value="auto">自动（{
                                  castItem.match.selectedRef?.characterId &&
                                  !project?.characters.some(actor => actor.id === castItem.match.selectedRef?.characterId)
                                    ? '内置替身' : castItem.match.selectedName ?? '待选择'
                                }）</option>}
                                <option value="skip">跳过此角色</option>
                                {(castItem.match.status === 'ambiguous'
                                  ? castItem.match.candidates
                                  : usableCharacters
                                ).map((candidate, index, options) => (
                                  <option
                                    key={candidate.characterId}
                                    value={candidate.characterId}
                                  >
                                    {candidate.name}
                                    {candidate.mode === 'adaptive-parts' ? '（分件）' : ''}
                                    {options.filter(item => item.name === candidate.name).length > 1 ? ` · 选项 ${index + 1}` : ''}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span className="auto-scene-item-status">
                                {castItem.match.status === 'skipped'
                                  ? '已跳过'
                                  : castItem.match.selectedName}
                              </span>
                            )}
                            {!quick && sceneOverrides[block.blockIndex]?.cast?.[castItem.index] !== undefined && activePlan.blocks.length > 1 ? (
                              <Button type="button" variant="secondary" onClick={() => bind('cast', castItem.index)} disabled={workspaceSuspended || submitting}>
                                填入同名待匹配角色
                              </Button>
                            ) : null}
                            {placement('castPositions', castItem.index, castItem.layerId)}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {block.props.length > 0 ? (
                  <div className="auto-scene-row-group">
                    <span className="auto-scene-row-label">道具</span>
                    <div className="auto-scene-item-list">
                      {block.props.map((propItem) => {
                        const needsPick = Boolean(genesis) ||
                          propItem.match.status === 'ambiguous' ||
                          propItem.match.status === 'missing' ||
                          propItem.match.status === 'unusable';
                        return (
                          <div className="auto-scene-item" key={propItem.index}>
                            <span>{propItem.match.queryName}</span>
                            {quick && resourceProps ? <QuickSceneResourcePicker {...resourceProps} label={`道具 ${propItem.match.queryName}`}
                              selected={sceneOverrides[block.blockIndex]?.props?.[propItem.index] === undefined ? 'auto' : encodePropRef(propItem.match.selectedRef)}
                              options={[{ value: 'auto', label: `自动（${propItem.match.selectedName ?? '待匹配'}）` }, { value: 'skip', label: '跳过道具' },
                                ...usableProps.map(item => ({ value: encodePropRef(item.ref), label: item.name, assetId: thumbId(item.kind, item.id) }))]}
                              onChoose={value => updateBlockOverride(block.blockIndex, current => ({
                                ...current, props: withChoice(current?.props, propItem.index, value === 'auto' ? undefined : decodePropRef(value)),
                              }))} onBatch={() => bind('props', propItem.index)} />
                            : needsPick ? (
                              <select
                                aria-label={`镜头 ${block.blockIndex} 道具 ${propItem.match.queryName} 选择`}
                                data-testid={`auto-scene-prop-select-${block.blockIndex}-${propItem.index}`}
                                onChange={(event) =>
                                  updateBlockOverride(block.blockIndex, (cur) => ({
                                    ...cur,
                                    props: withChoice(cur?.props, propItem.index, event.target.value === 'auto'
                                      ? undefined : decodePropRef(event.target.value)),
                                  }))
                                }
                                value={genesis && sceneOverrides[block.blockIndex]?.props?.[propItem.index] === undefined
                                  ? 'auto' : encodePropRef(propItem.match.selectedRef)}
                              >
                                {genesis && <option value="auto">自动（{propItem.match.selectedName ?? '未匹配'}）</option>}
                                <option value="skip">跳过此道具</option>
                                {(propItem.match.status === 'ambiguous'
                                  ? propItem.match.candidates
                                  : usableProps
                                ).map((candidate) => (
                                  <option
                                    key={candidate.id}
                                    value={encodePropRef(candidate.ref)}
                                  >
                                    {candidate.name}
                                    {candidate.kind === 'animation'
                                      ? '（元件）'
                                      : ''}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span className="auto-scene-item-status">
                                {propItem.match.status === 'skipped'
                                  ? '已跳过'
                                  : propItem.match.selectedName}
                              </span>
                            )}
                            {!quick && sceneOverrides[block.blockIndex]?.props?.[propItem.index] !== undefined && activePlan.blocks.length > 1 ? (
                              <Button type="button" variant="secondary" onClick={() => bind('props', propItem.index)} disabled={workspaceSuspended || submitting}>
                                填入同名待匹配道具
                              </Button>
                            ) : null}
                            {placement('propPositions', propItem.index, propItem.layerId)}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {quick && !textMode && project && <QuickScenePerformance
                  key={JSON.stringify([drafts[block.blockIndex - 1]?.id, block.templateId, block.draft.cast.map(row => row.name), block.draft.props.map(row => row.name)])} block={blockSummary} project={activePlan.candidateProject ?? project}
                  disabled={workspaceSuspended || submitting || !block.applicable}
                  onAppend={(section, text) => appendQuickSection(block.blockIndex, section, text)} />}
                {blockSummary.dialogues.length > 0 ? (
                  <div className="auto-scene-row-group">
                    <span className="auto-scene-row-label">对白与配音</span>
                    <div className="auto-scene-item-list">
                      {blockSummary.dialogues.map(
                        (dialogueRow: PlannedScriptDialogueRow) => {
                          const canPickAudio =
                            (dialogueRow.status === 'draft-unready' ||
                              dialogueRow.status === 'scheduled') &&
                            readyAudioAssets.length > 0;
                          const rowSpeakerKey = dialogueDraftSpeakerKey({
                            speakerType: dialogueRow.speakerType,
                            ...(dialogueRow.characterId
                              ? { characterId: dialogueRow.characterId }
                              : {}),
                          });
                          const audio = readyAudioAssets.find(asset => asset.id === dialogueRow.audioMatch?.audioAssetId);
                          const audioDuration = audio?.durationMs ?? 0;
                          const audioHash = audio?.sha256;
                          const rangeStart = dialogueRow.audioMatch?.sourceStartMs ?? 0;
                          const rangeEnd = dialogueRow.audioMatch?.sourceEndMs ?? audio?.durationMs ?? 0;
                          return (
                            <div
                              className={`auto-scene-script-row${dialogueRow.status !== 'scheduled' ? ' is-warning' : ''}`}
                              data-testid={`auto-scene-dialogue-${dialogueRow.ordinal}`}
                              key={dialogueRow.draftRowId}
                            >
                              <div className="auto-scene-item">
                                <span>
                                  {dialogueRow.ordinal}. {dialogueRow.speakerName}
                                  ：{dialogueRow.text}
                                </span>
                                {canPickAudio ? (
                                  <select
                                    aria-label={`第 ${dialogueRow.ordinal} 句配音选择`}
                                    data-testid={`auto-scene-audio-select-${dialogueRow.ordinal}`}
                                    onChange={(event) =>
                                      updateAudioOverride(
                                        dialogueRow.draftRowId,
                                        ['none', 'silent'].includes(event.target.value)
                                          ? null
                                          : event.target.value,
                                        rowSpeakerKey,
                                      )
                                    }
                                    value={
                                      dialogueRow.audioMatch?.audioAssetId ?? 'none'
                                    }
                                  >
                                    <option value="none">暂不配音</option>
                                    {dialogueRow.issueMessage && dialogueRow.audioMatch?.audioAssetId == null && (
                                      <option value="silent">忽略匹配，暂不配音</option>
                                    )}
                                    {readyAudioAssets.map((asset) => (
                                      <option key={asset.id} value={asset.id}>
                                        {asset.name}
                                      </option>
                                    ))}
                                  </select>
                                ) : null}
                                <span className="auto-scene-item-status">
                                  {dialogueRow.status === 'scheduled' &&
                                  dialogueRow.startMs !== null &&
                                  dialogueRow.endMs !== null
                                    ? `${(dialogueRow.startMs / 1000).toFixed(2)}–${(dialogueRow.endMs / 1000).toFixed(2)}s${dialogueRow.audioClipId ? '' : ' · 待配音'}`
                                    : dialogueRow.dialogueId ? '待安排' : '未就绪'}
                                </span>
                              </div>
                              {quick && <details>
                                <summary>编辑台词</summary>
                                <form className="quick-scene-fields" onSubmit={event => {
                                  event.preventDefault();
                                  const data = new FormData(event.currentTarget);
                                  const text = String(data.get('text') ?? '').replace(/[\r\n]+/gu, ' ').trim();
                                  const speaker = String(data.get('speaker') ?? '');
                                  if (!text || !speaker) return;
                                  replaceQuickSectionLine(block.blockIndex, '对白',
                                    blockSummary.dialogues.findIndex(row => row.draftRowId === dialogueRow.draftRowId), `${speaker}：${text}`);
                                }}>
                                  <label>说话人 <select name="speaker" disabled={workspaceSuspended || submitting} defaultValue={dialogueRow.speakerName}>
                                    {[...new Set(['旁白', dialogueRow.speakerName, ...block.cast.filter(item => item.layerId).map(item => item.match.queryName)])].map(name =>
                                      <option key={name}>{name}</option>)}
                                  </select></label>
                                  <input name="text" aria-label="台词内容" defaultValue={dialogueRow.text} required disabled={workspaceSuspended || submitting} />
                                  <button type="submit" className="auto-scene-secondary-btn" disabled={workspaceSuspended || submitting}>更新台词</button>
                                </form>
                              </details>}
                              {quick && audio && snapshot && <details>
                                <summary>配音范围与试听</summary>
                                <div className="quick-scene-fields">
                                  {(['sourceStartMs', 'sourceEndMs'] as const).map(field => <label key={field}>
                                    {field === 'sourceStartMs' ? '起点（ms）' : '终点（ms）'}
                                    <input type="number" min={0} max={audio.durationMs} step={1}
                                      disabled={workspaceSuspended || submitting} key={field === 'sourceStartMs' ? rangeStart : rangeEnd}
                                      defaultValue={field === 'sourceStartMs' ? rangeStart : rangeEnd}
                                      onBlur={event => {
                                        const value = event.currentTarget.valueAsNumber;
                                        const start = field === 'sourceStartMs' ? value : rangeStart;
                                        const end = field === 'sourceEndMs' ? value : rangeEnd;
                                        if (!Number.isSafeInteger(value) || start < 0 || end <= start || end > audioDuration) {
                                          event.currentTarget.value = String(field === 'sourceStartMs' ? rangeStart : rangeEnd);
                                          return;
                                        }
                                        if (start === rangeStart && end === rangeEnd) return;
                                        closeAudition();
                                        updateAudioOverride(dialogueRow.draftRowId, audio.id, rowSpeakerKey, { sourceStartMs: start, sourceEndMs: end });
                                      }} />
                                  </label>)}
                                  <button type="button" className="auto-scene-secondary-btn" disabled={workspaceSuspended || submitting}
                                    onClick={() => setAuditionRow(dialogueRow.draftRowId)}>试听该段</button>
                                </div>
                                {!workspaceSuspended && auditionRow === dialogueRow.draftRowId && audioHash &&
                                  <AssetAudioPreview key={`${audio.id}:${rangeStart}:${rangeEnd}`}
                                    projectRoot={snapshot.projectRoot} assetId={audio.id} name={audio.name} sha256={audioHash}
                                    startMs={rangeStart} endMs={rangeEnd} onClose={closeAudition} />}
                              </details>}
                              {!dialogueRow.audioClipId && (dialogueRow.status === 'scheduled' || (quick && dialogueRow.dialogueId)) && (
                                  <label className="auto-scene-option-row">对白时长（ms）
                                    <input type="number" min={1} step={1}
                                      aria-label={`第 ${dialogueRow.ordinal} 句对白时长（毫秒）`}
                                      placeholder={dialogueRow.startMs !== null && dialogueRow.endMs !== null ? String(dialogueRow.endMs - dialogueRow.startMs) : '留空则待安排'}
                                      value={activeSpeechOptions?.durations[dialogueRow.draftRowId] ?? ''}
                                      onChange={({ currentTarget }) => {
                                        if (submission.current) return;
                                        const durations = { ...activeSpeechOptions?.durations };
                                        const value = currentTarget.valueAsNumber;
                                        if (Number.isSafeInteger(value) && value > 0) durations[dialogueRow.draftRowId] = value;
                                        else delete durations[dialogueRow.draftRowId];
                                        setSpeechOptions({ sessionKey: projectSessionKey,
                                          pace: activeSpeechOptions?.pace ?? 1, durations });
                                      }} />
                                  </label>
                              )}
                              {dialogueRow.issueMessage ? (
                                <span className="auto-scene-row-issue">
                                  {dialogueRow.issueMessage}
                                </span>
                              ) : null}
                            </div>
                          );
                        },
                      )}
                    </div>
                  </div>
                ) : null}

                {blockSummary.performances.length > 0 ? (
                  <div className="auto-scene-row-group">
                    <span className="auto-scene-row-label">表演动作</span>
                    <div className="auto-scene-item-list">
                      {blockSummary.performances.map((perfRow) => {
                        const isExcluded = excludedDirectiveIds.includes(perfRow.directiveId);
                        const removedCue = /^已移除对白 \d+/u.test(perfRow.raw);
                        const overlaps = perfRow.issueCode === 'PROPERTY_CONFLICT'
                          ? blockSummary.performances.filter(other => other.status === 'ready' && other.property === perfRow.property &&
                            other.layerId === perfRow.layerId && other.startMs !== null && other.endMs !== null &&
                            perfRow.startMs !== null && perfRow.endMs !== null &&
                            other.startMs < perfRow.endMs && perfRow.startMs < other.endMs)
                          : [];
                        return (
                          <div
                            className={`auto-scene-script-row${perfRow.status === 'issue' ? ' is-warning' : ''}`}
                            data-perf-status={perfRow.status}
                            data-testid={`auto-scene-perf-${perfRow.directiveId}`}
                            key={perfRow.directiveId}
                          >
                            <div className="auto-scene-item">
                              <label className="auto-scene-perf-toggle">
                                <input
                                  aria-label={`包含表演 ${perfRow.raw}`}
                                  checked={!isExcluded}
                                  data-testid={`auto-scene-perf-toggle-${perfRow.directiveId}`}
                                  onChange={() =>
                                    toggleDirectiveExcluded(perfRow.directiveId)
                                  }
                                  type="checkbox"
                                />
                                <span>
                                  {removedCue ? '对白已移除' : perfRow.dialogueOrdinal === null ? '镜头时间' : `#${perfRow.dialogueOrdinal}`} ·{' '}
                                  {perfRow.actionLabel || perfRow.raw}
                                </span>
                              </label>
                              <span className="auto-scene-item-status">
                                {perfRow.status === 'ready' &&
                                perfRow.startMs !== null &&
                                perfRow.endMs !== null
                                  ? `${(perfRow.startMs / 1000).toFixed(2)}–${(perfRow.endMs / 1000).toFixed(2)}s`
                                  : perfRow.status === 'skipped'
                                    ? '已跳过'
                                    : '需处理'}
                              </span>
                            </div>
                            {perfRow.anchorCoverage && perfRow.anchorCoverage.linked < perfRow.anchorCoverage.total ? (
                              <span className="auto-scene-row-issue">
                                已生成，随对白移动 {perfRow.anchorCoverage.linked}/{perfRow.anchorCoverage.total} 项；
                                {perfRow.anchorCoverage.total - perfRow.anchorCoverage.linked === perfRow.anchorCoverage.protectedBase
                                  ? '基础关键帧保留原位。' : '基础帧或与已有关键帧共用的位置保留原位。'}
                              </span>
                            ) : null}
                            {quick && (perfRow.issueCode === 'DIALOGUE_UNRESOLVED' || removedCue) && <details>
                              <summary>改用镜头时间</summary>
                              <form className="quick-scene-fields" onSubmit={event => {
                                event.preventDefault();
                                const data = new FormData(event.currentTarget);
                                const time = Number(data.get('time'));
                                const slot = String(data.get('target') ?? '');
                                const parts = perfRow.raw.replace(/｜/gu, '|').split('|');
                                if (!Number.isSafeInteger(time) || time < 0) return;
                                const rest = parts.slice(1).filter(value => !/^\s*(锚点|偏移|anchor|offset|目标)\s*=/iu.test(value));
                                replaceQuickSectionLine(block.blockIndex, '表演', blockSummary.performances.findIndex(row => row.directiveId === perfRow.directiveId),
                                  [`镜头时间=${time}ms`, ...rest, ...(slot ? [`目标=${slot}`] : [])].join('｜'));
                              }}>
                                <label>开始（ms） <input name="time" type="number" min={0} step={1} required disabled={workspaceSuspended || submitting} /></label>
                                <label>目标 <select name="target" disabled={workspaceSuspended || submitting}
                                  required={perfRow.action !== 'camera-motion'}>
                                  <option value="">{perfRow.action === 'camera-motion' ? '相机' : '选择舞台对象'}</option>
                                  {block.cast.filter(item => item.layerId).map(item => <option key={`cast-${item.index}`} value={`角色${item.index + 1}`}>{item.match.queryName}</option>)}
                                  {block.props.filter(item => item.layerId).map(item => <option key={`prop-${item.index}`} value={`道具${item.index + 1}`}>{item.match.queryName}</option>)}
                                </select></label>
                                <button type="submit" className="auto-scene-secondary-btn" disabled={workspaceSuspended || submitting}>使用镜头时间</button>
                              </form>
                            </details>}
                            {quick && overlaps.length > 0 && <button type="button" className="auto-scene-secondary-btn"
                              disabled={workspaceSuspended || submitting}
                              onClick={() => {
                                if (!submission.current) setExcludedDirectiveIds(current => [...new Set([...current, ...overlaps.map(row => row.directiveId)])]);
                              }}
                            >替换重叠的草稿动作</button>}
                            {perfRow.issueMessage ? (
                              <span className="auto-scene-row-issue">
                                {perfRow.issueMessage}
                              </span>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {block.issues.length > 0 ? (
                  <ul className="auto-scene-block-issues">
                    {block.issues.map((issue, idx) => (
                      <li
                        className={`is-${issue.severity}`}
                        key={`${issue.scope}-${idx}`}
                      >
                        {issue.message}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      </fieldset>
      {errorMessage ? (
        <p className="auto-scene-error" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {workspaceSuspended && activePlan ? (
        <p
          className="auto-scene-suspend-note"
          data-testid="auto-scene-suspend-note"
          role="status"
        >
          {suspendReason}
        </p>
      ) : null}

      {quick && activePlan && drafts.length > 0 && <details className="auto-scene-count">
        <summary>本次生成范围</summary>
        <ul>{drafts.map((row, index) => {
          const block = activePlan.blocks.find(entry => entry.scene.blockIndex === index + 1);
          return <li key={row.id}>{block?.scene.shotName ?? `草稿 ${index + 1}`}：{
            block?.scene.applicable ? '生成' : '保留草稿'
          }</li>;
        })}</ul>
      </details>}
      <div className="auto-scene-actions">
        {quick && effectivePreviewBlock && <button type="button" className="auto-scene-secondary-btn"
          disabled={!canConfirm} aria-pressed={previewRequested}
          onClick={() => setPreviewRequested(value => !value)}>{previewRequested ? '结束预览' : '预览当前草稿'}</button>}
        {genesis && activePlan?.candidateProject && effectivePreviewBlock?.scene.createdShotId ? (
          <button className="auto-scene-secondary-btn" type="button" disabled={!canConfirm}
            onClick={() => {
              const draft = activePlan.candidateProject;
              const shotId = effectivePreviewBlock.scene.createdShotId;
              if (draft && shotId) genesis.preview(
                { ...draft, shots: draft.shots.filter(shot => activePlan.createdShotIds.includes(shot.id)) }, shotId);
            }}>播放候选</button>
        ) : null}
        <button
          className="auto-scene-primary-btn"
          data-testid="auto-scene-confirm"
          disabled={!canConfirm}
          onClick={() => void handleConfirm()}
          type="button"
        >
          {quick && activePlan?.performances.some(row => row.status === 'issue')
            ? '生成并跳过未就绪动作' : activePlan?.hasIssues ? '确认生成合法子集' : '确认生成'}
          {activePlan && activePlan.applicableBlockCount > 0
            ? `（${activePlan.applicableBlockCount}）`
            : ''}
        </button>
        <button
          className="auto-scene-secondary-btn"
          data-testid="auto-scene-cancel"
          disabled={submitting}
          onClick={handleCancel}
          type="button"
        >
          {confirmDiscard ? '丢弃草稿' : '取消'}
        </button>
        {confirmDiscard && <button type="button" className="auto-scene-secondary-btn" onClick={() => setConfirmDiscard(false)}>继续创作</button>}
      </div>
      {confirmDialog}
    </section>
  );
}
