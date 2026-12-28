import { ArsenalNoteEditSchema, type ArsenalNote, type ArsenalNoteEdit } from '../models/arsenalNote';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { captureShotInputs, changedShotInputs } from './ShotFinalService';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import type { ReviewReworkPlan } from './ReviewReworkService';

function locationProblem(shot: Shot, note: Pick<ArsenalNote, 'timeMs' | 'layerId'>) {
  if (note.timeMs >= shot.durationMs) return 'outside-shot';
  if (note.layerId && !shot.layers.some(layer => layer.id === note.layerId)) return 'missing-layer';
  return null;
}

export function readArsenalNotes(project: Project, shot: Shot) {
  const notes = project.arsenalNotes?.filter(note => note.version.shotId === shot.id);
  if (!notes?.length) return [];
  const live = captureShotInputs(project, shot);
  return notes.map(({ version, repairHistory, ...note }) => {
    const changed = changedShotInputs(version, live);
    const status = locationProblem(shot, note) ?? (changed.length ? 'review' : 'current');
    return { kind: 'note', ...note, status, changed, ...(repairHistory ? { repairHistory: repairHistory.map(row => ({ ...row,
      currentInputs: changedShotInputs(row.after, live).length === 0 &&
        (!row.nativeRework || row.nativeRework.fps === project.fps) })) } : {}) } as const;
  });
}

export function editArsenalNote(project: Project, shotId: string, raw: ArsenalNoteEdit, source: ArsenalNote['source']) {
  const edit = ArsenalNoteEditSchema.parse(raw);
  const shot = project.shots.find(item => item.id === shotId);
  const notes = project.arsenalNotes ?? [];
  const id = edit.kind === 'add' ? crypto.randomUUID() : edit.id;
  const found = notes.find(item => item.id === id && item.version.shotId === shotId);
  if (edit.kind === 'remove') {
    if (!found) return { project, value: id };
    const rest = notes.filter(item => item.id !== id);
    const next = { ...project, arsenalNotes: rest.length ? rest : undefined };
    if (!rest.length) delete next.arsenalNotes;
    return { project: next, value: id };
  }
  if (!shot) throw new Error('找不到这条场记所属的镜头。');
  let note: ArsenalNote;
  if (edit.kind === 'record-repair') {
    if (!found || found.category !== 'repair' || locationProblem(shot, found)) throw new Error('请先记录并定位原修复问题。');
    if (edit.outcome === 'director-confirmed' && source !== 'director') throw new Error('导演本人确认修复结果。');
    const noteVersionAtAttempt = found.version, after = captureShotInputs(project, shot);
    const history = found.repairHistory ?? [];
    const latest = history.at(-1);
    // Retry the exact same completed attempt without inventing a new step.
    if (latest && latest.source === source && latest.problem === found.text && latest.solution === edit.solution &&
        latest.outcome === edit.outcome && !changedShotInputs(latest.after, after).length) return { project, value: id };
    // The previous attempted result is the next condition unless a director
    // explicitly rechecked the problem note against a different input version.
    const before = latest && !changedShotInputs(latest.noteVersionAtAttempt, noteVersionAtAttempt).length
      ? latest.after : noteVersionAtAttempt;
    if (!changedShotInputs(before, after).length) throw new Error('没有检测到上一条修复尝试或场记复核后的工程版本变化。');
    const attempt = { source, problem: found.text, solution: edit.solution, outcome: edit.outcome, noteVersionAtAttempt, before, after };
    if (history.length >= 16) throw new Error('此场记的修复尝试已达记录上限，请另建场记。');
    note = { ...found, repairHistory: [...history, { id: crypto.randomUUID(), ...attempt }] };
  } else if (edit.kind === 'judge-repair') {
    const attempt = found?.repairHistory?.find(row => row.id === edit.attemptId);
    if (!found || found.category !== 'repair' || !attempt?.nativeRework || locationProblem(shot, found))
      throw new Error('找不到已采纳的原生修复。');
    if (edit.outcome === 'director-confirmed' && source !== 'director') throw new Error('导演本人确认修复结果。');
    if (changedShotInputs(attempt.after, captureShotInputs(project, shot)).length || attempt.nativeRework.fps !== project.fps)
      throw new Error('修后版本已变化，不能将当前判断记为历史结果。');
    if (attempt.judgment?.source === 'director' && source !== 'director') throw new Error('保留导演已记录的判断。');
    const judgment = { source, outcome: edit.outcome, ...(edit.comment && { comment: edit.comment }) };
    if (attempt.judgment && stableReceiptJson(attempt.judgment) === stableReceiptJson(judgment)) return { project, value: id };
    note = { ...found, repairHistory: found.repairHistory!.map(row => row === attempt ? { ...row, judgment } : row) };
  } else if (edit.kind === 'revise') {
    if (!found) throw new Error('这条场记已不存在。');
    if (edit.text === found.text && edit.category === found.category) return { project, value: id };
    // A wording change cannot revalidate a changed performance.
    note = { ...found, source, category: edit.category, text: edit.text };
  } else {
    const target = edit.kind === 'add' ? edit : found;
    if (!target || locationProblem(shot, target)) throw new Error('请核对场记对应的图层和时间。');
    const version = captureShotInputs(project, shot);
    if (found && !changedShotInputs(found.version, version).length) return { project, value: id };
    const { text, category, timeMs, layerId } = target;
    note = { id, text, category, timeMs, ...(layerId && { layerId }), source: found?.source ?? source, version, ...(found?.repairHistory ? { repairHistory: found.repairHistory } : {}) };
  }
  return { project: { ...project, arsenalNotes: found ? notes.map(row => row.id === id ? note : row) : [...notes, note] }, value: id };
}

