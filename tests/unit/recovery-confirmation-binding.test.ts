// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { PROJECT_SCHEMA_VERSION, migrateProject, type Project } from '../../src/domain';
import {
  EditorShell,
  EditorShellSession,
  createRecoveryConfirmationTarget,
} from '../../src/renderer/shell/EditorShell';
import {
  EditorProjectStore,
  editorProjectStore,
} from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { ProjectSessionApi } from '../../src/renderer/features/recovery/ProjectSessionController';
import type { ProjectOperationResponse, ProjectSaveRequest } from '../../src/shared/project-api';
import type { RecoveryCandidate } from '../../src/shared/recovery-api';

const PROJECT_A_ROOT = 'D:\\projects\\r09-a.pandastage';
const PROJECT_B_ROOT = 'D:\\projects\\r09-b.pandastage';
const PROJECT_A = migrateProject({
  ...structuredClone(exampleProject),
  id: 'a0000000-0000-4000-8000-000000000011',
  name: 'Project A Formal',
});
const PROJECT_B = migrateProject({
  ...structuredClone(exampleProject),
  id: 'b0000000-0000-4000-8000-000000000022',
  name: 'Project B Formal',
});

function makeCandidate(
  project: Project,
  projectRoot: string,
  savedAtMs: number,
  staleAgainstFormal?: boolean,
): RecoveryCandidate {
  return {
    projectRoot,
    recoveryFilePath: `${projectRoot}\\recovery\\${project.id}.${savedAtMs}.recovery.json`,
    projectId: project.id,
    savedAtMs,
    project,
    ...(staleAgainstFormal ? { staleAgainstFormal: true } : {}),
  };
}

function installDomShims(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  if (typeof globalThis.IntersectionObserver !== 'function') {
    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof IntersectionObserver;
  }
  if (typeof globalThis.ResizeObserver !== 'function') {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;
  }
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = (() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
  if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => undefined;
  }
  if (typeof HTMLCanvasElement !== 'undefined') {
    HTMLCanvasElement.prototype.getContext = (() =>
      new Proxy(
        {
          measureText: () => ({ width: 0 }),
          createLinearGradient: () => ({ addColorStop: () => undefined }),
          createRadialGradient: () => ({ addColorStop: () => undefined }),
          createPattern: () => null,
          getImageData: () => ({ data: new Uint8ClampedArray(4) }),
        } as Record<string, unknown>,
        {
          get(target, prop) {
            if (typeof prop === 'string' && prop in target) return target[prop];
            return () => undefined;
          },
        },
      )) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve();
  }
}

