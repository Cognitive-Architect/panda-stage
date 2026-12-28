import type { ComicListenerEnsemble, ComicListenerOccurrenceProjection } from '../models/comicPerfCue';
import { ComicListenerOccurrenceProjectionSchema } from '../models/comicPerfCue';
import type { Project } from '../models/project';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { occurrenceTakeSource, writeOccurrenceTake } from './EditorialOccurrenceTake';
import { comicListenerEnsembleObservation, insertedListenerExpressionPair, rehearseComicPerfCue } from './ComicPerfCueService';
import { applyRehearsalChanges, rehearsalChanges, type RehearsalChange } from './RehearsalChanges';

type Scope = ComicListenerEnsemble['scope'];

/** Resolve the actual selected appearance before using the independent native
 * expression planner. This temporary view is never a formal source edit. */
export function comicListenerOccurrenceSource(project: Project, shotId: string, scope: Scope) {
  if (!scope.privateOccurrence || !scope.sequenceId || !scope.occurrenceId ||
      scope.sourceFps !== project.fps) throw Error('请选择确切出场与源时钟。');
  return occurrenceTakeSource(project, shotId, { sequenceId: scope.sequenceId, occurrenceId: scope.occurrenceId, takeId: scope.takeId });
}

const nativeDeclaration = (input: ComicListenerEnsemble): ComicListenerEnsemble => ({ ...input,
  scope: { sequenceId: null, occurrenceId: null, takeId: null, sourceFps: input.scope.sourceFps },
});

export function comicListenerOccurrenceObservation(project: Project, shotId: string, inputs: readonly ComicListenerEnsemble[]) {
  if (!inputs.length) return;
  const scope = inputs[0]!.scope;
  if (inputs.some(input => stableReceiptJson(input.scope) !== stableReceiptJson(scope))) return;
  const { source, span, sourceMin, sourceMax } = comicListenerOccurrenceSource(project, shotId, scope);
  const context = comicListenerEnsembleObservation(source, span.shot, inputs.map(nativeDeclaration));
  // Trims move the origin, not the source clock. Keep the whole common audition
  // (including the trigger, sound tail and restore) inside this appearance.
  if (!context || context.fromMs < sourceMin || context.toMs > sourceMax)
    throw Error('试听超出本次出场的独立范围，请保留完整响点、尾音和表情恢复帧。');
  return context;
}

/** Verify only native inserted expression pairs, then pin an independent Take.
 * The same function projects the renderer's frozen change receipt in Main. */
export function projectComicListenerOccurrence(project: Project, shotId: string,
  raw: ComicListenerOccurrenceProjection, changes: readonly RehearsalChange[]) {
  const projection = ComicListenerOccurrenceProjectionSchema.parse(raw);
  const view = comicListenerOccurrenceSource(project, shotId, projection.scope);
  const { source, span, existing, sourceMin, sourceMax } = view;
  if (existing && existing.activeId !== projection.activeTakeId || existing?.takes.some(take => take.id === projection.takeId) ||
      changes.length < 2 || changes.length > 16)
    throw Error('出场候选身份已改变。');
  const applied = applyRehearsalChanges(source, changes);
  if (applied.conflicts.length) throw Error('指定出场的原表情或手修已改变。');
  const alternate = applied.project.shots.find(shot => shot.id === shotId)!;
  const inserted = alternate.timelineEvents.filter(event => !span.shot.timelineEvents.some(prior => prior.id === event.id));
  const pairIds = new Set<string>();
  for (const actorId of new Set(inserted.map(event => event.layerId))) {
    const pair = insertedListenerExpressionPair(span.shot, alternate, actorId);
    if (!pair || pair.some(event => event.startMs < sourceMin || event.startMs >= sourceMax)) throw Error('只接受明确成对的局部表情。');
    pair.forEach(event => pairIds.add(event.id));
  }
  if (inserted.length !== changes.length || pairIds.size !== inserted.length ||
      changes.some(change => change.before !== undefined || change.path.length !== 4 ||
        stableReceiptJson(change.path.slice(0, 3)) !== stableReceiptJson([{ field: 'shots' }, { id: shotId }, { field: 'timelineEvents' }]) ||
        !change.path[3] || !('id' in change.path[3]) || !pairIds.has(change.path[3].id)) ||
      rehearsalChanges(source, applied.project, [shotId]).length !== changes.length)
    throw Error('候选含非独立表情的改动；不写入。');
  return writeOccurrenceTake(project, view, alternate, { ...projection, name: '出场反应 ' + projection.takeId });
}

export function planComicListenerOccurrence(project: Project, shotId: string, declaration: ComicListenerEnsemble) {
  if (declaration.members.some(member => member.channel !== 'expression' && member.channel !== 'none'))
    throw Error('独立出场当前只支持明确整脸表情；其他通道请使用原入口。');
  const { source, existing } = comicListenerOccurrenceSource(project, shotId, declaration.scope);
  // Maintain native conflict policy. No independent-channel planner is relaxed.
  const candidate = rehearseComicPerfCue(source, shotId, { listenerEnsemble: nativeDeclaration(declaration) });
  const changes = rehearsalChanges(source, candidate, [shotId]);
  if (!changes.length) return { project, changes };
  comicListenerOccurrenceObservation(project, shotId, [declaration]);
  const projection = { scope: declaration.scope, activeTakeId: existing?.activeId ?? crypto.randomUUID(), takeId: crypto.randomUUID() };
  return { project: projectComicListenerOccurrence(project, shotId, projection, changes), changes, projection };
}
