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
import { ShotInlineCreateRow } from '../../src/renderer/features/shots/ShotInlineCreateRow';
import {
  describeDurationInputError,
  formatDurationInput,
  formatLosslessShotDuration,
  isShotInlineEditDirty,
  isValidShotDuration,
  parseDurationInput,
  parseStrictShotDurationMs,
  reconcileShotInlineEditWithFormalValue,
  validateShotSessionCommit,
} from '../../src/renderer/features/shots/shotObjectEditing';
import { shouldDeleteSelectedLayer } from '../../src/renderer/features/properties/LayerOrderControls';
import { isImeComposingEvent } from '../../src/renderer/ui/keyboard';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

function handlers(onEditResult = true) {
  return {
    onEdit: vi.fn(() => onEditResult),
    onDuplicate: vi.fn(),
    onDuplicateStructure: vi.fn(),
    onSaveTemplate: vi.fn(),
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
      'delete',
    ]);
    expect(commands.find((command) => command.danger)?.id).toBe('delete');
    expect(commands.at(-1)?.id).toBe('delete');
    expect(
      commands
        .filter((command) => command.transfersFocus)
        .map((command) => command.id),
    ).toEqual(['rename', 'duration']);

    for (const command of commands) command.run();
    expect(calls.onEdit).toHaveBeenCalledWith('rename');
    expect(calls.onEdit).toHaveBeenCalledWith('duration');
    expect(calls.onDuplicate).toHaveBeenCalledOnce();
    expect(calls.onDuplicateStructure).toHaveBeenCalledWith(false);
    expect(calls.onSaveTemplate).toHaveBeenCalledOnce();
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
    expect(menu).not.toContain('querySelector(\'[data-shot-inline-editor="true"]\')');
    expect(item).not.toContain('setTimeout');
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

  it('falls back to the next Shot when the current Shot is removed without emitting intermediate shots', () => {
    const { editor, shots, ids } = storeWithProject();
    expect(ids).toHaveLength(3);
    shots.select(ids[1]!);

    const observed: Array<string | null> = [];
    const unsubscribe = shots.subscribe(() => {
      observed.push(shots.getCurrentShotId());
    });
    try {
      shots.remove(ids[1]!);
    } finally {
      unsubscribe();
    }

    expect(observed).toEqual([ids[2]]);
    expect(shots.getCurrentShotId()).toBe(ids[2]);
    expect(
      editor.getSnapshot()!.project.shots.some((shot) => shot.id === ids[1]),
    ).toBe(false);
  });

  it('falls back to the previous Shot when the removed current Shot was last in one notification', () => {
    const { shots, ids } = storeWithProject();
    shots.select(ids[2]!);
    const observed: Array<string | null> = [];
    const unsubscribe = shots.subscribe(() => {
      observed.push(shots.getCurrentShotId());
    });
    try {
      shots.remove(ids[2]!);
    } finally {
      unsubscribe();
    }
    expect(observed).toEqual([ids[1]]);
    expect(shots.getCurrentShotId()).toBe(ids[1]);
  });

  it('keeps the editing Shot when another Shot is removed with zero selection notifications', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[2]!);
    const observed: Array<string | null> = [];
    const unsubscribe = shots.subscribe(() => {
      observed.push(shots.getCurrentShotId());
    });
    try {
      shots.remove(ids[0]!);
    } finally {
      unsubscribe();
    }
    expect(observed).toEqual([]);
    expect(shots.getCurrentShotId()).toBe(ids[2]);
    expect(editor.getSnapshot()!.project.shots.map((shot) => shot.id)).toEqual([
      ids[1],
      ids[2],
    ]);
  });

  it('falls back to no selection when the last Shot is removed in one notification', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[0]!);
    shots.remove(ids[2]!);
    shots.remove(ids[1]!);
    const observed: Array<string | null> = [];
    const unsubscribe = shots.subscribe(() => {
      observed.push(shots.getCurrentShotId());
    });
    try {
      shots.remove(ids[0]!);
    } finally {
      unsubscribe();
    }
    expect(observed).toEqual([null]);
    expect(editor.getSnapshot()!.project.shots).toHaveLength(0);
    expect(shots.getCurrentShotId()).toBeNull();
  });

  it('does not move the selection when domain removal is rejected', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[2]!);
    const revision = editor.getSnapshot()!.revision;
    const observed: Array<string | null> = [];
    const unsubscribe = shots.subscribe(() => {
      observed.push(shots.getCurrentShotId());
    });
    try {
      expect(() =>
        shots.remove('e15550000-0000-4000-8000-0000000000ff'),
      ).toThrow();
    } finally {
      unsubscribe();
    }
    expect(observed).toEqual([]);
    expect(shots.getCurrentShotId()).toBe(ids[2]);
    expect(editor.getSnapshot()!.revision).toBe(revision);
  });

  it('does not move selection or leak fallback state when EditorProjectStore rejects updateProject under an operation lease', () => {
    const { editor, shots, ids } = storeWithProject();
    shots.select(ids[1]!);
    const snapshot = editor.getSnapshot()!;
    const openInstanceId = editor.getProjectInstanceId()!;
    const lease = editor.acquireProjectOperationLease({
      projectRoot: snapshot.projectRoot,
      projectId: snapshot.project.id,
      revision: snapshot.revision,
      openInstanceId,
    });

    const rejectedObserved: Array<string | null> = [];
    const unsubRejected = shots.subscribe(() => {
      rejectedObserved.push(shots.getCurrentShotId());
    });
    try {
      expect(() => shots.remove(ids[1]!)).toThrow(/busy/iu);
    } finally {
      unsubRejected();
    }
    expect(rejectedObserved).toEqual([]);
    expect(shots.getCurrentShotId()).toBe(ids[1]);
    expect(editor.getSnapshot()!.revision).toBe(snapshot.revision);

    editor.releaseProjectOperationLease(lease);
    const afterReleaseObserved: Array<string | null> = [];
    const unsubAfter = shots.subscribe(() => {
      afterReleaseObserved.push(shots.getCurrentShotId());
    });
    try {
      shots.remove(ids[1]!);
    } finally {
      unsubAfter();
    }
    expect(afterReleaseObserved).toEqual([ids[2]]);
    expect(shots.getCurrentShotId()).toBe(ids[2]);
  });
});

