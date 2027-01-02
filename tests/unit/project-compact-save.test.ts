import { RecoveryService } from '../../src/main/services/RecoveryService';
import { expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import { buildProject, IDS } from './domain/testProject';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { ProjectSnapshotEncoder } from '../../src/main/services/project-snapshot-encoder';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { AutosaveShotUpdateRequestSchema } from '../../src/shared/recovery-api';
import { buildAutosaveShotUpdate } from '../../src/renderer/features/recovery/buildAutosaveShotUpdate';

it('retains individual asset records across catalog additions without mixing old and compact formats', () => {
  const encoder = new ProjectSnapshotEncoder();
  const project = buildProject();
  const manifest = { ...project, structureFiles: { version: 1, dependencies: [] } };
  expect(encoder.encode(project)).toBe(JSON.stringify(project, null, 2) + '\n');
  expect(encoder.encode(manifest)).toBe(JSON.stringify(manifest) + '\n');
  const next = { ...manifest, assets: manifest.assets.map((asset, i) => i ? asset : { ...asset, name: '新版' }) };
  expect(encoder.encode(next)).toBe(JSON.stringify(next) + '\n');
  expect(encoder.encode(project)).toBe(JSON.stringify(project, null, 2) + '\n');
});

it('sends only changed dialogue records, preserving the trusted layers and rejecting invalid references', () => {
  const project = new DialogueService().create(buildProject(), {
    shotId: IDS.shot, characterId: IDS.character, text: '原句', pointTimeMs: 200,
  });
  const service = new AutosaveService({ recoveryService: new RecoveryService() });
  const base = { projectRoot: tmpdir(), project, revision: 0, dirty: false, openInstanceId: 11 };
  service.track(base);
  try {
    const token = service.update(base);
    const previous = service.borrowProjectForCanvas(base.projectRoot)!;
    const edited = { ...project, shots: project.shots.map((shot, i) => i ? shot : { ...shot,
      dialogues: shot.dialogues.map(line => ({ ...line, text: '改句' })) }) };
    const patch = AutosaveShotUpdateRequestSchema.parse(buildAutosaveShotUpdate({ snapshot: base, instanceId: 11, token },
      { ...base, revision: 1, dirty: true, project: edited }, 11));
    const dialogues = edited.shots[0]!.dialogues;
    expect(patch.replacements).toEqual([{ index: 0, shotId: IDS.shot, dialogues }]);
    expect(() => service.updateShots({ ...patch, replacements: [{ index: 0, shotId: IDS.shot,
      dialogues: [{ ...dialogues[0]!, characterId: crypto.randomUUID() }] }] })).toThrow();
    service.updateShots(patch);
    const result = service.borrowProjectForCanvas(base.projectRoot)!;
    expect(result).toEqual(edited);
    expect(result.shots[0]!.layers).toBe(previous.shots[0]!.layers);
  } finally { service.stopAll(); }
});
