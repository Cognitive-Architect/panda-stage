import { expect, it } from 'vitest';
import { searchEditorialStory } from '../../src/domain/selectors/editorialStoryLocator';
import { buildProject, IDS } from './domain/testProject';
import type { Project } from '../../src/domain/models/project';

const id = (n: number) => 'e0130000-0000-4000-8000-' + String(n).padStart(12, '0');
it('finds repeated dialogue in the actual edited order without falling back to the first appearance', () => {
  const base = buildProject();
  const shot = base.shots[0]!;
  const project = { ...base, shots: [{...shot, dialogues: [{ id: id(5), text: '同一句台词', startMs: 200, endMs: 500 }] }] } as unknown as Project;
  const sequence = { id: id(1), name: '两次出镜', occurrences: [
    { id: id(2), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 600 },
    { id: id(3), shotId: IDS.shot, sourceInMs: 100, sourceOutMs: 600 },
    { id: id(4), shotId: IDS.shot, sourceInMs: 500, sourceOutMs: 600 },
  ] };
  const edited = { ...project, editorialSequences: [sequence] };
  const results = searchEditorialStory({...edited, activeEditorialSequenceId: sequence.id}, '同一句');
  expect(results.map(row => [row.occurrenceId, row.outputTimeMs, row.eventId])).toEqual([[id(2),200,id(5)],[id(3),700,id(5)]]);
});

import { ProjectSchema } from '../../src/domain';
import { directorReverseGroups, prepareDirectorReview, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { directorReceiptMatchesContent } from '../../src/shared/director-receipt-content';

it('finds persisted receipt content and restores only independent sound, preserving later hand edits', () => {
  const base = buildProject();
  const assetId = id(10), clipId = id(11);
  const before = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, kind: 'audio', name: '门响', relativePath: 'assets/door.wav', mimeType: 'audio/wav', durationMs: 1000,
  }], shots: [{ ...base.shots[0]!, audioClips: [{ id: clipId, name: '门响', role: 'sfx', assetId, startMs: 100, endMs: 800, offsetMs: 0, volume: 0.8 }] }] });
  const adopted = structuredClone(before);
  adopted.shots[0]!.audioClips[0]!.volume = 0.5;
  adopted.shots[0]!.layers[0]!.x += 15;
  const receipt = JSON.parse(JSON.stringify(prepareDirectorReview(before, adopted, [IDS.shot], '剧情第二次门响')));
  expect(directorReceiptMatchesContent(receipt, '第二次门响')).toBe(true);
  expect(directorReceiptMatchesContent(receipt, clipId)).toBe(false);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
  reopened.shots[0]!.layers[0]!.x += 22;
  expect(directorReverseGroups(receipt)).toContainEqual({ shotId: IDS.shot, kind: 'sound' });
  const restored = reverseDirectorReview(reopened, receipt, [{shotId: IDS.shot, kind: 'sound'}]);
  expect(restored.conflicts).toEqual([]);
  expect(restored.project.shots[0]!.audioClips[0]!.volume).toBe(0.8);
  expect(restored.project.shots[0]!.layers).toEqual(reopened.shots[0]!.layers);
});

it('refuses generic sound restoration if the same live Take has multiple editorial appearances', () => {
  const base = buildProject(), assetId = id(21), clipId = id(22);
  const before = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, kind: 'audio', name: '门响', relativePath: 'assets/door.wav', mimeType: 'audio/wav', durationMs: 1000,
  }], shots: [{ ...base.shots[0]!, audioClips: [{ id: clipId, name: '门响', role: 'sfx', assetId, startMs: 100, endMs: 800, offsetMs: 0, volume: 0.8 }] }] });
  const adopted = structuredClone(before);
  adopted.shots[0]!.audioClips[0]!.volume = 0.5;
  const receipt = prepareDirectorReview(before, adopted, [IDS.shot], '旧音量');
  const repeated = ProjectSchema.parse({ ...adopted, activeEditorialSequenceId: id(23), editorialSequences: [{ id: id(23), name: '重复',
    occurrences: [id(24),id(25)].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }] });
  const restored = reverseDirectorReview(repeated, receipt, [{shotId: IDS.shot, kind: 'sound'}]);
  expect(restored.project).toBe(repeated);
  expect(restored.conflicts.length).toBeGreaterThan(0);
  expect(restored.project.shots[0]!.audioClips[0]!.volume).toBe(0.5);
});