describe('#1556 docked template toolbar and session commit guards', () => {
  it('exposes the docked template creation entry even when the project has zero shots', () => {
    const emptyProject = { ...migrateProject(exampleProject), shots: [] };
    const markup = renderToStaticMarkup(
      createElement(ResourceActivityDock, {
        activeActivity: 'shots',
        docked: true,
        drawerOpen: true,
        snapshot: {
          project: emptyProject,
          projectRoot: 'D:\\issue1556-empty',
          dirty: false,
          revision: 0,
        },
      }),
    );
    expect(markup).toContain('data-testid="resource-shot-from-template"');
    expect(markup).toContain('data-testid="resource-primary-action"');
    expect(markup).toContain('data-testid="resource-shot-auto-scene"');
    expect(markup).toContain('data-testid="shot-list-empty"');
    expect(markup).toContain('暂无镜头，点击 + 新建');
    expect(markup).not.toContain('还没有镜头');
  });

  it('rejects stale template and object-edit commits across same-path reopen, instance change, and target removal', () => {
    const { editor, shots, ids } = storeWithProject();
    const initialSnapshot = editor.getSnapshot()!;
    const firstInstanceId = editor.getProjectInstanceId()!;
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: ids[1]!,
      }),
    ).toBeNull();
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: null,
      }),
    ).toBeNull();

    // Deleting target B rejects a B-bound save/edit session, while a create session still matches instance.
    shots.remove(ids[1]!);
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: ids[1]!,
      }),
    ).toContain('不在当前项目中');
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: null,
      }),
    ).toBeNull();

    // Reopening the exact same path with the exact same Shot IDs mints a new projectInstanceId.
    editor.open(initialSnapshot.projectRoot, initialSnapshot.project);
    expect(editor.getProjectInstanceId()).not.toBe(firstInstanceId);
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: ids[1]!,
      }),
    ).toContain('重新打开');
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: null,
      }),
    ).toContain('重新打开');

    // Closing the project rejects any pending session commit.
    editor.clear();
    expect(
      validateShotSessionCommit(editor, {
        projectInstanceId: firstInstanceId,
        shotId: null,
      }),
    ).toContain('重新打开');
  });
});