/** Only an explicitly linked source-shot cue rework is recorded. Occurrence
 * Takes and standalone sound operations have different clocks, so do not
 * infer source-shot repair identity from them. */
export function linkedReworkNotes(project: Project, plan: ReviewReworkPlan) {
  const shot = project.shots.find(item => item.id === plan.shotId);
  const mark = shot?.reviewMarks?.find(item => item.id === plan.markId);
  if (!shot || !mark || !plan.layerId || mark.target?.layerId !== plan.layerId || mark.occurrence ||
      plan.status !== 'ready' || plan.occurrence || plan.takeId || plan.suggestedCommand?.name !== 'effects.retime' ||
      !plan.cueId || plan.fromMs === undefined || plan.toMs === undefined ||
      plan.fromMs >= shot.durationMs || plan.toMs >= shot.durationMs || plan.fromMs === plan.toMs || !plan.deltaFrames) return [];
  return (project.arsenalNotes ?? []).filter(note => note.category === 'repair' &&
    note.version.shotId === shot.id && note.layerId === plan.layerId && note.timeMs === mark.timeMs &&
    !locationProblem(shot, note) && (note.repairHistory?.length ?? 0) < 16);
}

export function recordLinkedRework(project: Project, plan: ReviewReworkPlan, noteId: string, source: ArsenalNote['source']) {
  const found = linkedReworkNotes(project, plan).find(note => note.id === noteId);
  if (!found || plan.project.id !== project.id || stableReceiptJson(plan.project.arsenalNotes ?? []) !== stableReceiptJson(project.arsenalNotes ?? []))
    throw new Error('请选中此镜头同一批注图层、时点的修复场记；本次返工未采纳。');
  const beforeShot = project.shots.find(shot => shot.id === plan.shotId)!;
  const afterShot = plan.project.shots.find(shot => shot.id === plan.shotId);
  if (!afterShot || locationProblem(afterShot, found) || plan.toMs! >= afterShot.durationMs)
    throw new Error('修后定位失效；本次返工未采纳。');
  const before = captureShotInputs(project, beforeShot), after = captureShotInputs(plan.project, afterShot);
  if (!changedShotInputs(before, after).length) throw new Error('没有可记录的原生返工变化。');
  const attempt: NonNullable<ArsenalNote['repairHistory']>[number] = {
    id: crypto.randomUUID(), source, problem: found.text,
    solution: '按批注改时 ' + plan.fromMs + ' → ' + plan.toMs + ' ms（' + plan.deltaFrames + ' 帧）',
    outcome: 'unverified', noteVersionAtAttempt: found.version, before, after,
    nativeRework: { kind: 'source-cue-retime', markId: plan.markId, cueId: plan.cueId!, layerId: plan.layerId!,
      fromMs: plan.fromMs!, toMs: plan.toMs!, deltaFrames: plan.deltaFrames, fps: plan.fps,
      ...(plan.suggestedCommand?.name === 'effects.retime' && plan.suggestedCommand.audioPolicy && { audioPolicy: plan.suggestedCommand.audioPolicy }),
      pictureEvidence: 'locator-only' },
  };
  return { project: { ...plan.project, arsenalNotes: project.arsenalNotes!.map(note => note === found
    ? { ...found, repairHistory: [...found.repairHistory ?? [], attempt] } : note) }, attempt };
}

/** Preserve the exact old authored evidence. A same-ID current note, even if
 * rewritten, is never overwritten; absent locations are not resurrected. */
export function restoreArsenalNotes(project: Project, historical: readonly ArsenalNote[], selectedIds: readonly string[]) {
  const live = project.arsenalNotes ?? [];
  const additions: ArsenalNote[] = [];
  const value = [...new Set(selectedIds)].map(id => {
    const note = historical.find(item => item.id === id);
    const existing = live.find(item => item.id === id);
    if (!note) return { id, status: 'missing-source' } as const;
    if (existing) return { id, status: JSON.stringify(existing) === JSON.stringify(note) ? 'already-present' : 'conflict' } as const;
    const shot = project.shots.find(item => item.id === note.version.shotId);
    if (!shot || locationProblem(shot, note)) return { id, status: 'missing-location' } as const;
    additions.push(note);
    return { id, status: 'eligible' } as const;
  });
  return { project: additions.length ? { ...project, arsenalNotes: [...live, ...additions] } : project, value };
}

/** Compare only persisted note identities and authored inputs. This is not a
 * media audit, a new approval or authority to import shelf/series records. */
export function summarizeArsenalNoteTransfer(sealed: Project, current: Project) {
  const original = new Map((sealed.arsenalNotes ?? []).map(note => [note.id, note]));
  const present = new Map((current.arsenalNotes ?? []).map(note => [note.id, note]));
  let exactRetained = 0, changedLocally = 0, missingLocally = 0, localOnly = 0;
  for (const [id, note] of original) {
    const local = present.get(id);
    if (!local) missingLocally++;
    else if (stableReceiptJson(note) === stableReceiptJson(local)) exactRetained++;
    else changedLocally++;
  }
  for (const id of present.keys()) if (!original.has(id)) localOnly++;
  const shotIds = new Set([...present.values()].map(note => note.version.shotId));
  let matching = 0, review = 0;
  for (const shot of current.shots) {
    if (!shotIds.has(shot.id)) continue;
    for (const row of readArsenalNotes(current, shot)) {
      if (row.status === 'current') matching++;
      else if (row.status === 'review') review++;
    }
  }
  return { sealed: original.size, exactRetained, changedLocally, missingLocally, localOnly,
    current: matching, review, unavailableLocation: present.size - matching - review };
}
