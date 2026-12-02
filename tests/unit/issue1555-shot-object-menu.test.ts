import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject, ShotService } from '../../src/domain';
import { ShotManager } from '../../src/renderer/features/shots/ShotManager';
import {
  buildShotObjectCommands,
  hasRetainableShotAudio,
} from '../../src/renderer/features/shots/shotObjectCommands';
import {
  describeDurationInputError,
  formatDurationInput,
  isValidShotDuration,
  parseDurationInput,
} from '../../src/renderer/features/shots/shotObjectEditing';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

function handlers() {
  return {
    onEdit: vi.fn(),
    onDuplicate: vi.fn(),
    onDuplicateStructure: vi.fn(),
    onSaveTemplate: vi.fn(),
    onCreateFromTemplate: vi.fn(),
    onRemove: vi.fn(),
  };
}

function storeWithProject(): {
  editor: EditorProjectStore;
  shots: ShotStore;
  ids: string[];
} {
  const service = new ShotService();
  let project = migrateProject(exampleProject);
  project = service.create(project, { name: '镜头 B', durationMs: 1_000 });
  project = service.create(project, { name: '镜头 C', durationMs: 1_000 });
  const editor = new EditorProjectStore();
  editor.open('D:/issue1555/project.pandastage', project);
  const shots = new ShotStore(editor, service);
  const ids = editor.getSnapshot()!.project.shots.map((shot) => shot.id);
  return { editor, shots, ids };
}

describe('#1555 Shot object commands', () => {
  it('builds one ordered command set for every target and both entries', () => {
    const project = migrateProject(exampleProject);
    const shot = project.shots[0]!;
    const calls = handlers();
    const commands = buildShotObjectCommands(shot, calls);

    expect(commands.map((command) => command.id)).toEqual([
      'rename',
      'duration',
      'duplicate',
      'duplicate-structure',
      'save-template',
      'create-from-template',
      'delete',
    ]);
    expect(commands.find((command) => command.danger)?.id).toBe('delete');
    expect(commands.at(-1)?.id).toBe('delete');

    for (const command of commands) command.run();
    expect(calls.onEdit).toHaveBeenCalledWith('rename');
    expect(calls.onEdit).toHaveBeenCalledWith('duration');
    expect(calls.onDuplicate).toHaveBeenCalledOnce();
    expect(calls.onDuplicateStructure).toHaveBeenCalledWith(false);
    expect(calls.onSaveTemplate).toHaveBeenCalledOnce();
    expect(calls.onCreateFromTemplate).toHaveBeenCalledOnce();
    expect(calls.onRemove).toHaveBeenCalledOnce();
  });

  it('offers non-dialogue audio retention only for a target that carries it', () => {
    const project = migrateProject(exampleProject);
    const silent = buildShotObjectCommands(project.shots[0]!, handlers());
    expect(silent.some((command) => command.id === 'duplicate-structure-with-audio')).toBe(false);

    const withAudio = {
      ...project.shots[0]!,
      audioClips: [
        ...project.shots[0]!.audioClips,
        {
          ...project.shots[0]!.audioClips[0]!,
          id: 'e15550000-0000-4000-8000-000000000001',
          role: 'bgm' as const,
        },
      ],
    };
    expect(hasRetainableShotAudio(withAudio)).toBe(true);
    const calls = handlers();
    const commands = buildShotObjectCommands(withAudio, calls);
    expect(commands.map((command) => command.id)).toContain(
      'duplicate-structure-with-audio',
    );
    commands
      .find((command) => command.id === 'duplicate-structure-with-audio')!
      .run();
    expect(calls.onDuplicateStructure).toHaveBeenCalledWith(true);
  });

  it('feeds the same command array to the row more menu and the row context menu', () => {
    const item = source('src/renderer/features/shots/ShotListItem.tsx');
    const menu = source('src/renderer/features/shots/ShotObjectMenu.tsx');
    expect(item).toContain('<ShotObjectMenuTrigger commands={objectCommands}');
    expect(item).toContain('<ShotObjectContextMenu');
    expect(item).toContain('commands={objectCommands}');
    expect(menu.match(/commands=\{commands\}/gu)).toHaveLength(2);
  });

  it('renders one more entry per docked row without impersonating the selected strip', () => {
    const project = migrateProject(exampleProject);
    const markup = renderToStaticMarkup(
      createElement(ShotManager, {
        presentation: 'docked',
        hideHeading: true,
        snapshot: {
          project,
          projectRoot: 'D:\\issue1555',
          dirty: false,
          revision: 0,
        },
      }),
    );
    expect(markup.match(/data-testid="shot-quick-more"/gu)).toHaveLength(
      project.shots.length,
    );
    expect(markup.match(/data-shot-object-menu="true"/gu)).toHaveLength(
      project.shots.length,
    );
    expect(markup).not.toContain('data-testid="shot-selected-actions"');
  });

  it('keeps the landscape selected strip on its existing selected-only action surface', () => {
    const project = migrateProject(exampleProject);
    const markup = renderToStaticMarkup(
      createElement(ShotManager, {
        presentation: 'landscape',
        snapshot: {
          project,
          projectRoot: 'D:\\issue1555',
          dirty: false,
          revision: 0,
        },
      }),
    );
    expect(markup).toContain('data-testid="shot-selected-actions"');
    expect(markup).not.toContain('data-shot-object-menu');
  });
});