function createWindowMock(options: {
  openProject: (projectRoot: string) => Project;
  detectCandidate: () => RecoveryCandidate | null;
  restoreToken?: string;
}) {
  const restore = vi.fn(
    async (request: { projectRoot: string; recoveryFilePath: string }) => {
      const candidate = options.detectCandidate();
      if (!candidate || candidate.recoveryFilePath !== request.recoveryFilePath) {
        return {
          ok: false as const,
          error: {
            code: 'RECOVERY_NOT_FOUND' as const,
            projectRoot: request.projectRoot,
            message: 'Candidate not found.',
          },
        };
      }
      return {
        ok: true as const,
        candidate,
        ...(options.restoreToken ? { adoptionToken: options.restoreToken } : {}),
      };
    },
  );
  const discard = vi.fn(async () => ({
    ok: true as const,
    discarded: true as const,
  }));
  const autosaveUpdate = vi.fn(async () => ({ ok: true as const }));
  const detect = vi.fn(async () => ({
    ok: true as const,
    candidate: options.detectCandidate(),
  }));

  const pandaStage = {
    app: { ping: vi.fn(async () => ({ ok: true, pong: true })) },
    project: {
      chooseDirectory: vi.fn(async () => ({
        status: 'selected' as const,
        projectRoot: PROJECT_A_ROOT,
      })),
      openFolder: vi.fn(async () => ({ ok: true as const })),
      confirmSwitch: vi.fn(async () => ({ outcome: 'discarded' as const })),
      create: vi.fn(),
      createAt: vi.fn(),
      open: vi.fn(async ({ projectRoot }: { projectRoot: string }) => {
        const project = options.openProject(projectRoot);
        return {
          ok: true as const,
          value: {
            projectRoot,
            projectFilePath: `${projectRoot}\\project.json`,
            project,
            migrated: false,
            sourceVersion: PROJECT_SCHEMA_VERSION,
          },
        };
      }),
      save: vi.fn(async ({ project, projectRoot }: ProjectSaveRequest): Promise<ProjectOperationResponse> => ({
        ok: true,
        value: { project, projectRoot, projectFilePath: `${projectRoot}/project.json`, migrated: false, sourceVersion: PROJECT_SCHEMA_VERSION },
      })),
    },
    assets: {
      choose: vi.fn(),
      importDropped: vi.fn(),
      refreshMetadata: vi.fn(),
      cancelMetadata: vi.fn(async () => ({ cancelled: true })),
      delete: vi.fn(),
      readThumbnail: vi.fn(async () => ({
        ok: true as const,
        value: {
          kind: 'thumbnail' as const,
          status: 'ready' as const,
          dataUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        },
      })),
      readCanvasImage: vi.fn(),
      readAudio: vi.fn(),
      analyzeDialogueSilence: vi.fn(async () => null),
      getAudioInfo: vi.fn(),
    },
    recentProjects: {
      list: vi.fn(async () => ({
        ok: true as const,
        entries: [
          {
            projectRoot: PROJECT_A_ROOT,
            projectId: PROJECT_A.id,
            name: PROJECT_A.name,
            lastOpenedAt: '2026-07-24T00:00:00.000Z',
            available: true,
          },
        ],
      })),
      open: vi.fn(
        async ({ projectRoot }: { projectRoot: string; expectedProjectId: string }) => {
          const project = options.openProject(projectRoot);
          return {
            ok: true as const,
            document: {
              projectRoot,
              projectFilePath: `${projectRoot}\\project.json`,
              project,
              migrated: false,
              sourceVersion: PROJECT_SCHEMA_VERSION,
            },
          };
        },
      ),
      remove: vi.fn(),
      relocate: vi.fn(),
    },
    autosave: {
      track: vi.fn(async () => ({ ok: true as const })),
      update: autosaveUpdate,
      stop: vi.fn(async () => ({ ok: true as const })),
      onError: vi.fn(() => () => undefined),
    },
    nativeClose: {
      onSyncRequest: vi.fn(() => () => undefined),
      respondSync: vi.fn(),
    },
    recovery: {
      detect,
      restore,
      ignore: vi.fn(async () => ({ ok: true as const, retained: true as const })),
      discard,
      copyProtected: vi.fn(),
    },
    export: {
      startFormal: vi.fn(),
      cancel: vi.fn(async () => ({ accepted: true })),
      revealOutput: vi.fn(async () => ({ opened: true })),
      onUpdate: vi.fn(() => () => undefined),
    },
    exportPreparation: {
      selectOutput: vi.fn(async () => ({ status: 'cancelled' as const })),
      prepare: vi.fn(),
      cancel: vi.fn(async () => ({ accepted: true })),
      discard: vi.fn(async () => ({ discarded: true })),
      getSnapshotRetryStatus: vi.fn(async () => ({ available: false })),
    },
    templates: {
      list: vi.fn(async () => ({ ok: true as const, templates: [] })),
      save: vi.fn(),
      createProject: vi.fn(),
      delete: vi.fn(),
    },
    fla: {
      queryPending: vi.fn(async () => ({ ok: true as const, status: 'none' })),
    },
  };

  return { pandaStage, restore, discard, autosaveUpdate, detect };
}

// Full EditorShell mounting and repeated dock layout changes can exceed 5 s under Windows CI contention.
const FULL_SHELL_FLOW_TIMEOUT_MS = 15_000;

