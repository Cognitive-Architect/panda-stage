import { ArsenalNoteEditSchema, type ArsenalNote, type ArsenalNoteEdit } from '../models/arsenalNote';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { captureShotInputs, changedShotInputs } from './ShotFinalService';

function locationProblem(shot: Shot, note: Pick<ArsenalNote, 'timeMs' | 'layerId'>) {
  if (note.timeMs >= shot.durationMs) return 'outside-shot';
  if (note.layerId && !shot.layers.some(layer => layer.id === note.layerId)) return 'missing-layer';
  return null;
}

export function readArsenalNotes(project: Project, shot: Shot) {
  const notes = project.arsenalNotes?.filter(note => note.version.shotId === shot.id);
  if (!notes?.length) return [];
  const live = captureShotInputs(project, shot);
  return notes.map(({ version, ...note }) => {
    const changed = changedShotInputs(version, live);
    const status = locationProblem(shot, note) ?? (changed.length ? 'review' : 'current');
    return { kind: 'note', ...note, status, changed } as const;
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
  if (edit.kind === 'revise') {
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
    note = { id, text, category, timeMs, ...(layerId && { layerId }), source: found?.source ?? source, version };
  }
  return { project: { ...project, arsenalNotes: found ? notes.map(row => row.id === id ? note : row) : [...notes, note] }, value: id };
}
