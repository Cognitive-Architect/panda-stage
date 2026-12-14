import type { Project } from '../../domain';
import { AutoSubtitleAudioService, canScheduleUnvoicedDialogue, matchDialogueAudioRows } from '../../domain/services/AutoSubtitleAudioService';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Schedule = Extract<DesktopAutomationRendererRequest['command'], { name: 'dialogue.schedule.plan' | 'dialogue.schedule.apply' }>;

export function prepareDialogueSchedule(project: Project, command: Schedule, assertAvailable: (id: string) => void) {
  const { shotId, startMs, gapMs, speechPace, overlap } = command;
  const requests = command.rows.map((row, index) => ({
    ...row, draftRowId: String(index + 1), sourceLineNumber: index + 1,
  }));
  const report = matchDialogueAudioRows(project, requests, { shotId });
  const matches = report.rows.map(row => ({
    ordinal: row.ordinal, sourceLineNumber: row.sourceLineNumber, issue: row.issue, message: row.issueMessage,
    audioAssetId: row.audioAssetId, matchSource: row.matchSource, durationMs: row.durationMs,
    candidates: row.ambiguousCandidates.map(({ id, name, durationMs }) => ({ id, name, durationMs })),
  }));
  const rows = report.rows.flatMap((row, index) => {
    if (!row.ready && !canScheduleUnvoicedDialogue(row)) return [];
    if (row.audioAssetId) assertAvailable(row.audioAssetId);
    const original = requests[index]!;
    return [{ ...original, audioAssetId: row.audioAssetId, sourceStartMs: row.sourceStartMs, sourceEndMs: row.sourceEndMs }];
  });
  const input = { shotId, startMs, gapMs, speechPace, overlap, rows };
  const service = new AutoSubtitleAudioService();
  if (command.name === 'dialogue.schedule.plan') {
    const plan = service.plan(project, input);
    return { project: null, receipt: { matches, plan, canApply: plan.ready && rows.length === requests.length } };
  }
  if (rows.length !== requests.length) throw new Error('Resolve ambiguous or invalid recordings or submit only the selected rows.');
  const { project: next, ...receipt } = service.apply(project, { ...input, extendShotToMs: command.extendShotToMs });
  return { project: next, receipt: { matches, ...receipt } };
}