describe('#1555 Shot store selection policy', () => {
  it('keeps the current Shot for the docked list copy and still selects it for legacy callers', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[1]!);

    const preserved = shots.duplicate(ids[1]!, {}, 'preserve-current');
    expect(preserved.shots).toHaveLength(ids.length + 1);
    expect(preserved.shots[2]!.id).not.toBe(ids[1]);
    expect(shots.getCurrentShotId()).toBe(ids[1]);
    expect(preserved.shots[2]!.dialogues).toHaveLength(
      preserved.shots[1]!.dialogues.length,
    );

    shots.select(ids[0]!);
    const legacy = shots.duplicate(ids[0]!);
    expect(shots.getCurrentShotId()).toBe(legacy.shots[1]!.id);
    expect(editor.getSnapshot()!.project.shots).toHaveLength(ids.length + 2);
  });

  it('falls back to the next Shot when the current Shot is removed', () => {
    const { editor, shots, ids } = storeWithProject();
    expect(ids).toHaveLength(3);
    shots.select(ids[1]!);
    shots.remove(ids[1]!);
    expect(shots.getCurrentShotId()).toBe(ids[2]);
    expect(
      editor.getSnapshot()!.project.shots.some((shot) => shot.id === ids[1]),
    ).toBe(false);
  });

  it('falls back to the previous Shot when the removed current Shot was last', () => {
    const { shots, ids } = storeWithProject();
    shots.select(ids[2]!);
    shots.remove(ids[2]!);
    expect(shots.getCurrentShotId()).toBe(ids[1]);
  });

  it('keeps the editing Shot when another Shot is removed', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[2]!);
    shots.remove(ids[0]!);
    expect(shots.getCurrentShotId()).toBe(ids[2]);
    expect(editor.getSnapshot()!.project.shots.map((shot) => shot.id)).toEqual([
      ids[1],
      ids[2],
    ]);
  });

  it('falls back to no selection when the last Shot is removed', () => {
    const { editor, shots, ids } = storeWithProject();
    for (const id of ids) {
      shots.select(id);
      shots.remove(id);
    }
    expect(editor.getSnapshot()!.project.shots).toHaveLength(0);
    expect(shots.getCurrentShotId()).toBeNull();
  });

  it('does not move the selection when the formal removal is rejected', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[2]!);
    const revision = editor.getSnapshot()!.revision;
    expect(() =>
      shots.remove('e15550000-0000-4000-8000-0000000000ff'),
    ).toThrow();
    expect(shots.getCurrentShotId()).toBe(ids[2]);
    expect(editor.getSnapshot()!.revision).toBe(revision);
  });
});

describe('#1555 shared duration drafting', () => {
  it('keeps millisecond precision and the existing validation copy', () => {
    expect(formatDurationInput(3347)).toBe('3.347');
    expect(parseDurationInput('3.348')).toBe(3348);
    expect(isValidShotDuration(400)).toBe(false);
    expect(isValidShotDuration(500)).toBe(true);
    expect(describeDurationInputError('', false)).toBeNull();
    expect(describeDurationInputError('', true)).toBe('请输入时长。');
    expect(describeDurationInputError('0.4', true)).toBe('最短 0.5 秒。');
    expect(describeDurationInputError('3.347', true)).toBeNull();
  });
});
