import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, type Project } from '../../../src/domain';
import {
  applyRehearsalChanges, matchesRehearsalChangeScope, rehearsalChanges, retimeRehearsalChanges,
} from '../../../src/domain/services/RehearsalChanges';
import { EditorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './testProject';

const EVENT = '90000000-0000-4000-8000-000000000001';
const NEW_EVENT = '90000000-0000-4000-8000-000000000002';
const OTHER_EVENT = '90000000-0000-4000-8000-000000000003';

function scene() {
  const project = buildProject();
  const shot = project.shots[0]!;
  const layer = shot.layers.find(layer => layer.id === IDS.layerChar)!;
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX', keys: [
    { timeMs: 0, value: 0, interpolationToNext: 'linear' },
    { timeMs: 500, value: 10, interpolationToNext: 'ease-in', curveToNext: { bezier: { x1: 0.1, y1: 0.2, x2: 0.8, y2: 0.9 } } },
    { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
  ] }] };
  shot.timelineEvents = [
    { id: EVENT, layerId: IDS.layerChar, type: 'move', startMs: 333, endMs: 900, from: { x: 0, y: 0 }, to: { x: 50, y: 0 }, easing: 'linear' },
    { id: OTHER_EVENT, layerId: IDS.layerAsset, type: 'move', startMs: 375, endMs: 800, from: { x: 0, y: 0 }, to: { x: 90, y: 0 }, easing: 'linear' },
  ];
  return ProjectSchema.parse(project);
}
const track = (project: Project) => project.shots[0]!.layers.find(row => row.id === IDS.layerChar)!.shotMotion!.tracks[0]!;

it('filters per stable Event and authored Key, including crossing intervals but not untimed fields or other layers', () => {
  const base = scene();
  const candidate = structuredClone(base);
  const shot = candidate.shots[0]!;
  shot.name = '不在时间选择里';
  for (const event of shot.timelineEvents) if (event.type === 'move') event.to.x++;
  shot.timelineEvents.push({ id: NEW_EVENT, layerId: IDS.layerChar, type: 'move', startMs: 400, endMs: 600,
    from: { x: 0, y: 0 }, to: { x: 99, y: 0 }, easing: 'linear' });
  track(candidate).keys[1]!.value = 40;
  track(candidate).keys[2]!.value = 80;
  const options = { shotIds: [IDS.shot], timeRange: { startMs: 450, endMs: 650 } };
  const changes = rehearsalChanges(base, candidate, [IDS.shot]);
  const timed = changes.filter(change => matchesRehearsalChangeScope(change, options, { base, candidate }));
  expect(timed).toHaveLength(4);
  const related = timed.filter(change => matchesRehearsalChangeScope(change, { ...options, layerIds: [IDS.layerChar] }, { base, candidate }));
  expect(related).toHaveLength(3);
  expect(related.map(row => row.path[3])).toEqual(expect.arrayContaining([{ id: EVENT }, { id: NEW_EVENT }, { id: IDS.layerChar }]));
  expect(related.find(row => row.path.some(piece => 'timeMs' in piece))?.path).toContainEqual({ timeMs: 500 });
});

it('places selected existing Event edits and Key samples at transformed times, retaining curve, original base and formal Undo/Redo', () => {
  const base = scene();
  const candidate = structuredClone(base);
  const event = candidate.shots[0]!.timelineEvents[0]!;
  if (event.type !== 'move') throw new Error('Expected move');
  event.startMs = 400;
  event.endMs = 800;
  event.to.x = 61;
  track(candidate).keys[1]!.value = 70;
  const changes = rehearsalChanges(base, candidate, [IDS.shot]);
  const transformed = retimeRehearsalChanges(changes, { anchorMs: 500, scale: 0.5, offsetMs: 250 }, { base, candidate });
  expect(transformed.conflicts).toEqual([]);
  const final = applyRehearsalChanges(base, transformed.changes);
  expect(final.conflicts).toEqual([]);
  const editor = new EditorProjectStore();
  editor.open('timing.pandastage', base);
  editor.editProject(() => final.project, '组合排练');
  const committed = editor.getSnapshot()!.project;
  expect(committed.shots[0]!.timelineEvents.find(row => row.id === EVENT)).toMatchObject({ startMs: 700, endMs: 900, to: { x: 61 } });
  expect(track(committed).keys.find(key => key.timeMs === 500)).toMatchObject({ value: 10 });
  expect(track(committed).keys.find(key => key.timeMs === 750)).toMatchObject({
    value: 70, interpolationToNext: 'ease-in', curveToNext: { bezier: { x1: 0.1, y1: 0.2, x2: 0.8, y2: 0.9 } },
  });
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(base);
  expect(editor.redo()).toBe(true);
  expect(editor.getSnapshot()!.project).toEqual(committed);

  const collision = retimeRehearsalChanges(changes, { offsetMs: 500 }, { base, candidate });
  expect(collision.conflicts).toEqual([expect.arrayContaining([{ timeMs: 1000 }])]);
  expect(collision.changes).toHaveLength(1);
  expect(applyRehearsalChanges(base, collision.changes).project.shots[0]!.timelineEvents.find(row => row.id === EVENT))
    .toMatchObject({ startMs: 900, endMs: 1300 });
});

