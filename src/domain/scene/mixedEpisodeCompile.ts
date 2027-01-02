import { planAutoScenes } from './scenePlanner';
import { AutoSubtitleAudioService, type ApplyDialogueAudioScheduleResult, type DialogueAudioSchedulePlan } from '../services/AutoSubtitleAudioService';
import type { AudioAsset } from '../models/asset';
import { planEpisodeRequirements } from './episodeRequirements';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { areJsonValuesEqual } from '../../shared/json-value-equality';
import { stableReceiptJson } from './stable-receipt-json';
import type { EpisodeCompileMixedSheet } from '../../shared/episode-compile-sheet';
import type { Asset } from '../models/asset';
import type { Project } from '../models/project';
import { validateProjectEdit } from '../editor-project-edit';
import { replaceEditorialOccurrences } from '../services/EditorialSequenceService';
import { crosscutVoiceTrimImpact } from '../services/EditorialVoiceGuard';
import { collectExportPreparationMedia } from '../export-preparation';
import { recordingPermission } from '../models/eventSound';
import { readImageSourceEvidence } from '../services/PartSourceEvidenceService';
import { isNarratorDialogue } from '../models/dialogue';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { assertShotEditable } from '../models/shotFinal';
import { applyEpisodePerformance, type AcousticSegments, type SpeechLevels } from './episodePerformance';
import type { PendingMouthAnalysisEntry } from '../services/MouthPoseRuleService';
import { planScriptPerformance, resolveStagedSpeakers } from './scriptPerformancePlanner';
import { parseScriptSceneInput } from './scriptPerformanceInput';
import { applyGenesisScriptUpdate, captureGenesisScriptSource, genesisScriptUpdateCandidateBase, genesisUsesDirectorBaseline, planGenesisScriptUpdate } from './genesisScriptUpdate';

type SheetRow = EpisodeCompileMixedSheet['shots'][number];
type EpisodeUpdatePlan = ReturnType<typeof planGenesisScriptUpdate>;

function shotRow(plan: EpisodeUpdatePlan | undefined, index: number) {
  return plan?.rows.find(item => item.kind === 'shot' && item.key === 'block:' + (index + 1));
}

function rememberEpisodeKeys(project: Project, sourceId: string, sheet: EpisodeCompileMixedSheet,
  accepted: ReadonlyMap<string, string>): Project {
  if (!accepted.size) return project;
  return { ...project, genesisScriptSources: project.genesisScriptSources?.map(source =>
    source.id !== sourceId ? source : { ...source, shots: source.shots.map(shot => {
      const shotKey = accepted.get(shot.shotId);
      return shotKey ? { ...shot, episodeBinding: {
        sourceKey: sheet.source.key, shotKey, version: sheet.source.version,
      } } : shot;
    }) }) };
}

function projectUsePermission(project: Project, asset: Asset) {
  return asset.kind === 'image' ? readImageSourceEvidence(project, asset.id, 'project-use').status
    : asset.kind === 'audio' ? recordingPermission(project, asset) : 'unknown';
}

function explicitImagePermission(project: Project, assetId: string) {
  const asset = project.assets.find(item => item.kind === 'image' && item.id === assetId);
  return asset ? projectUsePermission(project, asset) : 'unknown';
}
function nestedImagePermissions(project: Project, shot: Project['shots'][number]) {
  if (!shot.layers.some(layer => layer.source.kind === 'character' || layer.source.kind === 'animation' ||
      layer.source.kind === 'composition')) return [];
  const direct = new Set(shot.layers.flatMap(layer => layer.source.kind === 'asset' ? [layer.source.assetId] : []));
  // Use the exporter's per-shot visual dependencies, including fallbacks, not
  // the actor's entire wardrobe. Dependencies do not prove pixel visibility.
  const media = collectExportPreparationMedia({ ...project, shots: [shot] }, undefined, undefined, []);
  const examples = new Map<string, { role: 'nested-image'; assetId: string; version: string | null;
    authorization: ReturnType<typeof projectUsePermission>; omittedCount: number }>();
  for (const { asset } of media) {
    if (asset.kind !== 'image' || direct.has(asset.id)) continue;
    const authorization = projectUsePermission(project, asset);
    // Check every image but keep just one versioned example per decision.
    const prior = examples.get(authorization);
    if (prior) prior.omittedCount++;
    else examples.set(authorization, { role: 'nested-image', assetId: asset.id, version: asset.sha256 ?? null,
      authorization, omittedCount: 0 });
  }
  return [...examples.values()];
}
function referenceStatus(project: Project, ref: NonNullable<SheetRow['references']>[number]) {
  switch (ref.kind) {
    case 'character': return project.characters.some(row => row.id === ref.id) ? 'resolved' : 'missing';
    case 'assembly': {
      const actor = project.characters.find(row => row.id === ref.characterId);
      // series.continuity identity-list identifies the local assembly by
      // its Character definition. Skins and series identities have other IDs.
      if (!actor) return 'missing';
      return actor.id === ref.id ? 'resolved' : 'unsupported';
    }
    case 'asset': {
      const asset = project.assets.find(row => row.id === ref.id);
      if (!asset) return 'missing';
      if (asset.sha256 !== ref.sha256) return 'version-conflict';
      const decision = projectUsePermission(project, asset);
      return decision === 'allowed' ? 'resolved' : decision === 'restricted' ? 'restricted' : 'authorization-required';
    }
    case 'appearance': return project.shots.find(row => row.id === ref.shotId)?.layers.some(row => row.id === ref.id)
      ? 'resolved' : 'missing';
    case 'dialogue': return project.shots.find(row => row.id === ref.shotId)?.dialogues.some(row => row.id === ref.id)
      ? 'resolved' : 'missing';
    case 'occurrence': return project.editorialSequences?.find(row => row.id === ref.sequenceId)?.occurrences
      .some(row => row.id === ref.id && row.shotId === ref.shotId) ? 'resolved' : 'missing';
  }
}

/** This lane cannot materialize files. Whole shots come from the native
 * source planner, and must use only resources already in the project. */
