import { mkdtempSync, readFileSync, realpathSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PROJECT_SCHEMA_VERSION, ProjectSchema, migrateProject, type Project } from '../../src/domain';
import {
  AutosaveService,
  type AutosaveClock,
} from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import {
  ProjectSessionController,
  type ProjectSessionApi,
} from '../../src/renderer/features/recovery/ProjectSessionController';
import {
  EditorShellSession,
  getEditorShellSessionRegion,
  getEditorShellState,
  getEditorWindowTitle,
} from '../../src/renderer/shell/EditorShell';
import { renderWorkbenchCommands } from '../helpers/render-workbench-commands';
import { NewProjectDialog } from '../../src/renderer/shell/NewProjectDialog';
import { ProjectCenterScreen } from '../../src/renderer/shell/ProjectCenterScreen';
import { formatRecoveryError } from '../../src/renderer/features/recovery/recoveryErrorMessages';
import { RecoveryCandidateBanner } from '../../src/renderer/shell/RecoveryCandidateBanner';
import {
  StartScreen,
} from '../../src/renderer/shell/StartScreen';
import {
  EditorProjectStore,
  type EditorProjectSnapshot,
} from '../../src/renderer/stores/EditorProjectStore';
import type {
  RecoveryCandidate,
} from '../../src/shared/recovery-api';
import exampleProject from '../../demo-project/project-v1.example.json';

const PROJECT_ROOT = 'D:\\projects\\shell.pandastage';
const SECOND_PROJECT_ROOT = 'D:\\projects\\second.pandastage';
const PROJECT = migrateProject(exampleProject);
const inertClock: AutosaveClock = {
  setInterval: () =>
    1 as unknown as ReturnType<typeof setInterval>,
  clearInterval: () => undefined,
};

function candidate(project: Project): RecoveryCandidate {
  return {
    projectRoot: PROJECT_ROOT,
    recoveryFilePath: `${PROJECT_ROOT}\\recovery\\candidate.json`,
    projectId: project.id,
    savedAtMs: 4_102_444_800_000,
    project,
  };
}

function renderProjectCommands(
  projectSnapshot: EditorProjectSnapshot,
  _recoveryCandidate: RecoveryCandidate | null,
  status = 'Ready',
  productPreviewOpen = false,
  closeConfirmOpen = false,
): string {
  return renderWorkbenchCommands(projectSnapshot, { status, previewOpen: productPreviewOpen, modalOpen: closeConfirmOpen });
}

function createSession(recoveryCandidate: RecoveryCandidate | null) {
  const order: string[] = [];
  const store = new EditorProjectStore();
  store.subscribe(() => order.push('store.open'));
  let activeSubscriptions = 0;
  let maximumActiveSubscriptions = 0;
  const onError = vi.fn(() => {
    activeSubscriptions += 1;
    maximumActiveSubscriptions = Math.max(
      maximumActiveSubscriptions,
      activeSubscriptions,
    );
    let active = true;
    return vi.fn(() => {
      if (!active) return;
      active = false;
      activeSubscriptions -= 1;
    });
  });
  const stop = vi.fn(async () => ({ ok: true as const }));
  const restore = vi.fn(async () => ({
    ok: true as const,
    candidate: recoveryCandidate!,
  }));
  const ignore = vi.fn(async () => ({
    ok: true as const,
    retained: true as const,
  }));
  const saveProject = vi.fn(async (request: {
    projectRoot: string;
    project: Project;
    revision: number;
  }) => ({
    ok: true as const,
    value: {
      projectRoot: request.projectRoot,
      projectFilePath: `${request.projectRoot}\\project.json`,
      project: request.project,
      migrated: false,
      sourceVersion: PROJECT_SCHEMA_VERSION,
    },
  }));
  const sessionApi: ProjectSessionApi = {
    open: vi.fn(async (projectRoot) => {
      order.push('open');
      return {
        ok: true as const,
        value: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: PROJECT,
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      };
    }),
    openRecent: vi.fn(async (projectRoot, expectedProjectId) => {
      order.push('openRecent');
      return {
        ok: true as const,
        document: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: ProjectSchema.parse({
            ...PROJECT,
            id: expectedProjectId,
          }),
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      };
    }),
    track: vi.fn(async () => {
      order.push('track');
      return { ok: true as const };
    }),
    stop,
    detect: vi.fn(async () => {
      order.push('detect');
      return { ok: true as const, candidate: recoveryCandidate };
    }),
    confirmSwitch: vi.fn(async () => ({ outcome: 'saved' as const })),
  };
  const createController = vi.fn(
    (api: ProjectSessionApi, projectStore: EditorProjectStore) =>
      new ProjectSessionController(api, projectStore),
  );
  const session = new EditorShellSession({
    store,
    sessionApi,
    autosaveApi: {
      update: vi.fn(async () => ({ ok: true as const })),
      onError,
    },
    recoveryApi: {
      restore,
      ignore,
    },
    projectSaveApi: {
      save: saveProject,
    },
    createController,
  });
  return {
    session,
    store,
    order,
    stop,
    restore,
    ignore,
    saveProject,
    onError,
    createController,
    getActiveSubscriptions: () => activeSubscriptions,
    getMaximumActiveSubscriptions: () => maximumActiveSubscriptions,
  };
}