it('checks the live owner lock and same-frame switches even for new Event IDs', () => {
  const base = scene(), candidate = structuredClone(base);
  const flip = { id: NEW_EVENT, layerId: IDS.layerChar, type: 'flip' as const, axis: 'horizontal' as const,
    startMs: 500, endMs: 500, flipped: true };
  candidate.shots[0]!.timelineEvents.push(flip);
  const changes = rehearsalChanges(base, candidate, [IDS.shot]);
  const layer = base.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  layer.locked = true;
  expect(applyRehearsalChanges(base, changes).conflicts).toHaveLength(1);
  const unlocked = structuredClone(base);
  unlocked.shots[0]!.layers.find(row => row.id === IDS.layerChar)!.locked = false;
  expect(applyRehearsalChanges(base, rehearsalChanges(base, unlocked, [IDS.shot])).project).toEqual(unlocked);
  layer.locked = false;
  base.shots[0]!.timelineEvents.push({ ...flip, id: crypto.randomUUID(), flipped: false });
  expect(applyRehearsalChanges(base, changes).conflicts).toHaveLength(1);
});

it('keeps a separate subtitle window aligned and prevents orphaning bound audio', () => {
  const base = scene();
  base.shots[0]!.dialogues.push({ id: NEW_EVENT, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
    startMs: 500, endMs: 1000, text: '试演', subtitleStyleId: IDS.subtitle, subtitleWindow: { startMs: 450, endMs: 1100 } });
  const retime = () => {
    const candidate = structuredClone(base);
    candidate.shots[0]!.dialogues[0]!.text = '改词';
    return retimeRehearsalChanges(rehearsalChanges(base, candidate, [IDS.shot]), { offsetMs: 250 }, { base, candidate });
  };
  expect(applyRehearsalChanges(base, retime().changes).project.shots[0]!.dialogues[0]).toMatchObject({
    startMs: 750, endMs: 1250, subtitleWindow: { startMs: 700, endMs: 1350 },
  });
  base.shots[0]!.dialogues[0]!.audioClipId = crypto.randomUUID();
  expect(retime().conflicts).toHaveLength(1);
});

it.each([true, false])('moves the selected dialogue with its voice (shared clip: %s)', shared => {
  const initial = scene();
  const service = new DialogueService();
  initial.assets.push({ id: NEW_EVENT, kind: 'audio', name: '对白', relativePath: 'assets/对白.wav',
    mimeType: 'audio/wav', sha256: 'a'.repeat(64), durationMs: 1000 });
  const dialogueId = crypto.randomUUID();
  initial.shots[0]!.dialogues.push({ id: dialogueId, characterId: IDS.character, voiceProfileId: IDS.voiceProfile,
    startMs: 500, endMs: 1500, text: '试演', subtitleStyleId: IDS.subtitle });
  const base = service.bindAudio(initial, { shotId: IDS.shot, dialogueId, assetId: NEW_EVENT });
  const original = base.shots[0]!.dialogues[0]!;
  if (shared) base.shots[0]!.dialogues.push({ ...original, id: crypto.randomUUID(), text: '借用' });
  const candidate = structuredClone(base);
  candidate.shots[0]!.dialogues[0]!.text = '新词';
  const changes = rehearsalChanges(base, candidate, [IDS.shot]);
  const result = retimeRehearsalChanges(changes, { offsetMs: 250 }, { base, candidate });
  expect(result.conflicts).toEqual([]);
  const applied = applyRehearsalChanges(base, result.changes);
  expect(applied.conflicts).toEqual([]);
  const shot = ProjectSchema.parse(applied.project).shots[0]!;
  expect(shot.dialogues[0]).toMatchObject({ startMs: 750, text: '新词' });
  expect(shot.audioClips.find(clip => clip.id === shot.dialogues[0]!.audioClipId)).toMatchObject({ startMs: 750, endMs: 1750 });
  if (shared) expect(shot.audioClips.find(clip => clip.id === original.audioClipId)).toMatchObject({ startMs: 500 });
  expect(retimeRehearsalChanges(changes, { scale: 1.2 }, { base, candidate }).conflicts).toHaveLength(1);
});