describe('#1555/#1557 Q25 strict duration drafting, IME, and conflict guards', () => {
  it('keeps millisecond precision and lossless display without silent rounding', () => {
    expect(formatDurationInput(3347)).toBe('3.347');
    expect(formatLosslessShotDuration(3347)).toBe('3.347s');
    expect(formatLosslessShotDuration(3000)).toBe('3s');
    expect(formatLosslessShotDuration(3500)).toBe('3.5s');
    expect(formatLosslessShotDuration(3340)).toBe('3.34s');
    expect(parseDurationInput('3.348')).toBe(3348);
    expect(isValidShotDuration(400)).toBe(false);
    expect(isValidShotDuration(500)).toBe(true);
    expect(describeDurationInputError('', false)).toBeNull();
    expect(describeDurationInputError('', true)).toBe('请输入时长。');
    expect(describeDurationInputError('0.4', true)).toBe('最短 0.5 秒。');
    expect(describeDurationInputError('3.347', true)).toBeNull();

    // Strict Q25 rejections: no silent rounding, truncation, or clamping.
    expect(parseStrictShotDurationMs('3.347')).toEqual({ ok: true, durationMs: 3347 });
    expect(parseStrictShotDurationMs('3.348')).toEqual({ ok: true, durationMs: 3348 });
    expect(parseStrictShotDurationMs('0.500')).toEqual({ ok: true, durationMs: 500 });
    expect(parseStrictShotDurationMs('0.499')).toMatchObject({ ok: false, reason: 'min' });
    expect(parseStrictShotDurationMs('3.3474')).toMatchObject({ ok: false, reason: 'precision' });
    expect(parseStrictShotDurationMs('3.3479')).toMatchObject({ ok: false, reason: 'precision' });
    expect(parseStrictShotDurationMs('1e3')).toMatchObject({ ok: false, reason: 'format' });
    expect(parseStrictShotDurationMs('NaN')).toMatchObject({ ok: false, reason: 'format' });
    expect(parseStrictShotDurationMs('Infinity')).toMatchObject({ ok: false, reason: 'format' });
    expect(parseStrictShotDurationMs('-2')).toMatchObject({ ok: false, reason: 'format' });
    expect(parseStrictShotDurationMs('   ')).toMatchObject({ ok: false, reason: 'empty' });
    expect(parseStrictShotDurationMs('9007199254741')).toMatchObject({ ok: false, reason: 'overflow' });
  });

  it('detects active IME composition via isComposing and legacy keyCode 229', () => {
    expect(isImeComposingEvent({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposingEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposingEvent({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
    expect(isImeComposingEvent({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
    expect(isImeComposingEvent({ isComposing: false, keyCode: 13 })).toBe(false);
  });

  it('renders docked rows without nested buttons and renders the inline create row with presets', () => {
    const project = migrateProject(exampleProject);
    const dockedMarkup = renderToStaticMarkup(
      createElement(ShotManager, {
        presentation: 'docked',
        hideHeading: true,
        snapshot: {
          project,
          projectRoot: 'D:\\issue1557',
          dirty: false,
          revision: 0,
        },
      }),
    );
    expect(dockedMarkup).toContain('data-shot-list-keyboard-scope="true"');
    expect(dockedMarkup).toContain('data-testid="shot-inline-name-trigger"');
    expect(dockedMarkup).toContain('data-testid="shot-inline-duration-trigger"');
    expect(dockedMarkup).not.toMatch(/<button[^>]*class="shot-list-item-main"/u);

    const createMarkup = renderToStaticMarkup(
      createElement(ShotInlineCreateRow, {
        focusNonce: 1,
        onCancel: vi.fn(),
        onCreate: vi.fn(() => null),
        suggestedName: '镜头 4',
      }),
    );
    expect(createMarkup).toContain('data-testid="shot-inline-create-row"');
    expect(createMarkup).toContain('value="镜头 4"');
    expect(createMarkup).toContain('data-testid="shot-inline-create-preset-1"');
    expect(createMarkup).toContain('data-testid="shot-inline-create-preset-3"');
    expect(createMarkup).toContain('data-testid="shot-inline-create-preset-5"');
    expect(createMarkup).toContain('data-testid="shot-inline-create-preset-10"');
  });

  it('prevents LayerOrderControls from deleting a selected canvas layer when Delete originates in the docked shot list', () => {
    const shotRowTarget = {
      closest: (selector: string) =>
        selector.includes('data-shot-list-keyboard-scope') ? ({} as Element) : null,
    };
    const originalElement = globalThis.Element;
    // Simulate a DOM Element target inside the docked shot list keyboard scope.
    class FakeElement {
      closest(selector: string) {
        return shotRowTarget.closest(selector);
      }
    }
    Object.defineProperty(globalThis, 'Element', {
      value: FakeElement,
      configurable: true,
    });
    try {
      const target = new FakeElement() as unknown as EventTarget;
      expect(
        shouldDeleteSelectedLayer(
          { key: 'Delete', target, defaultPrevented: false },
          'layer-1',
          false,
        ),
      ).toBe(false);
      expect(
        shouldDeleteSelectedLayer(
          { key: 'Backspace', target, defaultPrevented: false },
          'layer-1',
          false,
        ),
      ).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'Element', {
        value: originalElement,
        configurable: true,
      });
    }
  });

  it('tracks inline edit dirty state against the open-time baseline and refreshes untouched drafts on Undo/Redo', () => {
    const cleanRename = {
      initialValue: '镜头 B',
      value: '镜头 B',
      touched: false,
      error: null,
    };
    expect(isShotInlineEditDirty(cleanRename)).toBe(false);
    // External Undo/Redo changes formal name: untouched draft refreshes to new formal value.
    const refreshedRename = reconcileShotInlineEditWithFormalValue(
      cleanRename,
      '镜头 B（已撤销）',
    );
    expect(refreshedRename).toEqual({
      initialValue: '镜头 B（已撤销）',
      value: '镜头 B（已撤销）',
      touched: false,
      error: null,
    });
    expect(isShotInlineEditDirty(refreshedRename)).toBe(false);

    // Same baseline refresh for untouched duration editor.
    const cleanDuration = {
      initialValue: '3.500',
      value: '3.500',
      touched: false,
      error: null,
    };
    const refreshedDuration = reconcileShotInlineEditWithFormalValue(
      cleanDuration,
      '3.000',
    );
    expect(refreshedDuration.initialValue).toBe('3.000');
    expect(refreshedDuration.value).toBe('3.000');
    expect(isShotInlineEditDirty(refreshedDuration)).toBe(false);

    // Genuine user edit or unresolved business error remains protected as dirty.
    const dirtyEdit = {
      initialValue: '镜头 B',
      value: '用户修改草稿',
      touched: true,
      error: null,
    };
    expect(isShotInlineEditDirty(dirtyEdit)).toBe(true);
    expect(
      reconcileShotInlineEditWithFormalValue(dirtyEdit, '镜头 B（已撤销）'),
    ).toBe(dirtyEdit);

    const erroredEdit = {
      initialValue: '3.500',
      value: '0.5',
      touched: true,
      error: '镜头时长不能短于已有内容。',
    };
    expect(isShotInlineEditDirty(erroredEdit)).toBe(true);
    expect(reconcileShotInlineEditWithFormalValue(erroredEdit, '3.000')).toBe(
      erroredEdit,
    );
  });

  it('propagates edit acceptance so menus only suppress default focus return when the edit session accepts', () => {
    const project = migrateProject(exampleProject);
    const shot = project.shots[0]!;
    const acceptedCommands = buildShotObjectCommands(shot, handlers(true));
    expect(acceptedCommands.find((c) => c.id === 'rename')!.run()).toBe(true);
    expect(acceptedCommands.find((c) => c.id === 'duration')!.run()).toBe(true);

    const rejectedCommands = buildShotObjectCommands(shot, handlers(false));
    expect(rejectedCommands.find((c) => c.id === 'rename')!.run()).toBe(false);
    expect(rejectedCommands.find((c) => c.id === 'duration')!.run()).toBe(false);

    const menu = source('src/renderer/features/shots/ShotObjectMenu.tsx');
    expect(menu).toContain('const accepted = command.run();');
    expect(menu).toContain(
      'Boolean(command.transfersFocus) && accepted !== false',
    );
  });
});
