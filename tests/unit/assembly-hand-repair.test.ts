import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { planAssemblyHandRepair } from '../../src/domain/services/AssemblyHandRepairService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { assemblyHandRepairFixture as setup } from '../helpers/assemblyHandRepairFixture';

it('replaces an exact bounded stand-in key and preserves native handoff, sound, unrelated authored keys and Undo', () => {
  const { project, guard, shotId } = setup();
  const result = planAssemblyHandRepair(project, guard);
  expect(result.samples.map(row => row.state)).toEqual(['actor-parent', 'actor-parent', 'unparented']);
  expect(result.samples[1]).toMatchObject({ beforeHand: guard.originalAssetId, afterHand: guard.replacementAssetId });
  expect(result.authoredHandoffs).toHaveLength(1);
  expect(result.contactVerified).toBe(false);
  expect(result.project.characters).toEqual(project.characters);
  const before = project.shots.find(row => row.id === shotId)!;
  const after = result.project.shots.find(row => row.id === shotId)!;
  expect(after.layers).toEqual(before.layers);
  expect(after.dialogues).toEqual(before.dialogues);
  expect(after.timelineEvents.filter(row => row.id !== guard.attachmentEventId)).toEqual(before.timelineEvents.filter(row => row.id !== guard.attachmentEventId));
  const store = new EditorProjectStore();
  store.open('/tmp/stand-in.pandastage', project);
  store.editProject(() => result.project, '正式手势');
  expect(store.history.getSnapshot().undoCount).toBe(1);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project.shots).toEqual(project.shots);
  expect(store.redo()).toBe(true);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(store.getSnapshot()!.project)));
  expect(JSON.stringify(reopened.shots)).toBe(JSON.stringify(result.project.shots));
});

it('rejects revoked permission, changed original key and range escaping the recorded stand-in', () => {
  const { project, guard } = setup();
  expect(() => planAssemblyHandRepair(project, { ...guard, attachmentEventId: randomUUID() })).toThrow('原借手');
  const restricted = recordPartSourceEvidence(project, guard.replacementAssetId, guard.replacementSha256,
    { use: 'project-use', decision: 'restricted', basis: '许可已撤回' });
  expect(() => planAssemblyHandRepair(restricted, guard)).toThrow('使用许可');
  expect(() => planAssemblyHandRepair(project, { ...guard, selection: { ...guard.selection, endMs: frameTimeMs(8) } })).toThrow('场记以外');
});