function localUpdateScope(project: Project, sheet: EpisodeCompileMixedSheet,
  plan: EpisodeUpdatePlan | undefined) {
  if (!plan || !sheet.update || sheet.update.scope || sheet.update.sourceRevision) return undefined;
  const removedShotIds = plan.rows.flatMap(row => row.kind === 'shot' && row.status === 'remove' && row.shotId ? [row.shotId] : []);
  const createdShots = sheet.shots.flatMap((row, index) => {
    if (row.targetShotId !== null) return [];
    const entry = shotRow(plan, index);
    return entry?.status === 'add' && entry.shotId ? [{ key: row.key, shotId: entry.shotId }] : [];
  });
  const candidate = applyGenesisScriptUpdate(project, plan);
  const { shots: before, genesisScriptSources: oldSources, updatedAt: oldTime, ...original } = project;
  const { shots: after, genesisScriptSources: nextSources, updatedAt: nextTime, ...edited } = candidate;
  // Only the selected provenance owner may differ; timestamps are bookkeeping.
  void oldTime; void nextTime;
  if (!areJsonValuesEqual(original, edited) ||
      !areJsonValuesEqual(oldSources?.filter(source => source.id !== plan.sourceId),
        nextSources?.filter(source => source.id !== plan.sourceId)) ||
      !areJsonValuesEqual(createdShots.map(row => row.shotId), plan.createdShotIds)) return undefined;
  const kept = before.filter(shot => !removedShotIds.includes(shot.id));
  if (!areJsonValuesEqual([...kept.map(shot => shot.id), ...plan.createdShotIds], after.map(shot => shot.id))) return undefined;
  const targets = new Set(sheet.shots.map(row => row.targetShotId));
  const changedShotIds = [...plan.createdShotIds, ...removedShotIds];
  for (const [index, shot] of kept.entries()) {
    const next = after[index]!;
    if (areJsonValuesEqual(shot, next)) continue;
    if (!targets.has(shot.id) || shot.id !== next.id ||
        project.shotTakes?.some(set => set.shotId === shot.id) ||
        next.dialogues.length !== shot.dialogues.length) return undefined;
    const expectedDialogues = shot.dialogues.map((line, index) => {
      const proposed = next.dialogues[index]!;
      // Recorded lines and locked speakers require the focused retake path.
      const speaker = resolveDialogueSpeakerLayer(shot, line);
      const editable = !line.audioClipId && !line.preparedAudio && !line.voiceSplice && !shot.sharedSceneLink &&
        (isNarratorDialogue(line) || !!speaker && !speaker.locked);
      return editable ? { ...line, text: proposed.text } : line;
    });
    const durationMs = !shot.sharedSceneLink && next.durationMs > shot.durationMs ? next.durationMs : shot.durationMs;
    if (!areJsonValuesEqual({ ...shot, durationMs, name: next.name, dialogues: expectedDialogues }, next)) return undefined;
    changedShotIds.push(shot.id);
  }
  const local = { project: changedShotIds.length ? candidate : project, changedShotIds,
    contentChangedShotIds: changedShotIds, createdShots, removedShotIds };
  if (!sheet.shotOrder) return { ...local, order: undefined };

  // Resolve explicit keys before moving only their occupied slots.
  // The ordering of submitted edits alone never reorders existing shots.
  const keys = sheet.shotOrder;
  const conflict = (message: string) => ({ ...local, order: { keys, status: 'conflict' as const, message } });
  const ids: string[] = [];
  for (const key of keys) {
    const index = sheet.shots.findIndex(row => row.key === key);
    const row = shotRow(plan, index);
    if (!row?.shotId || row.status === 'conflict' || row.status === 'ambiguous' ||
        sheet.update.selected && !sheet.update.selected.includes(row.key))
      return conflict('调序需要已确认并选中的对应镜头：' + key);
    ids.push(row.shotId);
  }
  const selected = new Set(ids);
  const live = after.filter(shot => selected.has(shot.id));
  const source = nextSources?.find(item => item.id === plan.sourceId);
  const baseline = source?.shots.filter(row => selected.has(row.shotId));
  if (selected.size !== keys.length || live.length !== ids.length || !source || baseline?.length !== ids.length)
    return conflict('调序的原镜或生成记录不完整。');
  const order = live.map(shot => shot.id);
  if (areJsonValuesEqual(order, ids)) return { ...local, order: { keys, status: 'unchanged' as const } };
  if (!areJsonValuesEqual(order, baseline.map(row => row.shotId))) return conflict('镜头顺序已手动调整，保留当前顺序。');
  const byId = new Map(live.map(shot => [shot.id, shot]));
  const bySource = new Map(baseline.map(row => [row.shotId, row]));
  let slot = 0, origin = 0;
  const ordered = validateProjectEdit(candidate, { ...candidate, updatedAt: new Date().toISOString(),
    shots: after.map(shot => selected.has(shot.id) ? byId.get(ids[slot++]!)! : shot),
    genesisScriptSources: nextSources?.map(item => item === source ? { ...item,
      shots: source.shots.map(row => selected.has(row.shotId) ? bySource.get(ids[origin++]!)! : row) } : item),
  });
  return { ...local, project: ordered, order: { keys, status: 'move' as const },
    changedShotIds: [...new Set([...changedShotIds, ...ids.filter((id, index) => id !== order[index])])] };
}

function planOccurrenceMove(sheet: EpisodeCompileMixedSheet, local: ReturnType<typeof localUpdateScope>, replay: boolean) {
  const move = sheet.moveOccurrence;
  if (!move) return;
  const conflict = (message: string) => ({ receipt: { status: 'conflict' as const, shotKey: move.shotKey,
    referenceKey: move.referenceKey, message } });
  const index = sheet.shots.findIndex(item => item.key === move.shotKey);
  const row = sheet.shots[index];
  const ref = row?.references?.find(item => item.key === move.referenceKey);
  if (sheet.update?.selected && !sheet.update.selected.includes('block:' + (index + 1)))
    return conflict('移动出场需要选中对应镜头。');
  if (!local || ref?.kind !== 'occurrence' || row?.targetShotId !== ref.shotId)
    return conflict('无法确认要移动的剪辑出场。');
  if (local.contentChangedShotIds.includes(ref.shotId))
    return conflict('移动单次出场时不能同时改写共享源镜头，请分开提交。');
  const { project } = local;
  const list = project.editorialSequences?.find(item => item.id === ref.sequenceId)?.occurrences;
  const expected = move.expectedOrder.slice();
  const originalIndex = expected.indexOf(ref.id);
  if (!list || originalIndex < 0 || !list.some(item => item.id === ref.id && item.shotId === ref.shotId))
    return conflict('找不到原剪辑出场。');
  expected.splice(originalIndex, 1);
  const toIndex = move.beforeOccurrenceId === null ? expected.length : expected.indexOf(move.beforeOccurrenceId);
  if (toIndex < 0) return conflict('目标位置不存在或指向出场自身。');
  expected.splice(toIndex, 0, ref.id);
  // A replay verifies the entire resulting order, including untouched cuts.
  // A different hand edit must not be mistaken for our earlier move.
  if (!areJsonValuesEqual(list.map(item => item.id), replay ? expected : move.expectedOrder))
    return conflict('剪辑顺序已变化，请重新查看出场列表。');
  const fromIndex = replay ? toIndex : originalIndex;
  const position = { sequenceId: ref.sequenceId, occurrenceId: ref.id, shotId: ref.shotId, fromIndex, toIndex };
  if (toIndex === fromIndex) return { receipt: { ...position, status: 'unchanged' as const }, project };
  const next = list.slice();
  const [point] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, point!);
  try {
    const moved = replaceEditorialOccurrences(project, ref.sequenceId, next);
    const trimmed = crosscutVoiceTrimImpact(project, moved, ref.sequenceId);
    if (trimmed) return conflict(trimmed.message);
    return { receipt: { ...position, status: 'move' as const }, project: moved, position };
  } catch (error) {
    return conflict(error instanceof Error ? error.message : '剪辑出场无法移动。');
  }
}

