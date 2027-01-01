import type { RecordingSteps } from '../../domain/services/DialogueService';
import type { Project } from '../../domain';
import { editorialClock } from '../../domain/selectors/editorialClock';
import { AutoSubtitleAudioService, canScheduleUnvoicedDialogue, matchDialogueAudioRows } from '../../domain/services/AutoSubtitleAudioService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { prepareEstimatedRecordingFit } from './desktopAutomationRecordingFit';

type Schedule = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.schedule.plan' | 'dialogue.schedule.apply' }>;

export function prepareDialogueSchedule(project: Project, command: Schedule, assertAvailable: (id: string) => void,
  steps?: ReadonlyMap<string, RecordingSteps>) {
  if (command.rows.some(row => row.presentation !== undefined && (!row.episodeRange || command.recordingFit))) {
    throw new Error('对白表演选项须附整集绝对时间，不能与按原间隙补录合用。');
  }
  if (command.recordingFit) return prepareEstimatedRecordingFit(project, command, assertAvailable, steps);
  const { shotId, startMs, gapMs, speechPace, overlap } = command;
  const episode = command.rows.some(row => row.episodeRange !== undefined);
  const span = episode && !project.activeEditorialSequenceId
    ? editorialClock(project).spans.find(candidate => candidate.shot.id === shotId) : undefined;
  if (episode && (!span || span.startMs !== startMs || gapMs !== undefined || speechPace !== undefined ||
      (command.name === 'dialogue.schedule.apply' && command.extendShotToMs !== undefined))) {
    throw new Error('整集绝对排轴须使用原工程顺序和准确的镜头起点，不能同时安排间隔、语速或延长镜头。');
  }
  const requests = command.rows.map((row, index) => {
    const range = row.episodeRange;
    if (span && (!range || range.startMs < span.startMs || range.endMs > span.endMs || range.endMs <= range.startMs ||
        (row.durationMs !== undefined && row.durationMs !== range.endMs - range.startMs))) {
      throw new Error(`第 ${row.ordinal} 句绝对区间不在目标镜头内，或与指定时长冲突；请核对切口与时间表。`);
    }
    return {
      ...row, draftRowId: String(index + 1), sourceLineNumber: index + 1,
      ...(span ? { atMs: range!.startMs - span.startMs, durationMs: range!.endMs - range!.startMs,
        allowOneMsSourceTailTrim: true } : {}),
    };
  });
  const report = matchDialogueAudioRows(project, requests, { shotId });
  const matches = report.rows.map((row, index) => ({
    ordinal: row.ordinal, sourceLineNumber: row.sourceLineNumber, issue: row.issue, message: row.issueMessage,
    audioAssetId: row.audioAssetId, matchSource: row.matchSource, durationMs: row.durationMs,
    candidates: row.ambiguousCandidates.map(({ id, name, durationMs }) => ({ id, name, durationMs })),
    ...(span ? { episodeRange: requests[index]!.episodeRange,
      sourceStartMs: row.sourceStartMs, sourceEndMs: row.sourceEndMs,
      ...(row.sourceTailTrimmedMs ? { sourceTailTrimmedMs: row.sourceTailTrimmedMs } : {}),
      ...(row.durationMs !== null && row.durationMs > requests[index]!.durationMs!
        ? { issue: 'SOURCE_RANGE_CONFLICT', message: '配音源区间长于时间表，请校对录音起止。' } : {}),
    } : {}),
  }));
  const rows = report.rows.flatMap((row, index) => {
    if (matches[index]!.issue === 'SOURCE_RANGE_CONFLICT' ||
        (!row.ready && (!canScheduleUnvoicedDialogue(row) || (span && command.rows[index]!.manualAudioAssetId !== null)))) return [];
    if (row.audioAssetId) assertAvailable(row.audioAssetId);
    const original = requests[index]!;
    return [{ ...original, audioAssetId: row.audioAssetId, sourceStartMs: row.sourceStartMs, sourceEndMs: row.sourceEndMs }];
  });
  const input = { shotId, startMs: span ? 0 : startMs, gapMs, speechPace, overlap, rows };
  const service = new AutoSubtitleAudioService();
  if (command.name === 'dialogue.schedule.plan') {
    const plan = service.plan(project, input);
    return { project: null, receipt: { matches, plan, canApply: plan.ready && rows.length === requests.length } };
  }
  if (rows.length !== requests.length) throw new Error('Resolve ambiguous or invalid recordings or submit only the selected rows.');
  const { project: next, ...receipt } = service.apply(project, { ...input, extendShotToMs: command.extendShotToMs });
  return { project: next, receipt: { matches, ...receipt } };
}
