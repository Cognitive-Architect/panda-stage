import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { DialogueService, migrateProject } from '../../src/domain';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { EditorShellSession } from '../../src/renderer/shell/EditorShell';
import { AutosaveShotUpdateRequestSchema, TrackResponseSchema } from '../../src/shared/recovery-api';
import example from '../../demo-project/project-v1.example.json';

it('retains acknowledged dialogue history, the dirty baseline and the physical owner across renderer replacement', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-reconnect-')));
  const alias = root + '-alias';
  const project = migrateProject(example);
  const main = new AutosaveService({ recoveryService: new RecoveryService() });
  const updateShots = vi.fn(async request => ({ ok: true as const,
    updateToken: main.updateShots(AutosaveShotUpdateRequestSchema.parse(request)) }));
  const update = vi.fn(async request => ({ ok: true as const, updateToken: await main.updateAndCheckpoint(request) }));
  function editor() {
    const store = new EditorProjectStore();
    const session = new EditorShellSession({ store, sessionApi: {
      open: vi.fn(async () => ({ ok: true as const, value: {
        projectRoot: root, projectFilePath: path.join(root, 'project.json'), project, openToken: randomUUID(),
        migrated: false, sourceVersion: project.schemaVersion,
      } })),
      trackOpened: async request => ({ ok: true, opened: { candidate: null, openInstanceId: request.openInstanceId,
        updateToken: main.trackOpened(root, project, request.openInstanceId, request.openToken) } }),
      openRecent: vi.fn(), stop: vi.fn(), track: vi.fn(), detect: vi.fn(), confirmSwitch: vi.fn(),
    }, autosaveApi: { update, updateShots, onError: vi.fn() }, recoveryApi: { restore: vi.fn(), ignore: vi.fn() },
    projectSaveApi: { save: vi.fn() } });
    return { store, session, sync: () => session.syncAutosave(store.getSnapshot()) };
  }
  function replace() {
    const target = editor();
    main.disconnectEditor();
    const lost = main.reconnectEditor();
    expect(() => main.reconnectEditor(randomUUID())).toThrow();
    const result = TrackResponseSchema.parse({ ok: true, reconnected: main.reconnectEditor() });
    if (!result.ok || !result.reconnected) throw Error('Missing session');
    expect(result.reconnected).toEqual(lost);
    target.session.reconnect(result.reconnected);
    main.reconnectEditor(result.reconnected.updateToken);
    expect(main.reconnectEditor()).toBeUndefined();
    return target;
  }
  try {
    await symlink(root, alias, 'junction');
    const first = editor();
    await first.session.switchProject(root);
    expect(main.reconnectEditor()).toBeUndefined();
    expect(() => main.trackOpened(alias, project, 2, randomUUID())).toThrow();
    const shot = project.shots[0]!;
    const change = (text: string) => first.store.editProject(current => new DialogueService({ ownsValidatedSnapshot: first.store.ownsValidatedSnapshot }).update(current, {
      shotId: shot.id, dialogueId: shot.dialogues[0]!.id, text,
    }), text);
    change('导演改稿');
    await first.sync();
    change('脚本改稿');
    await first.sync();
    expect(updateShots).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(main.borrowValidatedSnapshot(root)?.project.shots[0]!.dialogues[0]!.text).toBe('脚本改稿');
    const second = replace();
    expect(second.store.getSnapshot()).toMatchObject({ dirty: true, revision: 2 });
    expect(second.store.getProjectInstanceId()).toBe(first.store.getProjectInstanceId());
    expect(second.store.history.getSnapshot()).toMatchObject({ undoCount: 2, nextUndoLabel: '脚本改稿' });
    second.store.undo();
    await second.sync();
    expect(second.store.getSnapshot()?.project.shots[0]!.dialogues[0]!.text).toBe('导演改稿');
    const third = replace();
    expect(third.store.history.getSnapshot()).toMatchObject({ undoCount: 1, redoCount: 1 });
    third.store.undo();
    expect(third.store.getSnapshot()?.dirty).toBe(false);
    third.store.redo();
    third.store.redo();
    expect(third.store.getSnapshot()?.project.shots[0]!.dialogues[0]!.text).toBe('脚本改稿');
    expect(() => main.updateShots(updateShots.mock.calls[0]![0])).toThrow();
  } finally {
    await main.stop(root);
    await rm(alias, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