export function mixedEpisodeUpdateOperationId(project: Project, sheet: EpisodeCompileMixedSheet): string {
  // Match only the exact canonical input including expected source version.
  // The existing source operation ID is the durable receipt, not a replayable
  // request. A changed input cannot claim completion under that identity.
  const hex = bytesToHex(sha256(stableReceiptJson(['flashcut-editor-update-v2', project.id, sheet])));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** A private, single-create staging pass. Only ready, independent blocks receive
 * dialogue. No staged shot is published or written back to a live editor here.
 * Generated WAVs use provisional IDs until the native batch importer verifies
 * them; the final schedule and exact recording versions must still agree. */
export function stageEpisodeVoices(project: Project, sheet: EpisodeCompileMixedSheet,
  recordings: Readonly<Record<number, string | null>>, preparedSyntax = parseScriptSceneInput) {
  const raw = sheet.shots.map(row => row.script).join('\n---\n');
  const source = stableReceiptJson(sheet);
  const input = preparedSyntax(raw);
  const scenes = planAutoScenes(project, input.blocks, sceneOverrides(sheet));
  const { parsed, speakerLayer } = resolveStagedSpeakers(project, input, scenes);
  const service = new AutoSubtitleAudioService();
  const existing = new Set(project.assets.map(item => item.id));
  const voices = new Map<number, AudioAsset>();
  const ready = new Map<string, { shot: Project['shots'][number]; result: Omit<ApplyDialogueAudioScheduleResult, 'project'> }>();
  const stagedIds: { key: string; shotId: string; dialogueIds: readonly string[] }[] = [];
  const stage = (index: number) => {
    const block = parsed.blocks[index];
    const scene = scenes.blocks[index];
    const row = sheet.shots[index];
    const shotId = scene?.createdShotId;
    if (!row || row.dependsOn?.length || !block?.dialogues.length || !scene || !shotId || !scenes.candidateProject ||
        ready.has(shotId) || block.dialogues.some(line => line.parseIssue || !voices.has(line.ordinal))) return;
    const shot = scenes.candidateProject.shots.find(item => item.id === shotId)!;
    const rows = block.dialogues.map(line => {
      return { draftRowId: 'mixed-row-' + line.ordinal, sourceLineNumber: line.sourceLineNumber, text: line.text,
        speakerType: line.speakerType, ...(line.characterId && { characterId: line.characterId,
          speakerLayerId: speakerLayer(line) }), audioAssetId: voices.get(line.ordinal)!.id };
    });
    const extra = new Map(block.dialogues.map(line => voices.get(line.ordinal)!).filter(asset => !existing.has(asset.id))
      .map(asset => [asset.id, asset]));
    const base = { ...scenes.candidateProject, shots: [shot], assets: [...project.assets, ...extra.values()] };
    const input = { shotId, rows, startMs: 0 };
    const schedule = service.plan(base, input);
    if (!schedule.ready) return;
    const { project: assembled, ...result } = service.apply(base, { ...input,
      ...(schedule.needsShotExtension && { extendShotToMs: schedule.extensionToMs! }) });
    ready.set(shotId, { result, shot: assembled.shots[0]! });
    stagedIds.push({ key: row.key, shotId, dialogueIds: result.dialogueIds });
  };
  for (const line of parsed.dialogues) {
    const asset = project.assets.find(asset => asset.id === recordings[line.ordinal]);
    if (asset?.kind === 'audio') voices.set(line.ordinal, asset);
  }
  parsed.blocks.forEach((_, i) => stage(i));
  return {
    stagedIds,
    accept(ordinals: number[], digest: string, durationMs: number) {
      if (durationMs <= 0) return;
      const id = crypto.randomUUID();
      const asset: AudioAsset = { id, name: id, relativePath: 'assets/' + id + '.wav', kind: 'audio',
        mimeType: 'audio/wav', durationMs, sha256: digest };
      for (const ordinal of ordinals) {
        const line = parsed.dialogues[ordinal - 1];
        if (line?.ordinal !== ordinal) continue;
        voices.set(ordinal, asset);
        stage(line.blockIndex - 1);
      }
    },
    finish(current: Project, request: EpisodeCompileMixedSheet, audio: Readonly<Record<number, string | null>>) {
      if (request !== sheet || stableReceiptJson(request) !== source || current.id !== project.id || current.assets.length < project.assets.length ||
          !project.assets.every((item, i) => current.assets[i] === item) ||
          current.assets.slice(project.assets.length).some(item => item.kind !== 'audio') ||
          Object.entries(project).some(([key, value]) => key !== 'assets' && current[key as keyof Project] !== value)) return;
      const verified = new Map<string, AudioAsset>();
      for (const [ordinal, voice] of voices) {
        const actual = current.assets.find(item => item.id === audio[ordinal]);
        if (actual?.kind !== 'audio' || !voice.sha256 || actual.sha256 !== voice.sha256 || actual.durationMs !== voice.durationMs ||
            (verified.has(voice.id) && verified.get(voice.id)?.id !== actual.id)) continue;
        verified.set(voice.id, actual);
      }
      return {
        scenes: { ...scenes, baseProject: current, candidateProject: scenes.candidateProject &&
          validateProjectEdit(current, { ...scenes.candidateProject, assets: current.assets }) },
        take(candidate: Project, plan: DialogueAudioSchedulePlan) {
          const staged = ready.get(plan.shotId);
          if (!staged || !areJsonValuesEqual(plan, { ...staged.result.plan, rows: staged.result.plan.rows.map(row => ({
            ...row, audioAssetId: row.audioAssetId && verified.get(row.audioAssetId)?.id,
          })) })) return;
          const shot = { ...staged.shot, audioClips: staged.shot.audioClips.map(clip => {
            const asset = verified.get(clip.assetId);
            return asset && staged.result.audioClipIds.includes(clip.id) ? { ...clip, assetId: asset.id, name: asset.name } : clip;
          }) };
          return { ...staged.result, plan, project: validateProjectEdit(candidate, { ...candidate,
            shots: candidate.shots.map(item => item.id === shot.id ? shot : item) }) };
        },
      };
    },
  };
}

function sceneOverrides(sheet: EpisodeCompileMixedSheet) {
  return Object.fromEntries(sheet.shots.flatMap((row, index) => row.scene ? [[index + 1, row.scene]] : []));
}

/** Compose the same in-memory native scene/source planner without committing its candidate.
 * Planned new identities are provisional: do not report random scratch IDs as formal IDs. */
export function planMixedEpisodeSheet(project: Project, sheet: EpisodeCompileMixedSheet,
  creationAudio?: Readonly<Record<number, string | null>>, speechLevels?: SpeechLevels,
  streamed?: ReturnType<typeof stageEpisodeVoices>, preparedMedia?: ReadonlyMap<string, string>, acoustic?: AcousticSegments,
  preparedSyntax = parseScriptSceneInput) {
  const problems: { shotKey?: string; message: string }[] = [];
  const rows = sheet.shots.map(row => {
    const parsed = preparedSyntax(row.script);
    const valid = parsed.blocks.length === 1 && parsed.ok;
    if (!valid) problems.push({ shotKey: row.key, message: parsed.issues.map(issue => issue.message).join('；') ||
      '每条制作单镜头必须只包含一个明确的剧本镜头。' });
    if (row.targetShotId) {
      try {
        if (!project.shots.some(shot => shot.id === row.targetShotId)) throw Error('目标镜头不存在。');
        assertShotEditable(project, row.targetShotId);
      } catch (error) {
        problems.push({ shotKey: row.key, message: error instanceof Error ? error.message : '目标镜头不可用。' });
      }
    }
    const references = (row.references ?? []).map(ref => ({ ...ref, status: row.targetShotId && 'shotId' in ref &&
      row.targetShotId !== ref.shotId ? 'target-conflict' : referenceStatus(project, ref) }));
    return { key: row.key, fidelity: row.fidelity, targetShotId: row.targetShotId ?? null, references };
  });
  const update = sheet.update;
  const source = project.genesisScriptSources?.find(row => row.id === update?.sourceId);
  const replay = !!source?.lastOperationId && source.lastOperationId !== sheet.expectedSourceOperationId &&
    source.lastOperationId === mixedEpisodeUpdateOperationId(project, sheet);
  if (sheet.operation === 'update') {
    if (!source || (!replay && (source.lastOperationId ?? null) !== sheet.expectedSourceOperationId))
      problems.push({ message: '保存的剧本来源或来源操作版本不匹配。' });
    const targets = sheet.shots.flatMap(row => row.targetShotId ? [row.targetShotId] : []);
    if (new Set(targets).size !== targets.length)
      problems.push({ message: '同一镜头只能指定一个更新行；重复剪辑位置使用独立 occurrence 引用。' });
    const removals = new Set(update?.removals);
    if (removals.size !== (update?.removals?.length ?? 0))
      problems.push({ message: '同一对象不能重复申请删除。' });
    // An identity conflict can leave an explicit target unclaimed by the
    // native source planner. It is still an edit target, never an omission.
    for (const row of sheet.shots) if (row.targetShotId && removals.has(row.targetShotId))
      problems.push({ shotKey: row.key, message: '同一镜头不能同时更新和撤掉。' });
    if (update?.blocks)
      problems.push({ message: '镜头映射须通过制作单逐镜 targetShotId，不可重复传入 blocks。' });
  }
  let draftRowNumber = 0;
  const plan = !problems.length ? planScriptPerformance(update ? genesisScriptUpdateCandidateBase(project) : project,
    sheet.shots.map(row => row.script).join('\n---\n'), {
    preparedSyntax,
    preparedVoices: !update && creationAudio ? streamed?.finish(project, sheet, creationAudio) : undefined,
    bindSpeakerInstances: true, retainScheduledShots: !update, createDraftRowId: () => 'mixed-row-' + ++draftRowNumber,
    speechPace: source?.speechPace,
    direction: genesisUsesDirectorBaseline(project, source) ? undefined : source?.direction,
    inheritDirectorPreferences: !update,
    overrides: { scene: sceneOverrides(sheet),
      ...(creationAudio && !update ? { pendingUnvoiced: sheet.productionMode === 'draft',
        rehearseUnvoicedBlocks: sheet.productionMode === 'draft' ? sheet.shots.flatMap((row, i) =>
          (!row.performance?.mode || row.performance.mode === 'ordinary') ? [i + 1] : []) : [],
        audioByDraftRowId: Object.fromEntries(Object.entries(creationAudio).map(([ordinal, audioAssetId]) =>
          ['mixed-row-' + ordinal, { audioAssetId }])) } : {}) },
  }) : undefined;
  // The underlying script adapter uses block positions only inside this submitted
  // input. Existing identity is always supplied explicitly; never infer it from order or name.
  const rawMapped = plan?.blocks.length === sheet.shots.length ? plan : undefined;
  // A performance instruction can fail locally without invalidating the script.
  const performanceProblems: typeof problems = [];
  const pendingMouthAnalysis: PendingMouthAnalysisEntry[] = [];
  const mapped = rawMapped && applyEpisodePerformance(rawMapped, sheet, speechLevels, performanceProblems, pendingMouthAnalysis, acoustic);
  if (plan && !mapped) problems.push({ message: '正式剧本解析的镜头数量与制作单不一致。' });
  let updatePlan: EpisodeUpdatePlan | undefined;
  const planUpdate = (selected = update?.selected) => {
    if (!update || !mapped) return;
    try {
      return planGenesisScriptUpdate(project, mapped, {
        ...update, selected, blocks: Object.fromEntries(sheet.shots.map((row, i) => [String(i + 1), row.targetShotId ?? null])),
        revisionKey: JSON.stringify([sheet.source, mapped.rawInput]),
      });
    } catch (error) {
      problems.push({ message: error instanceof Error ? error.message : '来源更新计划失败。' });
    }
  };
  let addsToExistingShot = false;
  if (mapped && update && !problems.length) {
    const missing = mapped.dialogues.filter(row => !Object.hasOwn(update.dialogues ?? {}, String(row.ordinal)) &&
      !Object.hasOwn(update.dialogues ?? {}, row.draftRowId));
    const unmappedPerformances = mapped.performances.filter(row => !Object.hasOwn(update.performances ?? {}, row.directiveId));
    for (const line of missing) problems.push({ shotKey: rows[line.blockIndex - 1]?.key, message: '对白缺少明确更新身份：' + line.ordinal });
    for (const action of unmappedPerformances) problems.push({ shotKey: rows[action.blockIndex - 1]?.key, message: '表演缺少明确更新身份：' + action.directiveId });
    const dialogueKeys = new Set(mapped.dialogues.flatMap(row => [String(row.ordinal), row.draftRowId]));
    const performanceKeys = new Set(mapped.performances.map(row => row.directiveId));
    for (const key of Object.keys(update.dialogues ?? {})) if (!dialogueKeys.has(key))
      problems.push({ message: '找不到对白映射项：' + key });
    for (const key of Object.keys(update.performances ?? {})) if (!performanceKeys.has(key))
      problems.push({ message: '找不到表演映射项：' + key });
    const checkNewBinding = (blockIndex: number, id: string | null | undefined, label: string) => {
      const shot = rows[blockIndex - 1];
      if (shot?.targetShotId === null && id)
        problems.push({ shotKey: shot.key, message: '新增镜头的' + label + '需要用 null 新建，不能指向既有编号。' });
      if (shot?.targetShotId && id === null) addsToExistingShot = true;
    };
    for (const row of mapped.performances)
      checkNewBinding(row.blockIndex, update.performances?.[row.directiveId], '表演 ' + row.directiveId);
    for (const row of mapped.dialogues) {
      checkNewBinding(row.blockIndex, Object.hasOwn(update.dialogues ?? {}, row.draftRowId)
        ? update.dialogues?.[row.draftRowId] : update.dialogues?.[String(row.ordinal)], '对白 ' + row.ordinal);
      if (Object.hasOwn(update.dialogues ?? {}, row.draftRowId) && Object.hasOwn(update.dialogues ?? {}, String(row.ordinal)) &&
          update.dialogues?.[row.draftRowId] !== update.dialogues?.[String(row.ordinal)])
        problems.push({ shotKey: rows[row.blockIndex - 1]?.key, message: '对白映射冲突：' + row.draftRowId });
    }
    if (!problems.length) updatePlan = planUpdate();
  }
  const summarizeMatch = (match: { queryName: string | null; status: string; selectedRef: unknown }) =>
    ({ requested: match.queryName, status: match.status, selected: match.selectedRef });
  const nativeShotRow = (index: number) => shotRow(updatePlan, index);
  if (source && updatePlan) {
    for (const [index, id] of (update?.removals ?? []).entries()) {
      if (replay && !source.shots.some(row => row.shotId === id) && !project.shots.some(shot => shot.id === id)) continue;
      if (!updatePlan.rows.some(row => row.kind === 'shot' && row.key === 'remove:' + id && row.shotId === id))
        problems.push({ message: '撤镜清单第 ' + (index + 1) + ' 项找不到对应的来源镜头，请核对编号。' });
    }
    if (source.shots.some(row => row.episodeBinding && row.episodeBinding.sourceKey !== sheet.source.key))
      problems.push({ message: '制作单来源与已采纳的镜头不一致。' });
    for (const [index, row] of rows.entries()) {
      // A null target can only refer to an existing key when the native
      // planner recognized the original creation receipt for that same shot.
      const id = row.targetShotId ?? nativeShotRow(index)?.shotId;
      if (source.shots.some(saved => saved.episodeBinding &&
          (saved.episodeBinding.shotKey === row.key) !== (saved.shotId === id)))
        problems.push({ shotKey: row.key, message: '镜头短键与已采纳的镜头不一致，请核对原映射。' });
    }
  }
  // Never splice saved shots around Genesis. Replan exact selections so the
  // source history omits held rows and all their dependent edits as well.
  const evaluate = (base: Project, index: number) => {
    const row = sheet.shots[index]!;
    const target = nativeShotRow(index);
    const block = mapped?.blocks[index];
    const original = project.shots.find(s => s.id === row.targetShotId);
    const allowed = !update || !!target && ['add', 'update', 'noop'].includes(target.status) &&
      (!update.selected || update.selected.includes(target.key)) && (row.targetShotId === null
        ? target.status === 'add' && !!target.shotId && !project.shots.some(s => s.id === target.shotId)
        : !!original && row.targetShotId === target.shotId);
    return planEpisodeRequirements(base, row, update ? target?.shotId : block?.scene.createdShotId, block, original, allowed, preparedMedia);
  };
  const initial = (update ? updatePlan?.project : mapped?.candidateProject) ?? project;
  const director = rows.map((_, i) => evaluate(initial, i));
  const held = new Set(rows.filter((_, i) => director[i]!.blocked).map(row => row.key));
  for (const issue of performanceProblems) if (issue.shotKey) held.add(issue.shotKey);
  const ready = new Set<string>();
  const settleDependencies = () => {
    ready.clear();
    if (sheet.shots.some(row => row.dependsOn?.length)) for (let pass = 0; pass < rows.length; pass++) {
      const count = ready.size;
      sheet.shots.forEach((row, i) => {
        const block = mapped?.blocks[i];
        const native = nativeShotRow(i);
        if (!held.has(row.key) && block?.scene.applicable && !block.scene.issues.length &&
            !block.dialogues.some(line => line.status !== 'scheduled') && !block.performances.some(action => action.status === 'issue') &&
            !rows[i]!.references.some(ref => ref.status !== 'resolved') &&
            (!update || native && ['add', 'update', 'noop'].includes(native.status) && !native.details?.length &&
              (!update.selected || update.selected.includes(native.key)) &&
              !updatePlan?.rows.some(r => r.shotId === native.shotId && (r.status === 'conflict' || r.status === 'ambiguous'))) &&
            row.dependsOn?.every(key => ready.has(key)) !== false) ready.add(row.key);
      });
      if (count === ready.size) break;
    }
    for (const row of sheet.shots) if (row.dependsOn?.some(key => !ready.has(key))) held.add(row.key);
  };
  settleDependencies();
  let selectedSheet = sheet;
  const replanDraft = () => {
    if (!held.size || !update || !updatePlan || sheet.productionMode !== 'draft') return;
    const omitted = new Set(rows.flatMap((row, i) => held.has(row.key) ? [row.targetShotId, nativeShotRow(i)?.shotId] : [])
      .filter((id): id is string => !!id));
    const selected = updatePlan.rows.filter(row => (!row.shotId || !omitted.has(row.shotId)) &&
      (!update.selected || update.selected.includes(row.key))).map(row => row.key);
    updatePlan = planUpdate(selected);
    selectedSheet = { ...sheet, update: { ...update, selected } };
  };
  replanDraft();
  const requestedMove = sheet.moveOccurrence;
  const canEdit = !problems.length && !addsToExistingShot && !sheet.authorizationRefs.length && !sheet.deliveryChecks.length;
  let edits = canEdit ? localUpdateScope(project, selectedSheet, updatePlan) : undefined;
  const moveTarget = sheet.shots.findIndex(row => row.key === requestedMove?.shotKey);
  if (edits && moveTarget >= 0 && director[moveTarget]?.project !== initial && sheet.shots[moveTarget]?.targetShotId)
    edits = { ...edits, contentChangedShotIds: [...new Set([...edits.contentChangedShotIds, sheet.shots[moveTarget]!.targetShotId!])] };
  const move = planOccurrenceMove(selectedSheet, edits, replay);
  const appliedMove = move && 'project' in move ? move : undefined;
  if (move && !appliedMove) {
    const target = sheet.shots.find(row => row.key === requestedMove?.shotKey)?.targetShotId;
    if (requestedMove) held.add(requestedMove.shotKey);
    settleDependencies();
    edits = undefined;
    if (sheet.productionMode === 'draft' && canEdit && target && updatePlan && update) {
      replanDraft();
      const partial = localUpdateScope(project, selectedSheet, updatePlan);
      if (partial && !partial.changedShotIds.includes(target)) edits = partial;
    }
  }
  // Project every row and preview from the same plan that will be applied.
  let finalProject = update ? appliedMove?.project ?? edits?.project ?? updatePlan?.project : mapped?.candidateProject;
  // Direction is speculative until requirements and dependencies settle. Use
  // scheduled dialogue baseline: the raw script may already contain camera or actor edits.
  if (!update && finalProject && rawMapped?.scheduledShots && held.size) {
    const withheldIds = new Set(rawMapped.blocks.flatMap((block, i) =>
      held.has(rows[i]!.key) ? [block.scene.createdShotId] : []));
    const original = new Map(rawMapped.scheduledShots.map(shot => [shot.id, shot]));
    finalProject = { ...finalProject, shots: finalProject.shots.map(shot =>
      withheldIds.has(shot.id) ? original.get(shot.id) ?? shot : shot),
      ...(finalProject.shotTakes && { shotTakes: finalProject.shotTakes.filter(take => !withheldIds.has(take.shotId)) }) };
  }
  const extraChanges: string[] = [];
  let unsafe = false;
  if (finalProject) for (const [i, row] of rows.entries()) {
    const result = director[i]!;
    if (held.has(row.key)) {
      for (const receipt of result.receipts) if (receipt.status === 'candidate-bound') receipt.status = 'held';
      if (update && (row.targetShotId && edits?.changedShotIds.includes(row.targetShotId) ||
          edits?.createdShots.some(s => s.key === row.key) || appliedMove?.position?.shotId === row.targetShotId)) unsafe = true;
      continue;
    }
    if (result.project === initial) continue;
    const confirmed: ReturnType<typeof evaluate> = initial === finalProject ? result : evaluate(finalProject, i);
    if (confirmed.blocked || !areJsonValuesEqual(confirmed.receipts, result.receipts)) { unsafe = true; continue; }
    finalProject = confirmed.project;
    const id = nativeShotRow(i)?.shotId;
    if (id) extraChanges.push(id);
  }
  if (edits && finalProject && extraChanges.length) edits = { ...edits,
    changedShotIds: [...new Set([...edits.changedShotIds, ...extraChanges])],
    contentChangedShotIds: [...new Set([...edits.contentChangedShotIds, ...extraChanges])] };

  const shots = rows.map((row, index) => {
    const block = mapped?.blocks[index];
    const nativeRow = nativeShotRow(index);
    // The scratch planner can't transfer occurrence identity to an existing
    // Shot. On update, only the source planner's final candidate is evidence.
    const finalShot = finalProject?.shots.find(shot => shot.id === (update ? nativeRow?.shotId : block?.scene.createdShotId));
    const originalShot = project.shots.find(shot => shot.id === finalShot?.id);
    // Use the final candidate, including inferred placements and retained layers.
    const materialAuthorization = finalProject && finalShot ? [
      ...finalShot.layers.flatMap(layer => {
        const source = layer.source;
        if (source.kind !== 'asset') return [];
        const asset = finalProject.assets.find(item => item.kind === 'image' && item.id === source.assetId);
        return asset ? [{ role: layer.id === finalShot.backgroundLayerId ? 'background' : 'direct-image',
          assetId: asset.id, version: asset.sha256 ?? null, authorization: projectUsePermission(finalProject, asset) }] : [];
      }),
      ...finalShot.audioClips.flatMap(clip => {
        const asset = finalProject.assets.find(item => item.kind === 'audio' && item.id === clip.assetId);
        return asset ? [{ role: 'audio', assetId: asset.id, version: asset.sha256 ?? null,
          authorization: projectUsePermission(finalProject, asset) }] : [];
      }),
      ...nestedImagePermissions(finalProject, finalShot),
    ] : [];
    const finalLayer = (id: string | null) => finalShot?.layers.find(layer => layer.id === id);
    // A retained source can still prove its exact existing cut and unchanged
    // scene values. Skipping its rename doesn't invalidate those identities.
    const retainedCutSource = nativeRow?.status === 'retained' && move?.receipt.status === 'conflict' &&
      requestedMove?.shotKey === row.key && !!originalShot && originalShot.id === row.targetShotId &&
      !edits?.changedShotIds.includes(originalShot.id);
    const nativeConfirmed = !update || retainedCutSource || nativeRow?.status === 'add' ||
      nativeRow?.status === 'update' || nativeRow?.status === 'noop';
    const scene = sheet.shots[index]?.scene;
    const sameCandidateShot = !!finalShot && finalShot.id === block?.scene.createdShotId;
    const binding = (verified: boolean | undefined | null) => nativeConfirmed && finalShot && verified
      ? 'candidate-bound' as const : 'unverified' as const;
    // Native scene overrides are themselves explicit requirements. The optional
    // references metadata cannot suppress or substitute proof of their slots.
    const castBindings = Object.entries(scene?.cast ?? {}).map(([slot, requested]) => {
      const item = block?.scene.cast.find(item => String(item.index) === slot);
      const layer = finalLayer(item?.layerId ?? null);
      const matched = item?.match.selectedRef;
      const verified = item?.match.manualOverride && (requested === 'skip'
        ? sameCandidateShot && item.match.status === 'skipped' && !item.layerId
        : matched?.characterId === requested.characterId &&
          (requested.expressionId === undefined || matched.expressionId === requested.expressionId) &&
          layer?.source.kind === 'character' && layer.source.characterId === requested.characterId &&
          (requested.expressionId === undefined || layer.source.expressionId === requested.expressionId));
      return { kind: 'cast' as const, slot, requested, binding: binding(verified) };
    });
    const propBindings = Object.entries(scene?.props ?? {}).map(([slot, requested]) => {
      const item = block?.scene.props.find(item => String(item.index) === slot);
      const layer = finalLayer(item?.layerId ?? null);
      const matched = item?.match.selectedRef;
      const verified = item?.match.manualOverride && (requested === 'skip'
        ? sameCandidateShot && item.match.status === 'skipped' && !item.layerId
        : requested.kind === 'image'
          ? matched?.kind === 'image' && matched.assetId === requested.assetId &&
            layer?.source.kind === 'asset' && layer.source.assetId === requested.assetId
          : matched?.kind === 'animation' && matched.animationId === requested.animationId &&
            layer?.source.kind === 'animation' && layer.source.animationId === requested.animationId);
      return { kind: 'prop' as const, slot, requested, binding: binding(verified),
        ...(requested !== 'skip' && requested.kind === 'image'
          ? { authorization: explicitImagePermission(project, requested.assetId) } : {}) };
    });
    const background = block?.scene.background;
    const finalBackground = finalLayer(finalShot?.backgroundLayerId ?? null);
    const backgroundRequested = scene?.background;
    const backgroundBindings = backgroundRequested === undefined ? [] : [{
      kind: 'background' as const, requested: backgroundRequested,
      ...(backgroundRequested !== 'skip' && backgroundRequested.kind === 'image'
        ? { authorization: explicitImagePermission(project, backgroundRequested.assetId) } : {}),
      // Background has an authoritative role independent of a generated layer
      // ID. Cast and props above need the exact final slot layer instead.
      binding: binding(background?.manualOverride && (backgroundRequested === 'skip' || backgroundRequested.kind === 'empty'
        ? background.selectedRef.kind === 'empty' && !finalShot?.backgroundLayerId
        : backgroundRequested.kind === 'image'
          ? background.selectedRef.kind === 'image' && background.selectedRef.assetId === backgroundRequested.assetId &&
            finalBackground?.source.kind === 'asset' && finalBackground.source.assetId === backgroundRequested.assetId
          : background.selectedRef.kind === 'graphic' && background.selectedRef.animationId === backgroundRequested.animationId &&
            finalBackground?.source.kind === 'animation' && finalBackground.source.animationId === backgroundRequested.animationId)),
    }];
    const positionBindings = ([
      ['cast-position', scene?.castPositions, block?.scene.cast],
      ['prop-position', scene?.propPositions, block?.scene.props],
    ] as const).flatMap(([kind, positions, items]) => Object.entries(positions ?? {}).map(([slot, requested]) => {
      const item = items?.find(item => String(item.index) === slot);
      const layer = finalLayer(item?.layerId ?? null);
      return { kind, slot, requested, binding: binding(layer?.x === requested.x && layer.y === requested.y) };
    }));
    const sceneBindings = [...backgroundBindings, ...castBindings, ...propBindings, ...positionBindings,
      ...(scene?.shotName !== undefined ? [{ kind: 'shot-name', requested: scene.shotName,
        binding: binding(finalShot?.name === scene.shotName) }] : []),
      ...(scene?.durationMs !== undefined ? [{ kind: 'duration', requested: scene.durationMs,
        binding: binding(finalShot?.durationMs === scene.durationMs) }] : []),
      ...(scene?.templateId !== undefined ? [{ kind: 'template', requested: scene.templateId,
        binding: binding(sameCandidateShot && block?.scene.templateId === scene.templateId) }] : []),
      // Layout preset text can produce fallback placements. Until an exact
      // persisted stance witness exists, receipt must not claim it adopted.
      ...(scene?.stance !== undefined ? [{ kind: 'stance', requested: scene.stance, binding: 'unverified' as const }] : []),
    ];
    const references = row.references.map(ref => {
      const actorPlaced = ref.kind === 'character' && castBindings.some(item => item.binding === 'candidate-bound' &&
        item.requested !== 'skip' && item.requested.characterId === ref.id);
      const assemblyPlaced = ref.kind === 'assembly' && finalShot?.layers.some(layer =>
        layer.source.kind === 'character' && layer.source.characterId === ref.characterId);
      const assetPlaced = ref.kind === 'asset' && [...backgroundBindings, ...propBindings].some(item =>
        item.binding === 'candidate-bound' && item.requested !== 'skip' &&
        item.requested.kind === 'image' && item.requested.assetId === ref.id);
      const dialogueMapped = ref.kind === 'dialogue' && row.targetShotId === ref.shotId && updatePlan?.rows.some(item =>
        item.kind === 'dialogue' && item.targetId === ref.id && item.shotId === ref.shotId &&
        (item.status === 'add' || item.status === 'update' || item.status === 'noop')) &&
        finalShot?.dialogues.some(item => item.id === ref.id);
      const occurrenceMapped = ref.kind === 'occurrence' && row.targetShotId === ref.shotId && finalShot?.id === ref.shotId &&
        finalProject?.editorialSequences?.find(sequence => sequence.id === ref.sequenceId)?.occurrences
          .some(cut => cut.id === ref.id && cut.shotId === ref.shotId);
      return { ...ref, binding: ref.status === 'resolved' && nativeConfirmed &&
        (actorPlaced || assemblyPlaced || assetPlaced || dialogueMapped || occurrenceMapped)
        ? 'candidate-bound' : 'unverified' };
    });
    const proposed = nativeRow?.shotId && extraChanges.includes(nativeRow.shotId) && nativeRow.status === 'noop'
      ? 'update-candidate' : !block ? 'unavailable' : !block.scene.included ? 'skipped'
      : update ? nativeRow?.status === 'add' ? 'add-candidate' : nativeRow?.status === 'update' ? 'update-candidate'
        : nativeRow?.status === 'noop' ? 'no-change' : nativeRow?.status === 'retained' ? 'retained' : 'unavailable'
      : block.scene.applicable && finalShot ? 'add-candidate' : 'unavailable';
    const requirements = director[index]!.receipts;
    return { ...row, requirements, ...(director[index]!.currentShotDigest && { currentShotDigest: director[index]!.currentShotDigest }),
      ...(held.has(row.key) && { held: true, pendingDependencies: sheet.shots[index]?.dependsOn?.filter(key => !ready.has(key)) ?? [] }),
      references, sceneBindings, materialAuthorization, proposed,
      ...(nativeRow ? { nativeUpdateStatus: nativeRow.status, nativeUpdateDetails: nativeRow.details ?? [] } : {}),
      ...(block ? { title: finalShot?.name ?? block.scene.shotName, durationMs: finalShot?.durationMs ?? block.finalDurationMs,
        missingOrConflicts: [...block.scene.issues, ...performanceProblems.filter(issue => issue.shotKey === row.key)
          .map(({ message }) => ({ scope: 'block' as const, severity: 'error' as const, message }))],
        mapping: { basis: update ? 'scratch-proposal' : 'creation-candidate',
          ...(originalShot && finalShot ? { formalTarget: { shotId: originalShot.id,
            layers: finalShot.layers.map(layer => ({
              ...(originalShot.layers.some(original => original.id === layer.id) ? { layerId: layer.id } : {}),
              source: layer.source,
            })) } } : {}),
          background: summarizeMatch(block.scene.background),
          cast: block.scene.cast.map(item => summarizeMatch(item.match)), props: block.scene.props.map(item => summarizeMatch(item.match)) },
        dialogues: block.dialogues.map(line => ({ ordinal: line.ordinal, draftRowId: line.draftRowId, text: line.text, speakerName: line.speakerName,
          characterId: line.characterId, status: line.status, startMs: line.startMs, endMs: line.endMs, issue: line.issueMessage })),
        performances: block.performances.map(action => ({ directiveId: action.directiveId, requested: action.raw,
          status: held.has(row.key) && action.status === 'ready' ? 'skipped' as const : action.status, startMs: action.startMs, endMs: action.endMs, issue: action.issueMessage })) } : {}) };
  });
  const updateRows = updatePlan?.rows.map(({ key, kind, label, status, shotId, targetId, details, candidates }) => ({
    key, kind, label, status, shotId: project.shots.some(shot => shot.id === shotId) ? shotId : null,
    targetId: status === 'add' ? null : targetId, details, candidates,
  }));
  const hasRestriction = (row: typeof shots[number]) =>
    row.materialAuthorization.some(item => item.authorization === 'restricted') ||
    row.sceneBindings.some(item => 'authorization' in item && item.authorization === 'restricted') ||
    row.references.some(ref => ref.status === 'restricted');
  const isShotBlocked = (row: typeof shots[number]) =>
    !['add-candidate', 'update-candidate', 'no-change'].includes(row.proposed) ||
    hasRestriction(row) || !!row.missingOrConflicts?.length ||
    row.dialogues?.some(item => item.status !== 'scheduled') ||
    row.performances?.some(item => item.status === 'issue') ||
    row.sceneBindings.some(item => item.binding !== 'candidate-bound') ||
    row.references.some(ref => ref.status !== 'resolved' || ref.binding !== 'candidate-bound') ||
    held.has(row.key);
  const readyShotKeys = shots.filter(row => !isShotBlocked(row)).map(row => row.key);
  const blockedShotKeys = shots.filter(row => isShotBlocked(row)).map(row => row.key);
  const catalogSummary = {
    availableCharacters: project.characters.map(c => ({
      id: c.id,
      name: c.name,
      mode: c.mode,
      expressionCount: c.expressions?.length ?? 0,
    })),
    availableImageAssetsCount: project.assets.filter(a => a.kind === 'image').length,
    availableAudioAssetsCount: project.assets.filter(a => a.kind === 'audio').length,
    readyShotKeys,
    blockedShotKeys,
    missingOrConflictShots: shots
      .filter(row => ('missingOrConflicts' in row && row.missingOrConflicts && row.missingOrConflicts.length > 0))
      .map(row => ({
        shotKey: row.key,
        issueCount: 'missingOrConflicts' in row && row.missingOrConflicts ? row.missingOrConflicts.length : 0,
      })),
  };
  const unresolved = blockedShotKeys.length > 0 ||
    !!updatePlan?.rows.some(row => row.status === 'retained' || row.status === 'remove-candidate');
  const contentComplete = !!mapped && !mapped.hasIssues && !problems.length && !unresolved &&
    (!update || !!updatePlan && !updatePlan.hasIssues) && !sheet.authorizationRefs.length && !sheet.deliveryChecks.length;
  const withheld = (row: typeof shots[number]) => update && sheet.productionMode === 'draft' && held.has(row.key) &&
    !unsafe && !!edits && !edits.createdShots.some(item => item.key === row.key) &&
    (!row.targetShotId || !edits.changedShotIds.includes(row.targetShotId) &&
      areJsonValuesEqual(project.shots.find(s => s.id === row.targetShotId), finalProject?.shots.find(s => s.id === row.targetShotId)));
  const blocked = shots.some(row => hasRestriction(row) || !withheld(row) && row.sceneBindings.some(item => item.binding !== 'candidate-bound') ||
    row.references.some(ref => {
      // The conflicting cut was explicitly omitted. Other unresolved
      // references must still prevent an incomplete group from being used.
      if (move?.receipt.status === 'conflict' && ref.kind === 'occurrence' &&
          requestedMove?.shotKey === row.key && requestedMove.referenceKey === ref.key) return false;
      return ref.status !== 'resolved' || !withheld(row) && ref.binding !== 'candidate-bound';
    })) || unsafe || (held.size > 0 && (sheet.productionMode === 'strict' || !edits?.changedShotIds.length && !appliedMove));
  const localUpdate = edits && !blocked && finalProject ? { ...edits, project: finalProject,
    movedOccurrence: appliedMove?.position } : undefined;
  if (localUpdate && updatePlan) {
    const accepted = new Map(localUpdate.createdShots.map(row => [row.shotId, row.key]));
    for (const row of sheet.shots) if (row.targetShotId && (localUpdate.changedShotIds.includes(row.targetShotId) ||
        localUpdate.movedOccurrence?.shotId === row.targetShotId)) accepted.set(row.targetShotId, row.key);
    localUpdate.project = rememberEpisodeKeys(localUpdate.project, updatePlan.sourceId, sheet, accepted);
  }
  const affectedOccurrences = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences
    .filter(cut => localUpdate?.contentChangedShotIds.includes(cut.shotId))
    .map(({ id, shotId }) => ({ sequenceId: sequence.id, occurrenceId: id, shotId })));
  const order = localUpdate?.order ?? (sheet.shotOrder && { keys: sheet.shotOrder, status: 'unavailable' as const });
  const hasRequiredMouthGap = pendingMouthAnalysis.some(item => item.requiresMouth);
  const complete = contentComplete && !hasRequiredMouthGap && order?.status !== 'conflict' && order?.status !== 'unavailable' && move?.receipt.status !== 'conflict';
  const previewIndex = sheet.shots.findIndex(row => row.key === sheet.previewShotKey);
  const previewBlocked = previewIndex >= 0 && !!shots[previewIndex] && hasRestriction(shots[previewIndex]!);
  const previewProject = finalProject;
  const previewId = update ? nativeShotRow(previewIndex)?.shotId : mapped?.blocks[previewIndex]?.scene.createdShotId;
  const creationSourceId = creationAudio && !update && mapped?.candidateProject && !unsafe && !problems.length ? crypto.randomUUID() : undefined;
  const created = creationSourceId && mapped && finalProject ? captureGenesisScriptSource({
    ...mapped, candidateProject: finalProject,
    blocks: mapped.blocks.map((block, i) => held.has(rows[i]!.key) ? { ...block, performances: [] } : block),
  }, creationSourceId, JSON.stringify(sheet.source)) : undefined;
  const createdShots = created && mapped ? mapped.blocks.map((block, index) =>
    ({ key: sheet.shots[index]!.key, shotId: block.scene.createdShotId })) : [];
  return {
    receipt: { status: 'planned', version: 2, source: sheet.source, operation: sheet.operation,
      productionMode: sheet.productionMode, executionSupported: !!localUpdate, complete, strictReady: sheet.productionMode === 'strict' && complete,
      shots, problems, catalogSummary, ...(pendingMouthAnalysis.length ? { pendingMouthAnalysis } : {}), ...(updateRows ? { updateRows } : {}), ...(order && { order }),
      ...(move && { occurrenceMove: move.receipt }),
      ...(previewBlocked ? { previewBlockedReason: 'restricted-material' } : {}),
      authorization: sheet.authorizationRefs.map(reference => ({ reference, status: 'unverified' })),
      deliveryChecks: sheet.deliveryChecks.map(check => ({ check, status: 'not-run' })),
      impact: { affectedOccurrences, projectId: project.id, requestedShots: rows.length, existingTargets: rows.filter(row => row.targetShotId).length,
        candidateNewShots: update ? updatePlan?.createdShotIds.length ?? 0 : mapped?.createdShotIds.length ?? 0, writtenShots: 0, externalOrders: 0, planRequests: 1, humanIdLookups: 'not-measured' } },
    ...(localUpdate && { localUpdate }),
    ...(created && mapped && creationSourceId ? { creation: {
      project: rememberEpisodeKeys(created, creationSourceId, sheet,
        new Map(createdShots.flatMap(row => row.shotId ? [[row.shotId, row.key] as const] : []))),
      shots: createdShots,
      dialogues: mapped.dialogues.map(line => ({ ordinal: line.ordinal, shotId: line.shotId, dialogueId: line.dialogueId,
        audioClipId: line.audioClipId, audioAssetId: finalProject?.shots.find(shot => shot.id === line.shotId)?.audioClips
          .find(clip => clip.id === line.audioClipId)?.assetId ?? null, status: line.status })),
    } } : {}),
    preview: !previewBlocked && previewIndex >= 0 && previewProject && previewId && previewProject.shots.some(row => row.id === previewId)
      ? { project: previewProject, shotId: previewId } : undefined,
  };
}
