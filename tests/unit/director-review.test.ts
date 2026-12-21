import { afterEach, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editReviewMarks, reviewPosition } from '../../src/domain/services/ReviewMarkService';
import { queryDesktopProject } from '../../src/renderer/shell/desktopAutomationQuery';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

const drawing = { action: 'add' as const, timeMs: 125, layerId: IDS.layerAsset, tool: 'ellipse' as const,
  points: [{ x: 420, y: 480 }, { x: 560, y: 670 }] };
afterEach(() => editorProjectStore.clear());

it('recalls the original landing after an artist moves the prop and never adopts a lookalike', () => {
  const original = buildProject();
  const annotated = editReviewMarks(original, IDS.shot, drawing);
  const shot = annotated.shots[0]!;
  const mark = shot.reviewMarks![0]!;
  expect(mark.target).toMatchObject({ layerId: IDS.layerAsset, position: { x: 500, y: 600 } });
  expect(original.shots[0]!.reviewMarks).toBeUndefined();
  const after = ProjectSchema.parse(JSON.parse(JSON.stringify(annotated)));
  const bag = after.shots[0]!.layers.find(l => l.id === IDS.layerAsset)!;
  bag.x += 36;
  bag.name = '改过的麻袋';
  const current = editReviewMarks(after, IDS.shot, { action: 'text', id: mark.id, text: '  别动落点  ' });
  editorProjectStore.open('D:/example/test.pandastage', current);
  const target = { kind: 'review-marks' as const, shotId: IDS.shot, fromMs: 125, toMs: 167 };
  DesktopAutomationSocketCommandSchema.parse({ name: 'query', target });
  expect(queryDesktopProject(crypto.randomUUID(), target)).toMatchObject({ ok: true, data: {
    total: 1, items: [{ text: '别动落点', frame: 3, points: drawing.points, current: { x: 536, y: 600 }, moved: true }],
  } });
  expect(queryDesktopProject(crypto.randomUUID(), { ...target, fromMs: 167, toMs: 240 })).toMatchObject({ data: { total: 0 } });
  bag.id = crypto.randomUUID();
  bag.name = mark.target!.name;
  expect(reviewPosition(after, after.shots[0]!, mark)).toMatchObject({ current: null, status: 'missing' });
  const cleaned = editReviewMarks(current, IDS.shot, { action: 'remove', id: mark.id });
  expect(cleaned.shots[0]!.reviewMarks).toBeUndefined();
  editorProjectStore.updateProject(cleaned, '移除批注');
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.reviewMarks![0]!.text).toBe('别动落点');
});

it('attaches a range without moving its reference frame and ignores a click or stale edit', () => {
  const project = buildProject();
  expect(editReviewMarks(project, IDS.shot, { ...drawing, points: [drawing.points[0]!, drawing.points[0]!] })).toBe(project);
  const marked = editReviewMarks(project, IDS.shot, { ...drawing, tool: 'arrow', range: { startMs: 0, endMs: 500 } });
  const mark = marked.shots[0]!.reviewMarks![0]!;
  expect(mark).toMatchObject({ timeMs: 125, range: { startMs: 0, endMs: 500 } });
  expect(editReviewMarks(marked, IDS.shot, { action: 'remove', id: crypto.randomUUID() })).toBe(marked);
  expect(editReviewMarks(marked, IDS.shot, { action: 'text', id: mark.id, text: ' ' })).toBe(marked);
});