describe('EditorShell project session integration', () => {
  it('forwards saved-target validation through EditorShellSession before opening another Project', async () => {
    const { session, store, order } = createSession(null);
    await session.switchProject(PROJECT_ROOT);
    const original = store.getSnapshot();
    order.length = 0;
    const verifyOpened = vi.fn(() => { throw new Error('Asked-for saved cut changed.'); });
    await expect(session.switchRecentProject(SECOND_PROJECT_ROOT, PROJECT.id, {
      check: () => undefined, verifyOpened,
    })).rejects.toThrow('Asked-for saved cut changed.');
    expect(verifyOpened).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toBe(original);
    expect(order).not.toContain('track');
    expect(order).not.toContain('detect');
  });

  it('renders the formal project center with an open project without reopening it', () => {
    const markup = renderToStaticMarkup(
      ProjectCenterScreen({
        busy: false,
        currentProject: {
          projectRoot: PROJECT_ROOT,
          project: PROJECT,
          dirty: true,
        },
        newProjectDialogOpen: false,
        onOpenProjectFromChooser: vi.fn(async () => undefined),
        onOpenRecentProject: vi.fn(async () => ({ status: 'opened' as const })),
        onRequestNewProject: vi.fn(),
        onReturnToEditor: vi.fn(),
        recentRefreshToken: 0,
        status: '项目中心已打开',
      }),
    );

    expect(markup).toContain('data-testid="project-center-screen"');
    expect(markup).toContain('data-project-open="true"');
    expect(markup).toContain('data-testid="project-center-current-project"');
    expect(markup).toContain(PROJECT.name);
    expect(markup).toContain(PROJECT_ROOT);
    expect(markup).toContain('有未保存更改');
    expect(markup).toContain('data-testid="return-to-editor"');
    expect(markup).toContain('继续创作');
    expect(markup).not.toContain('返回编辑器');
    expect(markup).not.toContain('当前项目仍保持打开');
  });

  it('renders one no-project entry, recent projects, and an enabled create entry', () => {
    const markup = renderToStaticMarkup(
      StartScreen({
        status: 'Ready',
        busy: false,
        recentRefreshToken: 0,
        newProjectDialogOpen: false,
        onOpenProjectFromChooser: vi.fn(async () => undefined),
        onOpenRecentProject: vi.fn(async () => ({ status: 'opened' as const })),
        onRequestNewProject: vi.fn(),
      }),
    );

    expect(markup).not.toContain('class="recovery-open-row"');
    expect(markup.match(/class="recent-projects-panel"/gu)).toHaveLength(1);
    expect(markup).toContain('打开项目');
    expect(markup).toContain('data-testid="open-project"');
    expect(markup).not.toContain('data-testid="open-project-path"');
    expect(markup).not.toContain('data-testid="choose-project-directory"');
    expect(markup).toContain('新建项目');
    expect(markup).not.toContain('新建项目（后续阶段启用）');
    expect(markup).not.toMatch(
      /data-testid="new-project-button"[^>]*disabled/u,
    );
    expect(markup).not.toContain('class="recovery-prompt"');
    expect(markup).not.toContain('class="editor-save-button"');
    expect(markup).not.toContain('data-testid="editor-top-bar"');
    expect(markup).not.toContain('data-testid="new-project-dialog"');
  });

  it('disables the create entry while the dialog is already open', () => {
    const markup = renderToStaticMarkup(
      StartScreen({
        status: 'Ready',
        busy: false,
        recentRefreshToken: 0,
        newProjectDialogOpen: true,
        onOpenProjectFromChooser: vi.fn(async () => undefined),
        onOpenRecentProject: vi.fn(async () => ({ status: 'opened' as const })),
        onRequestNewProject: vi.fn(),
      }),
    );

    expect(markup).toMatch(
      /data-testid="new-project-button"[^>]*disabled/u,
    );
  });

  it('gates the create button until both submitted parts are valid', () => {
    const empty = renderToStaticMarkup(
      createElement(NewProjectDialog, {
        parentDirectory: '',
        projectName: '',
        status: '',
        busy: false,
        onParentDirectoryChange: vi.fn(),
        onProjectNameChange: vi.fn(),
        onChooseParentDirectory: vi.fn(),
        onCreateProject: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    const illegal = renderToStaticMarkup(
      createElement(NewProjectDialog, {
        parentDirectory: 'D:\\作品',
        projectName: '子目录\\短片',
        status: '请修正项目名称。',
        busy: false,
        parentDirectoryTouched: true,
        projectNameTouched: true,
        onParentDirectoryChange: vi.fn(),
        onProjectNameChange: vi.fn(),
        onChooseParentDirectory: vi.fn(),
        onCreateProject: vi.fn(),
        onCancel: vi.fn(),
      }),
    );
    const ready = renderToStaticMarkup(
      createElement(NewProjectDialog, {
        parentDirectory: 'D:\\作品',
        projectName: '短片',
        status: '已选择存放文件夹，请填写项目名称。',
        busy: false,
        onParentDirectoryChange: vi.fn(),
        onProjectNameChange: vi.fn(),
        onChooseParentDirectory: vi.fn(),
        onCreateProject: vi.fn(),
        onCancel: vi.fn(),
      }),
    );

    expect(empty.match(/data-testid="new-project-dialog"/gu)).toHaveLength(1);
    expect(empty).not.toContain('请先选择新项目的存放文件夹');
    expect(empty).not.toContain('请输入项目名称。');
    expect(empty).toMatch(
      /data-testid="new-project-confirm"[^>]*disabled/u,
    );
    expect(illegal).toContain('不能包含斜杠或反斜杠');
    expect(illegal).toMatch(
      /data-testid="new-project-confirm"[^>]*disabled/u,
    );
    expect(ready).not.toMatch(
      /data-testid="new-project-confirm"[^>]*disabled/u,
    );
    expect(ready).not.toContain('将在所选文件夹中创建同名项目文件夹');
    // The dialog only ever renders the two submitted parts.
    expect(ready).not.toContain('.pandastage"');
    expect(ready).not.toContain('D:\\作品\\短片');
  });

  it('keeps the native chooser as the only visible project-open entry', () => {
    const entry = readFileSync(
      'src/renderer/shell/NewProjectEntry.tsx',
      'utf8',
    );
    const markup = renderToStaticMarkup(
      StartScreen({
        status: 'Ready',
        busy: false,
        recentRefreshToken: 0,
        newProjectDialogOpen: false,
        onOpenProjectFromChooser: vi.fn(async () => undefined),
        onOpenRecentProject: vi.fn(async () => ({ status: 'opened' as const })),
        onRequestNewProject: vi.fn(),
      }),
    );

    expect(markup).toContain('data-testid="open-project"');
    expect(markup).not.toContain('class="recovery-open-row"');
    expect(markup).not.toContain('打开项目路径');
    expect(entry).not.toContain('details');
    expect(entry).not.toContain('launcher-legacy-open-compat');
    expect(entry).not.toContain('open-project-path');
    expect(entry).not.toContain('validateProjectOpenCandidate');
  });

  it('preserves open -> track -> detect -> store.open and returns session state to the shell', async () => {
    const harness = createSession(null);
    expect(
      getEditorShellSessionRegion(
        getEditorShellState(harness.store.getSnapshot()),
      ),
    ).toBe('start-screen');

    const snapshot = await harness.session.switchProject(PROJECT_ROOT);

    expect(harness.order).toEqual([
      'open',
      'track',
      'detect',
      'store.open',
    ]);
    expect(snapshot).toEqual({
      trackedProjectRoot: PROJECT_ROOT,
      recoveryCandidate: null,
    });
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_ROOT,
      dirty: false,
    });
    expect(
      getEditorShellSessionRegion(
        getEditorShellState(harness.store.getSnapshot()),
      ),
    ).toBe('editor-layout');
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('renders one quick action drawer without owning the recovery banner', async () => {
    const recoveryCandidate = candidate(PROJECT);
    const harness = createSession(recoveryCandidate);
    const sessionSnapshot =
      await harness.session.switchProject(PROJECT_ROOT);
    const markup = renderProjectCommands(
      harness.store.getSnapshot()!,
      sessionSnapshot.recoveryCandidate,
      'Recovery available',
    );

    expect(harness.order).toEqual([
      'open',
      'track',
      'detect',
      'store.open',
    ]);
    const bannerMarkup = renderToStaticMarkup(
      RecoveryCandidateBanner({
        candidate: recoveryCandidate,
        busy: false,
        onRestore: vi.fn(),
        onIgnore: vi.fn(),
      }),
    );
    expect(markup.match(/data-testid="workbench-command-bar"/gu)).toHaveLength(1);
    expect(markup).not.toContain('class="recovery-prompt"');
    expect(markup).not.toContain('class="recovery-open-row"');
    expect(markup.match(/data-testid="quick-action-save"/gu)).toHaveLength(1);
    expect(bannerMarkup).toContain('role="alert"');
    expect(markup).toContain(PROJECT.name);
    expect(markup).not.toContain(PROJECT_ROOT);
    expect(bannerMarkup).toContain(recoveryCandidate.recoveryFilePath);
    expect(bannerMarkup).toContain(recoveryCandidate.project.name);
    expect(bannerMarkup).toContain('发现可恢复内容');
    expect(bannerMarkup).not.toContain('检测到未保存的恢复内容');
    expect(bannerMarkup).toContain('恢复');
    expect(bannerMarkup).toContain('忽略');
    expect(bannerMarkup).toMatch(/<summary[^>]*aria-label="查看恢复详情"[^>]*><svg/u);
    expect(bannerMarkup).toContain('aria-label="查看恢复详情"');
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('keeps one quick action drawer while switching a second project through the same controller', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    const before = renderProjectCommands(
      harness.store.getSnapshot()!,
      harness.session.getSnapshot().recoveryCandidate,
    );

    const secondSnapshot =
      await harness.session.switchProject(SECOND_PROJECT_ROOT);
    const after = renderProjectCommands(
      harness.store.getSnapshot()!,
      secondSnapshot.recoveryCandidate,
    );

    expect(secondSnapshot.trackedProjectRoot).toBe(SECOND_PROJECT_ROOT);
    expect(harness.store.getSnapshot()?.projectRoot).toBe(
      SECOND_PROJECT_ROOT,
    );
    expect(before.match(/data-testid="workbench-command-bar"/gu)).toHaveLength(1);
    expect(after.match(/data-testid="workbench-command-bar"/gu)).toHaveLength(1);
    expect(before).not.toContain('class="recovery-open-row"');
    expect(after).not.toContain('class="recovery-open-row"');
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('opens a recent project through the same shell session and controller', async () => {
    const harness = createSession(null);

    const snapshot = await harness.session.switchRecentProject(
      PROJECT_ROOT,
      PROJECT.id,
    );

    expect(harness.order).toEqual([
      'openRecent',
      'track',
      'detect',
      'store.open',
    ]);
    expect(snapshot.trackedProjectRoot).toBe(PROJECT_ROOT);
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_ROOT,
      project: { id: PROJECT.id },
    });
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('does not update the stopped A autosave session during save-and-switch', async () => {
    const store = new EditorProjectStore();
    const projectB = migrateProject({
      ...structuredClone(exampleProject),
      id: 'c0000000-0000-4000-8000-000000000001',
      name: 'Project B',
    });
    const autosave = new AutosaveService({
      recoveryService: {
        writeRecovery: vi.fn().mockResolvedValue(undefined),
      } as unknown as RecoveryService,
      clock: inertClock,
    });
    const update = vi.fn(async (request) => {
      autosave.update(request);
      return { ok: true as const };
    });
    let session: EditorShellSession | null = null;
    const sessionApi: ProjectSessionApi = {
      open: vi.fn(async (projectRoot) => ({
        ok: true as const,
        value: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: PROJECT,
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      })),
      openRecent: vi.fn(async (projectRoot) => ({
        ok: true as const,
        document: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: projectB,
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      })),
      track: vi.fn(async (request) => {
        autosave.track(request);
        return { ok: true as const };
      }),
      stop: vi.fn(async (projectRoot) => {
        await autosave.stop(projectRoot);
        // This models the React effect that can observe the saved A snapshot
        // after Main has already stopped A during the controller transition.
        await session?.syncAutosave(store.getSnapshot());
        return { ok: true as const };
      }),
      detect: vi.fn(async () => ({
        ok: true as const,
        candidate: null,
      })),
      confirmSwitch: vi.fn(async (request) => {
        // The Main Process has completed the real formal save before the
        // controller marks A clean and stops its autosave session.
        autosave.markFormalSaved(
          request.projectRoot,
          request.project,
          request.revision,
        );
        return { outcome: 'saved' as const };
      }),
    };
    session = new EditorShellSession({
      store,
      sessionApi,
      autosaveApi: {
        update,
        onError: vi.fn(() => vi.fn()),
      },
      recoveryApi: {
        restore: vi.fn(),
        ignore: vi.fn(),
      },
      projectSaveApi: {
        save: vi.fn(),
      },
    });

    await session.switchProject(PROJECT_ROOT);
    await session.syncAutosave(store.getSnapshot());
    store.updateProject({ ...PROJECT, name: 'Project A edited' });
    await session.syncAutosave(store.getSnapshot());

    await expect(
      session.switchRecentProject(SECOND_PROJECT_ROOT, projectB.id),
    ).resolves.toMatchObject({
      trackedProjectRoot: SECOND_PROJECT_ROOT,
    });

    expect(update).toHaveBeenCalledTimes(3);
    expect(update).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        projectRoot: PROJECT_ROOT,
        dirty: false,
      }),
    );
    expect(update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        projectRoot: PROJECT_ROOT,
        dirty: true,
      }),
    );
    expect(update).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        projectRoot: SECOND_PROJECT_ROOT,
        dirty: false,
        openInstanceId: store.getProjectInstanceId(),
      }),
    );
    expect(autosave.trackedProjectCount()).toBe(1);
    expect(store.getSnapshot()).toMatchObject({
      projectRoot: SECOND_PROJECT_ROOT,
      project: { id: projectB.id },
      dirty: false,
    });
  });

  it('keeps A -> B -> A identity, native title, dirty state, and save target aligned', async () => {
    const harness = createSession(null);

    await harness.session.switchProject(PROJECT_ROOT);
    harness.store.updateProject({ ...PROJECT, name: 'Project A edited' });
    expect(harness.store.getSnapshot()).toMatchObject({
      projectRoot: PROJECT_ROOT,
      project: { name: 'Project A edited' },
      dirty: true,
    });
    await harness.session.saveCurrentProject();
    expect(harness.saveProject).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: PROJECT_ROOT }),
    );

    await harness.session.switchProject(SECOND_PROJECT_ROOT);
    harness.store.updateProject({ ...PROJECT, name: 'Project B edited' });
    await harness.session.saveCurrentProject();
    expect(harness.saveProject).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectRoot: SECOND_PROJECT_ROOT }),
    );

    await harness.session.switchRecentProject(PROJECT_ROOT, PROJECT.id);
    const current = harness.store.getSnapshot()!;
    expect(current).toMatchObject({
      projectRoot: PROJECT_ROOT,
      project: { id: PROJECT.id, name: PROJECT.name },
      dirty: false,
    });
    const markup = renderWorkbenchCommands(current);
    expect(markup).not.toContain(PROJECT_ROOT);
    expect(markup).toContain(PROJECT.name);
    expect(getEditorWindowTitle(current)).toBe(`Panda Stage（${PROJECT.name}）`);
  });

  it('keeps restore, save, and ignore semantics behind shell-owned actions', async () => {
    const recoveredProject = migrateProject({
      ...structuredClone(exampleProject),
      name: 'Recovered project',
    });
    const restoreHarness = createSession(candidate(recoveredProject));
    await restoreHarness.session.switchProject(PROJECT_ROOT);

    expect((await restoreHarness.session.restoreRecovery()).ok).toBe(true);
    expect(restoreHarness.restore).toHaveBeenCalledTimes(1);
    expect(
      restoreHarness.session.getSnapshot().recoveryCandidate,
    ).toBeNull();
    expect(restoreHarness.store.getSnapshot()).toMatchObject({
      project: { name: 'Recovered project' },
      dirty: true,
    });
    const restoredMarkup = renderProjectCommands(
      restoreHarness.store.getSnapshot()!,
      restoreHarness.session.getSnapshot().recoveryCandidate,
      'Recovered',
    );
    expect(restoredMarkup).not.toContain('class="recovery-prompt"');
    expect(restoredMarkup).toContain('data-testid="quick-action-save"');
    expect(restoredMarkup).toContain('data-save-state="dirty"');
    expect(await restoreHarness.session.saveCurrentProject()).toMatchObject({
      ok: true,
      acknowledgement: 'current',
    });
    const savedMarkup = renderProjectCommands(
      restoreHarness.store.getSnapshot()!,
      restoreHarness.session.getSnapshot().recoveryCandidate,
      '项目已保存。',
    );
    expect(savedMarkup).not.toContain('data-testid="editor-action-status"');
    expect(savedMarkup).toMatch(
      /<button(?=[^>]*data-testid="quick-action-save")(?=[^>]*disabled="")[^>]*>/u,
    );

    const ignoreHarness = createSession(candidate(PROJECT));
    await ignoreHarness.session.switchProject(PROJECT_ROOT);
    expect(await ignoreHarness.session.ignoreRecovery()).toEqual({
      ok: true,
      retained: true,
    });
    expect(ignoreHarness.ignore).toHaveBeenCalledTimes(1);
    expect(ignoreHarness.session.getSnapshot().recoveryCandidate).toBeNull();
    const ignoredMarkup = renderProjectCommands(
      ignoreHarness.store.getSnapshot()!,
      ignoreHarness.session.getSnapshot().recoveryCandidate,
      'Ignored; evidence retained',
    );
    expect(ignoredMarkup).not.toContain('class="recovery-prompt"');
    expect(ignoredMarkup).toContain('data-save-state="saved"');
  });

  it('renders the editor controls and an enabled product preview action', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    const markup = renderProjectCommands(
      harness.store.getSnapshot()!,
      null,
    );

    expect(markup).toContain('data-testid="workbench-command-bar"');
    expect(markup).not.toContain('class="recovery-panel"');
    expect(markup).not.toContain('class="recovery-open-row"');
    expect(markup).not.toContain('recovery-status-row');
    expect(markup).toContain('data-testid="quick-action-save"');
    expect(markup).toContain(PROJECT.name);
    expect(markup).toContain('data-testid="quick-action-play"');
    expect(markup).not.toContain('产品预览（后续阶段启用）');
    // The drawer is collapsed and the overlay is both transient and separate.
    expect(markup).not.toContain('data-testid="compact-project-menu"');
    expect(markup).not.toContain('data-testid="product-preview-overlay"');
    expect(markup).not.toContain('class="recovery-prompt"');
    expect(markup).not.toContain('Crash recovery');
    expect(markup).not.toContain('recovered');
    expect(markup).not.toContain('Recovered');
    expect(markup).not.toContain('data-testid="project-save-state"');
    expect(markup).toContain('data-save-state="saved"');
    expect(markup).toContain('aria-label="保存项目"');
  });

  it('disables the preview action while the overlay is already open', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    const markup = renderProjectCommands(
      harness.store.getSnapshot()!,
      null,
      'Ready',
      true,
    );

    expect(markup).toMatch(
      /<button(?=[^>]*data-testid="quick-action-play")(?=[^>]*disabled="")[^>]*>/u,
    );
    // Opening the preview must not change the saved/dirty presentation.
    expect(markup).not.toContain('data-testid="project-save-state"');
    expect(markup).toContain('data-save-state="saved"');
    expect(markup).toMatch(/<button(?=[^>]*data-testid="quick-action-save")(?=[^>]*disabled="")[^>]*>/u);
  });

  it('provides a file menu beside the workbench commands', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    const markup = renderProjectCommands(harness.store.getSnapshot()!, null);

    expect(markup).toContain('data-testid="workbench-file-menu"');
    // The shell owns the close confirmation.
    expect(markup).not.toContain('data-testid="close-confirm-dialog"');
    expect(markup).not.toContain('不保存关闭');
    expect(markup.match(/data-testid="quick-action-save"/gu)).toHaveLength(1);
  });

  it('keeps the toolbar controls gated while the confirmation is already open', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    const markup = renderProjectCommands(
      harness.store.getSnapshot()!,
      null,
      'Ready',
      false,
      true,
    );

    expect(markup).toMatch(/<button(?=[^>]*data-testid="quick-action-save")(?=[^>]*disabled="")[^>]*>/u);
    // Confirming a close must not pre-emptively change project state.
    expect(markup).not.toContain('data-testid="project-save-state"');
    expect(markup).toContain('data-save-state="saved"');
    expect(markup).not.toContain(PROJECT_ROOT);
  });

  it('closes the tracked project through the owned session', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    expect(harness.store.getSnapshot()?.projectRoot).toBe(PROJECT_ROOT);

    const snapshot = await harness.session.closeProject();

    expect(harness.stop).toHaveBeenCalledWith(PROJECT_ROOT);
    expect(snapshot).toEqual({
      trackedProjectRoot: null,
      recoveryCandidate: null,
    });
    expect(harness.store.getSnapshot()).toBeNull();
    expect(
      getEditorShellSessionRegion(
        getEditorShellState(harness.store.getSnapshot()),
      ),
    ).toBe('start-screen');
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('honors the automation close guard without replacing the owned session controller', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);
    const before = harness.store.getSnapshot();
    const check = vi.fn(() => { throw new Error('stale close revision'); });

    await expect(harness.session.closeProject(check)).rejects.toThrow('stale close revision');
    expect(check).toHaveBeenCalledTimes(1);
    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.store.getSnapshot()).toBe(before);
    expect(harness.session.getSnapshot().trackedProjectRoot).toBe(PROJECT_ROOT);

    await harness.session.closeProject();
    expect(harness.stop).toHaveBeenCalledTimes(1);
    expect(harness.store.getSnapshot()).toBeNull();
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('stops the tracked project after the final StrictMode cleanup', async () => {
    const harness = createSession(null);
    await harness.session.switchProject(PROJECT_ROOT);

    harness.session.activateAutosaveErrors(vi.fn());
    harness.session.deactivateAutosaveErrors();
    const simulatedCleanup =
      harness.session.scheduleControllerDisposal();
    harness.session.activateAutosaveErrors(vi.fn());
    await simulatedCleanup;

    expect(harness.stop).not.toHaveBeenCalled();
    expect(harness.getActiveSubscriptions()).toBe(1);
    expect(harness.getMaximumActiveSubscriptions()).toBe(1);

    harness.session.deactivateAutosaveErrors();
    await harness.session.scheduleControllerDisposal();

    expect(harness.onError).toHaveBeenCalledTimes(2);
    expect(harness.getActiveSubscriptions()).toBe(0);
    expect(harness.stop).toHaveBeenCalledTimes(1);
    expect(harness.stop).toHaveBeenCalledWith(PROJECT_ROOT);
    expect(harness.createController).toHaveBeenCalledTimes(1);
  });

  it('renders dismissible recovery errors, re-detect action, and dismissible status feedback (#1610)', async () => {
    const recoveryCandidate = candidate(PROJECT);
    const harness = createSession(recoveryCandidate);
    await harness.session.switchProject(PROJECT_ROOT);
    const beforeSnapshot = harness.store.getSnapshot()!;

    const bannerMarkup = renderToStaticMarkup(
      RecoveryCandidateBanner({
        candidate: recoveryCandidate,
        busy: false,
        error: {
          code: 'RECOVERY_NOT_FOUND',
          message: '未找到该恢复快照，可能已被清理或移动。可重新检测或关闭此提示，当前工程未受影响。',
          details: `ENOENT: ${recoveryCandidate.recoveryFilePath}`,
        },
        onRestore: vi.fn(),
        onIgnore: vi.fn(),
        onRedetect: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );
    expect(bannerMarkup).toContain('data-recovery-error="RECOVERY_NOT_FOUND"');
    expect(bannerMarkup).toContain('data-testid="recovery-error-message"');
    expect(bannerMarkup).toContain('未找到该恢复快照');
    expect(bannerMarkup).toContain('data-testid="recovery-redetect"');
    expect(bannerMarkup).toContain('重新检测');
    expect(bannerMarkup).toContain('data-testid="recovery-banner-close"');
    expect(bannerMarkup).toContain('aria-label="关闭恢复提示"');
    expect(bannerMarkup).toContain('data-testid="recovery-error-details"');

    const commandBarMarkup = renderWorkbenchCommands(beforeSnapshot, {
      status: '未检测到可恢复快照，已清除失效提示。',
      onDismissStatus: vi.fn(),
    });
    expect(commandBarMarkup).toContain('data-testid="editor-action-status"');
    expect(commandBarMarkup).toContain('data-testid="dismiss-editor-status"');
    expect(commandBarMarkup).toContain('aria-label="关闭提示"');

    const launcherMarkup = renderToStaticMarkup(
      StartScreen({
        status: '项目文件损坏或格式不受支持，请检查 project.json。',
        onDismissStatus: vi.fn(),
        busy: false,
        recentRefreshToken: 0,
        newProjectDialogOpen: false,
        onOpenProjectFromChooser: vi.fn(async () => undefined),
        onOpenRecentProject: vi.fn(async () => ({ status: 'opened' as const })),
        onRequestNewProject: vi.fn(),
      }),
    );
    expect(launcherMarkup).toContain('data-testid="project-launcher-status"');
    expect(launcherMarkup).toContain('data-testid="dismiss-launcher-status"');

    // Dismissing the banner clears only session candidate without mutating formal project state.
    const dismissed = harness.session.dismissRecoveryCandidate();
    expect(dismissed.recoveryCandidate).toBeNull();
    expect(harness.store.getSnapshot()).toBe(beforeSnapshot);
    expect(harness.store.history.getSnapshot().undoCount).toBe(0);
  });

  it('guards dirty edits before restore, rejects stale async restore responses, and propagates adopted recovery on save (#1610 R02)', async () => {
    const recoveredProject = migrateProject({
      ...structuredClone(exampleProject),
      name: 'Historical Recovery A',
    });
    const recoveryCandidate: RecoveryCandidate = {
      ...candidate(recoveredProject),
      recoveryFilePath: `${PROJECT_ROOT}\\recovery\\${PROJECT.id}.4102444800000.recovery.json`,
    };
    const store = new EditorProjectStore();
    const update = vi.fn(async () => ({ ok: true as const }));
    let resolveDelayedRestore!: (value: { ok: true; candidate: RecoveryCandidate }) => void;
    const restore = vi.fn().mockImplementation(
      () =>
        new Promise<{ ok: true; candidate: RecoveryCandidate }>((resolve) => {
          resolveDelayedRestore = resolve;
        }),
    );
    const sessionApi: ProjectSessionApi = {
      open: vi.fn(async (projectRoot) => ({
        ok: true as const,
        value: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: PROJECT,
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      })),
      openRecent: vi.fn(),
      track: vi.fn(async () => ({ ok: true as const })),
      stop: vi.fn(async () => ({ ok: true as const })),
      detect: vi.fn(async () => ({
        ok: true as const,
        candidate: recoveryCandidate,
      })),
      confirmSwitch: vi.fn(async () => ({ outcome: 'saved' as const })),
    };
    const session = new EditorShellSession({
      store,
      sessionApi,
      autosaveApi: { update, onError: vi.fn(() => vi.fn()) },
      recoveryApi: {
        restore,
        ignore: vi.fn(async () => ({ ok: true as const, retained: true as const })),
        discard: vi.fn(async () => ({ ok: true as const, discarded: true as const })),
      },
      projectSaveApi: {
        save: vi.fn(async (req) => ({
          ok: true as const,
          value: {
            projectRoot: req.projectRoot,
            projectFilePath: `${req.projectRoot}\\project.json`,
            project: req.project,
            migrated: false,
            sourceVersion: PROJECT_SCHEMA_VERSION,
          },
        })),
      },
    });

    await session.switchProject(PROJECT_ROOT);
    store.updateProject({ ...PROJECT, name: 'Current Dirty B' }, 'Edit B');
    const dirtyB = store.getSnapshot()!;
    expect(dirtyB.dirty).toBe(true);
    expect(dirtyB.revision).toBe(1);
    expect(store.history.getSnapshot().undoCount).toBe(1);

    // 1. Without explicit overwrite confirmation, restore returns dirty conflict and touches nothing.
    const conflictResult = await session.restoreRecovery();
    expect(conflictResult).toMatchObject({ ok: false, conflict: 'dirty' });
    expect(restore).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(dirtyB);
    expect(store.history.getSnapshot().undoCount).toBe(1);
    expect(session.getSnapshot().recoveryCandidate).toEqual(recoveryCandidate);

    // 2. Start explicitly authorized restore, then mutate revision while restore is in flight -> late response rejected!
    const inFlightRestore = session.restoreRecovery({ allowDirtyOverwrite: true });
    store.updateProject({ ...PROJECT, name: 'Newer Edit B2 During Flight' }, 'Edit B2');
    const dirtyB2 = store.getSnapshot()!;
    expect(dirtyB2.revision).toBe(2);
    resolveDelayedRestore({ ok: true, candidate: recoveryCandidate });

    const staleOutcome = await inFlightRestore;
    expect(staleOutcome).toMatchObject({
      ok: false,
      error: { code: 'RECOVERY_CONTEXT_CHANGED' },
    });
    expect(store.getSnapshot()).toBe(dirtyB2);
    expect(store.history.getSnapshot().undoCount).toBe(2);
    expect(session.getSnapshot().recoveryCandidate).toEqual(recoveryCandidate);

    // 3. Retry with explicit authorization and stable revision -> restores cleanly and flushes adoptedRecoveryFilePath + adoptedRecoveryToken on save.
    const adoptionToken = '11111111-2222-4333-8444-555555555555';
    restore.mockResolvedValueOnce({
      ok: true,
      candidate: recoveryCandidate,
      adoptionToken,
    });
    const restored = await session.restoreRecovery({ allowDirtyOverwrite: true });
    expect(restored).toEqual({
      ok: true,
      candidate: recoveryCandidate,
      adoptionToken,
    });
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Historical Recovery A' },
      dirty: true,
      revision: 3,
    });
    expect(session.getSnapshot().recoveryCandidate).toBeNull();
    await session.saveCurrentProject();
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        adoptedRecoveryFilePath: recoveryCandidate.recoveryFilePath,
        adoptedRecoveryToken: adoptionToken,
      }),
    );
  });

  it('keeps save failure state and retry action intact when error feedback is dismissed, and renders stale/conflict recovery controls (#1610 R02/R03/R05)', async () => {
    const recoveryCandidate = candidate(PROJECT);
    const harness = createSession(recoveryCandidate);
    await harness.session.switchProject(PROJECT_ROOT);
    harness.store.updateProject({ ...PROJECT, name: 'Unsaved Work' });
    const dirtySnapshot = harness.store.getSnapshot()!;

    // Dismissing feedback hides the banner text, while Save button retains data-save-state="failed" and stays enabled for retry.
    const dismissedFailedMarkup = renderWorkbenchCommands(dirtySnapshot, {
      saveState: 'failed',
      saveFailureFeedbackDismissed: true,
      status: '',
      onDismissStatus: vi.fn(),
    });
    expect(dismissedFailedMarkup).not.toContain('data-testid="editor-action-status"');
    expect(dismissedFailedMarkup).toContain('data-save-state="failed"');
    expect(dismissedFailedMarkup).toContain('aria-label="保存失败，重试保存"');
    expect(dismissedFailedMarkup).not.toMatch(
      /<button(?=[^>]*data-testid="quick-action-save")(?=[^>]*disabled="")[^>]*>/u,
    );

    // Dirty conflict banner shows explicit confirm & cancel actions.
    const conflictMarkup = renderToStaticMarkup(
      RecoveryCandidateBanner({
        candidate: recoveryCandidate,
        busy: false,
        dirtyConflict: true,
        onRestore: vi.fn(),
        onConfirmDirtyRestore: vi.fn(),
        onCancelDirtyRestore: vi.fn(),
        onIgnore: vi.fn(),
      }),
    );
    expect(conflictMarkup).toContain('data-testid="recovery-dirty-conflict"');
    expect(conflictMarkup).toContain('data-testid="recovery-conflict-confirm"');
    expect(conflictMarkup).toContain('data-testid="recovery-conflict-cancel"');

    // Stale-against-formal banner communicates conflict clearly and offers explicit discard exit.
    const staleMarkup = renderToStaticMarkup(
      RecoveryCandidateBanner({
        candidate: { ...recoveryCandidate, staleAgainstFormal: true },
        busy: false,
        onRestore: vi.fn(),
        onIgnore: vi.fn(),
        onRequestDiscard: vi.fn(),
        onDiscard: vi.fn(),
        onRedetect: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );
    expect(staleMarkup).toContain('data-recovery-stale="true"');
    expect(staleMarkup).toContain('data-testid="recovery-stale-badge"');
    expect(staleMarkup).toContain('data-testid="recovery-stale-message"');
    expect(staleMarkup).toContain('data-testid="recovery-discard-request"');
  });

  it.each([false, true])('keeps protected stale recovery guidance consistent with cleanup actions (restore rejected: %s)', (rejected) => {
    const markup = renderToStaticMarkup(
      RecoveryCandidateBanner({
        candidate: { ...candidate(PROJECT), staleAgainstFormal: true, protectedVersion: true },
        busy: false,
        error: rejected ? formatRecoveryError({ code: 'RECOVERY_STALE', message: 'older snapshot' }) : null,
        onRestore: vi.fn(),
        onIgnore: vi.fn(),
        onRequestDiscard: vi.fn(),
        onDiscard: vi.fn(),
      }),
    );
    expect(markup).not.toContain('放弃');
    expect(markup).not.toContain('data-testid="recovery-discard-request"');
    expect(markup).toContain('暂不可清理');
    expect(markup).toContain('忽略会保留快照');
  });

  it('immediately syncs restored adoption snapshot before a rapid follow-up edit and explicit save against real AutosaveService (#1611 R10)', async ({ onTestFinished }) => {
    const projectRoot = realpathSync.native(mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), 'editor-session-')));
    onTestFinished(() => rmdirSync(projectRoot));
    const recoveredProject = migrateProject({
      ...structuredClone(exampleProject),
      name: 'Recovered Snapshot A',
    });
    const recoveryCandidate: RecoveryCandidate = {
      ...candidate(recoveredProject),
      projectRoot,
      recoveryFilePath: path.join(projectRoot, 'recovery', `${PROJECT.id}.4102444800000.recovery.json`),
    };
    const store = new EditorProjectStore();
    const autosave = new AutosaveService({
      recoveryService: {
        recoveryDirectory: (root: string) => new RecoveryService().recoveryDirectory(root),
        writeRecovery: vi.fn().mockResolvedValue(undefined),
      } as unknown as RecoveryService,
      clock: inertClock,
    });
    const update = vi.fn(async (request) => {
      autosave.update(request);
      return { ok: true as const };
    });
    const sessionApi: ProjectSessionApi = {
      open: vi.fn(async (projectRoot) => ({
        ok: true as const,
        value: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: PROJECT,
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      })),
      openRecent: vi.fn(),
      track: vi.fn(async (request) => {
        autosave.track(request);
        return { ok: true as const };
      }),
      stop: vi.fn(async (projectRoot) => {
        await autosave.stop(projectRoot);
        return { ok: true as const };
      }),
      detect: vi.fn(async () => ({
        ok: true as const,
        candidate: recoveryCandidate,
      })),
      confirmSwitch: vi.fn(async () => ({ outcome: 'saved' as const })),
    };
    let settledOnSave: ReadonlySet<string> | null = null;
    const session = new EditorShellSession({
      store,
      sessionApi,
      autosaveApi: { update, onError: vi.fn(() => vi.fn()) },
      recoveryApi: {
        restore: vi.fn(async () => {
          const adoptionToken = autosave.issueRestoreAdoptionToken(
            projectRoot,
            recoveryCandidate,
          );
          return {
            ok: true as const,
            candidate: recoveryCandidate,
            ...(adoptionToken ? { adoptionToken } : {}),
          };
        }),
        ignore: vi.fn(async () => ({ ok: true as const, retained: true as const })),
        discard: vi.fn(async () => ({ ok: true as const, discarded: true as const })),
      },
      projectSaveApi: {
        save: vi.fn(async (req) => {
          settledOnSave = autosave.getSettledRecoveryFileNames(
            req.projectRoot,
            'explicit-save',
          );
          if (settledOnSave && settledOnSave.size > 0) {
            autosave.markRecoverySettled(req.projectRoot, settledOnSave);
          }
          autosave.markFormalSaved(req.projectRoot, req.project, req.revision ?? 0);
          return {
            ok: true as const,
            value: {
              projectRoot: req.projectRoot,
              projectFilePath: `${req.projectRoot}\\project.json`,
              project: req.project,
              migrated: false,
              sourceVersion: PROJECT_SCHEMA_VERSION,
            },
          };
        }),
      },
    });

    await session.switchProject(projectRoot);
    const restored = await session.restoreRecovery();
    expect(restored.ok).toBe(true);

    // Immediately make a follow-up user edit BEFORE calling saveCurrentProject() (without any extra manual syncAutosave between restore and edit).
    store.updateProject(
      { ...recoveredProject, name: 'Recovered A + Fast User Edit' },
      'Fast edit after restore',
    );
    const saveResult = await session.saveCurrentProject();
    expect(saveResult).toMatchObject({ ok: true, acknowledgement: 'current' });
    // Restore adoption MUST have been synced on the restored snapshot before the fast follow-up edit, so A IS settled on save!
    expect(settledOnSave).toEqual(
      new Set([`${PROJECT.id}.4102444800000.recovery.json`]),
    );
    expect(store.getSnapshot()).toMatchObject({
      project: { name: 'Recovered A + Fast User Edit' },
      dirty: false,
    });
    await autosave.stopAll();
  });
});