describe('Recovery confirmation target binding in EditorShell (#1611 R09)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    installDomShims();
    editorProjectStore.clear();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
        await flushMicrotasks();
      });
      root = null;
    }
    container?.remove();
    container = null;
    editorProjectStore.clear();
    selectionStore.clear();
    delete (window as { pandaStage?: unknown }).pandaStage;
  });

  it('selects the exact historical row and reconciles a lost copy reply without replaying it', async () => {
    const recovered = makeCandidate(PROJECT_A, PROJECT_A_ROOT, 1000, true);
    const historical = { recoveryFilePath: recovered.recoveryFilePath, savedAtMs: 1000,
      staleAgainstFormal: true, snapshotSha256: 'a'.repeat(64) };
    const other = { ...historical, savedAtMs: 2000, recoveryFilePath: historical.recoveryFilePath.replace('.1000.', '.2000.'),
      snapshotSha256: 'b'.repeat(64) };
    let activeRoot = PROJECT_A_ROOT;
    const { pandaStage } = createWindowMock({
      openProject: projectRoot => { activeRoot = projectRoot; return activeRoot === PROJECT_A_ROOT ? PROJECT_A : PROJECT_B; },
      detectCandidate: () => activeRoot === PROJECT_A_ROOT ? { ...recovered, protectedVersion: true, protectedVersions: [historical, other] } : null,
    });
    const successful = (name: string) => ({ ok: true, value: { project: { ...PROJECT_A, name } } });
    pandaStage.recovery.copyProtected.mockRejectedValueOnce(new Error('lost reply'))
      .mockResolvedValueOnce(successful('Other')).mockResolvedValueOnce(successful('Historic'));
    (window as { pandaStage?: unknown }).pandaStage = pandaStage;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(createElement(EditorShell)); await flushMicrotasks(); });
    await act(async () => vi.dynamicImportSettled());
    const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    const click = async (element: HTMLElement) => { expect(element).not.toBeNull(); await act(async () => { element.click(); await flushMicrotasks(12); }); };
    await click(byId('open-project'));
    const snapshot = editorProjectStore.getSnapshot();
    const copyButton = (index = 0) => [...container!.querySelectorAll<HTMLButtonElement>('.recovery-prompt button')]
      .filter(button => button.textContent?.trim() === '保存独立副本')[index]!;
    const fill = async (name: string) => act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      for (const [id, value] of [['new-project-parent-directory', 'D:/copies'], ['new-project-name', name]]) {
        const input = byId(id!);
        set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await flushMicrotasks();
    });
    await click(copyButton());
    await act(async () => vi.dynamicImportSettled());
    await fill('Historic');
    await click(byId('new-project-confirm'));
    const first = pandaStage.recovery.copyProtected.mock.calls[0]![0];
    expect(first).toMatchObject({ recoveryFilePath: historical.recoveryFilePath, savedAtMs: historical.savedAtMs, snapshotSha256: historical.snapshotSha256, projectId: PROJECT_A.id, projectRoot: PROJECT_A_ROOT,
      parentDirectory: 'D:/copies', projectName: 'Historic', action: 'copy' });
    expect(byId('new-project-confirm').textContent).toBe('核对原副本');
    await click(byId('new-project-cancel'));
    // A different legal row remains independently writable while the first
    // exact operation is unknown.
    await click(copyButton(1));
    await act(async () => vi.dynamicImportSettled());
    await fill('Other');
    await click(byId('new-project-confirm'));
    const second = pandaStage.recovery.copyProtected.mock.calls[1]![0];
    expect(second).toMatchObject({ recoveryFilePath: other.recoveryFilePath, snapshotSha256: other.snapshotSha256,
      projectName: 'Other', action: 'copy' });
    // Once the source banner disappears, the shell-owned exact operation is
    // still accessible from the independent pending status surface.
    await click(byId('recovery-banner-close'));
    expect(byId('recovery-candidate-banner')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => {
      byId('workbench-file-menu').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await flushMicrotasks();
    });
    await click(byId('quick-action-home'));
    pandaStage.project.chooseDirectory.mockResolvedValueOnce({ status: 'selected', projectRoot: PROJECT_B_ROOT });
    await click(byId('open-project'));
    const nextSnapshot = editorProjectStore.getSnapshot();
    expect(nextSnapshot?.projectRoot).toBe(PROJECT_B_ROOT);
    expect(byId('recovery-candidate-banner')).toBeNull();
    await click(byId('historical-copy-pending').querySelector('button')!);
    expect((byId('new-project-name') as HTMLInputElement).value).toBe('Historic');
    expect((byId('new-project-name') as HTMLInputElement).disabled).toBe(true);
    await click(byId('new-project-confirm'));
    expect(pandaStage.recovery.copyProtected.mock.calls).toEqual([[first], [second], [{ ...first, action: 'inspect' }]]);
    expect(byId('historical-copy-pending')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(nextSnapshot);
  }, FULL_SHELL_FLOW_TIMEOUT_MS);

  it('#1690 preserves editing through Project Center and retries a failed save-and-close', async () => {
    const { pandaStage } = createWindowMock({
      openProject: () => PROJECT_A,
      detectCandidate: () => null,
    });
    (window as { pandaStage?: unknown }).pandaStage = pandaStage;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(EditorShell));
      await flushMicrotasks();
    });
    await act(async () => vi.dynamicImportSettled());
    const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const click = async (id: string) => {
      const element = byTestId(id);
      expect(element, id).not.toBeNull();
      await act(async () => {
        element!.click();
        await flushMicrotasks(12);
      });
    };
    await click('open-project');
    const shot = PROJECT_A.shots[0]!;
    const layer = shot.layers.find((candidate) => candidate.id !== shot.backgroundLayerId)!;
    await act(async () => {
      shotStore.select(shot.id);
      selectionStore.select(layer.id);
      editorProjectStore.updateProject({ ...PROJECT_A, name: 'Unsaved roundtrip' }, 'Rename project');
      await flushMicrotasks();
    });
    const snapshot = editorProjectStore.getSnapshot();
    const history = editorProjectStore.history.getSnapshot();
    expect(snapshot?.dirty).toBe(true);
    expect(history.undoCount).toBe(1);
    expect(selectionStore.getSelectedLayerId()).toBe(layer.id);
    const openFileMenu = async () => {
      const menu = byTestId('workbench-file-menu');
      expect(menu).not.toBeNull();
      await act(async () => {
        menu!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await flushMicrotasks();
      });
    };
    await openFileMenu();
    await click('quick-action-home');
    expect(byTestId('project-center-current-project')?.textContent).toContain('Unsaved roundtrip');
    await click('return-to-editor');
    expect(byTestId('editor-body')).not.toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);
    expect(shotStore.getCurrentShotId()).toBe(shot.id);
    expect(selectionStore.getSelectedLayerId()).toBe(layer.id);
    expect(pandaStage.project.open).toHaveBeenCalledOnce();

    pandaStage.project.save.mockResolvedValueOnce({
      ok: false, error: { code: 'SAVE_FAILED', message: '测试磁盘写入失败', projectRoot: PROJECT_A_ROOT },
    });
    await openFileMenu();
    await click('quick-action-close');
    await click('close-confirm-save');
    expect(byTestId('close-confirm-status')?.textContent).toContain('测试磁盘写入失败');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot()).toEqual(history);

    await click('close-confirm-save');
    expect(pandaStage.project.save).toHaveBeenCalledTimes(2);
    expect(editorProjectStore.getSnapshot()).toBeNull();
    expect(byTestId('close-confirm-dialog')).toBeNull();
    expect(byTestId('project-center-current-project')).toBeNull();
  }, FULL_SHELL_FLOW_TIMEOUT_MS);

  it('auto-invalidates dirty overwrite confirmation on edit or candidate switch in real EditorShell and executes only for stable target', async () => {
    const candidateA1 = makeCandidate(
      { ...PROJECT_A, name: 'Recovery Snapshot A1' },
      PROJECT_A_ROOT,
      4_102_444_800_000,
    );
    const candidateA2 = makeCandidate(
      { ...PROJECT_A, name: 'Recovery Snapshot A2' },
      PROJECT_A_ROOT,
      4_102_444_860_000,
    );
    const adoptionToken = '22222222-3333-4444-8555-666666666666';
    let currentCandidate: RecoveryCandidate | null = candidateA1;

    const { pandaStage, restore, autosaveUpdate } = createWindowMock({
      openProject: () => PROJECT_A,
      detectCandidate: () => currentCandidate,
      restoreToken: adoptionToken,
    });
    (window as { pandaStage?: unknown }).pandaStage = pandaStage;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(EditorShell));
      await flushMicrotasks();
    });
    await act(async () => vi.dynamicImportSettled());

    // Open Project A through the real launcher "打开项目" button so EditorShell opens & detects candidateA1.
    const openBtn = container.querySelector(
      '[data-testid="open-project"]',
    ) as HTMLButtonElement | null;
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn!.click();
      await flushMicrotasks(12);
    });

    expect(editorProjectStore.getSnapshot()?.projectRoot).toBe(PROJECT_A_ROOT);
    expect(container.querySelector('.recovery-prompt')).not.toBeNull();

    // Create dirty edit B (revision 1), then click 「恢复」 -> dirty conflict confirmation appears.
    await act(async () => {
      editorProjectStore.updateProject(
        { ...PROJECT_A, name: 'Unsaved Edit B1' },
        'Edit B1',
      );
      await flushMicrotasks();
    });
    const restoreButton = [...container.querySelectorAll('.recovery-prompt button')].find(
      (btn) => btn.textContent?.trim() === '恢复',
    ) as HTMLButtonElement;
    expect(restoreButton).not.toBeUndefined();
    await act(async () => {
      restoreButton.click();
      await flushMicrotasks();
    });
    expect(
      container.querySelector('[data-testid="recovery-dirty-conflict"]'),
    ).not.toBeNull();
    expect(restore).not.toHaveBeenCalled();

    // 1. User performs another edit (revision advances 1 -> 2): old overwrite confirmation MUST auto-invalidate!
    await act(async () => {
      editorProjectStore.updateProject(
        { ...PROJECT_A, name: 'Unsaved Edit B2' },
        'Edit B2',
      );
      await flushMicrotasks();
    });
    expect(
      container.querySelector('[data-testid="recovery-dirty-conflict"]'),
    ).toBeNull();
    expect(restore).not.toHaveBeenCalled();

    // 2. Re-open confirmation at rev=2 bound to candidateA1, then a background formal transaction save triggers automatic redetect switching to candidateA2 -> old confirmation auto-invalidates!
    const restoreButton2 = [...container.querySelectorAll('.recovery-prompt button')].find(
      (btn) => btn.textContent?.trim() === '恢复',
    ) as HTMLButtonElement;
    await act(async () => {
      restoreButton2.click();
      await flushMicrotasks();
    });
    expect(
      container.querySelector('[data-testid="recovery-dirty-conflict"]'),
    ).not.toBeNull();

    currentCandidate = candidateA2;
    await act(async () => {
      editorProjectStore.markSaved(editorProjectStore.getSnapshot()!.project, 2);
      await flushMicrotasks(12);
    });
    expect(
      container.querySelector('[data-testid="recovery-dirty-conflict"]'),
    ).toBeNull();
    expect(restore).not.toHaveBeenCalled();

    // 3. Make a dirty edit B3 at rev=3, then confirm overwrite on stable candidateA2 -> executes restore for A2 and propagates adoptionToken!
    await act(async () => {
      editorProjectStore.updateProject(
        { ...PROJECT_A, name: 'Unsaved Edit B3' },
        'Edit B3',
      );
      await flushMicrotasks();
    });
    const restoreButton3 = [...container.querySelectorAll('.recovery-prompt button')].find(
      (btn) => btn.textContent?.trim() === '恢复',
    ) as HTMLButtonElement;
    await act(async () => {
      restoreButton3.click();
      await flushMicrotasks();
    });
    const confirmOverwriteBtn = container.querySelector(
      '[data-testid="recovery-conflict-confirm"]',
    ) as HTMLButtonElement;
    expect(confirmOverwriteBtn).not.toBeNull();
    await act(async () => {
      confirmOverwriteBtn.click();
      await flushMicrotasks(12);
    });

    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith({
      projectRoot: PROJECT_A_ROOT,
      recoveryFilePath: candidateA2.recoveryFilePath,
    });
    expect(editorProjectStore.getSnapshot()).toMatchObject({
      project: { name: 'Recovery Snapshot A2' },
      dirty: true,
    });
    expect(container.querySelector('.recovery-prompt')).toBeNull();
    expect(autosaveUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        adoptedRecoveryFilePath: candidateA2.recoveryFilePath,
        adoptedRecoveryToken: adoptionToken,
      }),
    );
  }, FULL_SHELL_FLOW_TIMEOUT_MS);

  it('auto-invalidates stale discard confirmation when candidate changes in real EditorShell and deletes only the explicitly confirmed target', async () => {
    const staleA1 = makeCandidate(
      { ...PROJECT_A, name: 'Stale A1' },
      PROJECT_A_ROOT,
      4_102_444_800_000,
      true,
    );
    const staleA2 = makeCandidate(
      { ...PROJECT_A, name: 'Stale A2' },
      PROJECT_A_ROOT,
      4_102_444_860_000,
      true,
    );
    let currentCandidate: RecoveryCandidate | null = staleA1;

    const { pandaStage, discard } = createWindowMock({
      openProject: () => PROJECT_A,
      detectCandidate: () => currentCandidate,
    });
    (window as { pandaStage?: unknown }).pandaStage = pandaStage;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(createElement(EditorShell));
      await flushMicrotasks();
    });
    await act(async () => vi.dynamicImportSettled());

    const openBtn = container.querySelector(
      '[data-testid="open-project"]',
    ) as HTMLButtonElement | null;
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn!.click();
      await flushMicrotasks(12);
    });

    const requestDiscardBtn = container.querySelector(
      '[data-testid="recovery-discard-request"]',
    ) as HTMLButtonElement;
    expect(requestDiscardBtn).not.toBeNull();
    await act(async () => {
      requestDiscardBtn.click();
      await flushMicrotasks();
    });
    expect(
      container.querySelector('[data-testid="recovery-discard-confirm"]'),
    ).not.toBeNull();

    // Candidate switches to staleA2 via re-detect -> previous discard confirmation for staleA1 MUST invalidate!
    currentCandidate = staleA2;
    const redetectBtn = container.querySelector(
      '[data-testid="recovery-redetect"]',
    ) as HTMLButtonElement;
    await act(async () => {
      redetectBtn.click();
      await flushMicrotasks(12);
    });
    expect(
      container.querySelector('[data-testid="recovery-discard-confirm"]'),
    ).toBeNull();
    expect(discard).not.toHaveBeenCalled();

    // Explicitly re-request and confirm discard on staleA2 -> deletes ONLY staleA2.
    const requestDiscardBtn2 = container.querySelector(
      '[data-testid="recovery-discard-request"]',
    ) as HTMLButtonElement;
    await act(async () => {
      requestDiscardBtn2.click();
      await flushMicrotasks();
    });
    const confirmDiscardBtn = container.querySelector(
      '[data-testid="recovery-discard-confirm"]',
    ) as HTMLButtonElement;
    expect(confirmDiscardBtn).not.toBeNull();
    await act(async () => {
      confirmDiscardBtn.click();
      await flushMicrotasks(12);
    });

    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith({
      projectRoot: PROJECT_A_ROOT,
      recoveryFilePath: staleA2.recoveryFilePath,
    });
    expect(container.querySelector('.recovery-prompt')).toBeNull();
    expect(editorProjectStore.getSnapshot()?.project.name).toBe(PROJECT_A.name);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  });

  it('rejects stale expectedTarget at execution time across candidate change, revision edit, and project switch', async () => {
    const candidateA1 = makeCandidate(
      { ...PROJECT_A, name: 'Candidate A1' },
      PROJECT_A_ROOT,
      4_102_444_800_000,
    );
    const candidateA2 = makeCandidate(
      { ...PROJECT_A, name: 'Candidate A2' },
      PROJECT_A_ROOT,
      4_102_444_860_000,
    );
    const candidateB = makeCandidate(
      { ...PROJECT_B, name: 'Candidate B' },
      PROJECT_B_ROOT,
      4_102_444_900_000,
    );
    let activeCandidate: RecoveryCandidate | null = candidateA1;

    const store = new EditorProjectStore();
    const restore = vi.fn(async () => ({
      ok: true as const,
      candidate: activeCandidate!,
    }));
    const discard = vi.fn(async () => ({
      ok: true as const,
      discarded: true as const,
    }));
    const sessionApi: ProjectSessionApi = {
      open: vi.fn(async (projectRoot) => ({
        ok: true as const,
        value: {
          projectRoot,
          projectFilePath: `${projectRoot}\\project.json`,
          project: projectRoot === PROJECT_B_ROOT ? PROJECT_B : PROJECT_A,
          migrated: false,
          sourceVersion: PROJECT_SCHEMA_VERSION,
        },
      })),
      openRecent: vi.fn(),
      track: vi.fn(async () => ({ ok: true as const })),
      stop: vi.fn(async () => ({ ok: true as const })),
      detect: vi.fn(async (projectRoot) => ({
        ok: true as const,
        candidate: projectRoot === PROJECT_B_ROOT ? candidateB : activeCandidate,
      })),
      confirmSwitch: vi.fn(async () => ({ outcome: 'discarded' as const })),
    };
    const session = new EditorShellSession({
      store,
      sessionApi,
      autosaveApi: {
        update: vi.fn(async () => ({ ok: true as const })),
        onError: vi.fn(() => () => undefined),
      },
      recoveryApi: {
        restore,
        ignore: vi.fn(async () => ({ ok: true as const, retained: true as const })),
        discard,
      },
      projectSaveApi: { save: vi.fn() },
    });

    await session.switchProject(PROJECT_A_ROOT);
    store.updateProject({ ...PROJECT_A, name: 'Dirty B1' }, 'Edit B1');
    const conflict = await session.restoreRecovery();
    expect(conflict).toMatchObject({ ok: false, conflict: 'dirty' });
    const targetA1Rev1 = 'target' in conflict ? conflict.target : undefined;
    expect(targetA1Rev1).toBeDefined();

    // 1. Revision edit invalidates restore targetA1Rev1.
    store.updateProject({ ...PROJECT_A, name: 'Dirty B2' }, 'Edit B2');
    const beforeHistory = store.history.getSnapshot().undoCount;
    await expect(
      session.restoreRecovery({
        allowDirtyOverwrite: true,
        expectedTarget: targetA1Rev1,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'RECOVERY_CONTEXT_CHANGED' },
    });
    expect(restore).not.toHaveBeenCalled();
    expect(store.getSnapshot()?.project.name).toBe('Dirty B2');
    expect(store.history.getSnapshot().undoCount).toBe(beforeHistory);

    // 2. Candidate switch via background redetect invalidates discard target bound to A1.
    const discardTargetA1 = createRecoveryConfirmationTarget(
      candidateA1,
      store.getSnapshot()!,
      store.getProjectInstanceId(),
      false,
    );
    activeCandidate = candidateA2;
    await session.redetectRecovery();
    await expect(
      session.discardRecovery({ expectedTarget: discardTargetA1 }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'RECOVERY_CONTEXT_CHANGED' },
    });
    expect(discard).not.toHaveBeenCalled();

    // 3. Project switch invalidates targets from Project A.
    const discardTargetA2 = createRecoveryConfirmationTarget(
      candidateA2,
      store.getSnapshot()!,
      store.getProjectInstanceId(),
      false,
    );
    await session.switchProject(PROJECT_B_ROOT);
    await expect(
      session.discardRecovery({ expectedTarget: discardTargetA2 }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'RECOVERY_CONTEXT_CHANGED' },
    });
    expect(discard).not.toHaveBeenCalled();
    expect(session.getSnapshot().recoveryCandidate).toEqual(candidateB);
  });
});
