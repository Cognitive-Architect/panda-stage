// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { ProjectResourceImportDialog } from '../../src/renderer/features/assets/ProjectResourceImportDialog';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type {
  ProjectResourceImportApplyResponse,
  ProjectResourceImportOption,
  ProjectResourceImportPreviewResponse,
} from '../../src/shared/project-resource-import-api';

const PROJECT_ROOT = 'D:/issue1529-target.pandastage';
const TARGET_CHARACTER_ID = '15290000-0000-4000-8000-000000000009';

const OPTIONS = [
  {
    kind: 'character',
    id: '15290000-0000-4000-8000-000000000001',
    name: '角色甲',
    supported: true,
    mode: 'single-image',
    dependencyAnimationCount: 0,
    dependencyAssetCount: 1,
  },
  {
    kind: 'character',
    id: '15290000-0000-4000-8000-000000000002',
    name: '角色乙',
    supported: true,
    mode: 'single-image',
    dependencyAnimationCount: 0,
    dependencyAssetCount: 1,
  },
] as unknown as ProjectResourceImportOption[];

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

type PreviewOk = Extract<ProjectResourceImportPreviewResponse, { ok: true }>;

function okPreview(selectedCount: number): PreviewOk {
  return {
    ok: true,
    selectedCount,
    characterCount: selectedCount,
    animationCount: 0,
    assetCount: selectedCount,
    templateCount: 0,
    subtitleStyleCount: 0,
    reusableAssetCount: 0,
    newFileCount: selectedCount,
    reusedCharacterCount: 0,
    reusedAnimationCount: 0,
    reusableDefinitions: [],
    effectiveReusedDefinitions: [],
    reuseDiagnostics: [],
    nameConflicts: [],
    issues: [],
  };
}

function failedPreview(message: string): ProjectResourceImportPreviewResponse {
  return {
    ok: false,
    error: {
      code: 'PROJECT_RESOURCE_OPERATION_FAILED',
      message,
      projectRoot: PROJECT_ROOT,
    },
  };
}

function okApply(project: unknown): ProjectResourceImportApplyResponse {
  const snapshot = editorProjectStore.getSnapshot()!;
  return {
    ok: true,
    status: 'completed',
    projectRoot: snapshot.projectRoot,
    projectId: snapshot.project.id,
    openInstanceId: editorProjectStore.getProjectInstanceId()!,
    project: project as never,
    baseRevision: snapshot.revision,
    savedRevision: snapshot.revision,
    sourceProjectName: '来源工程',
    importedAssets: [],
    reusedAssetIds: [],
    importedAnimations: [],
    reusedAnimationIds: [],
    importedCharacters: [],
    reusedCharacterIds: [],
    importedVoiceProfiles: [],
    createdShotIds: [],
    nameConflicts: [],
  };
}

describe('Issue #1529 P2-01: preview/Apply consistency', () => {
  let root: Root;
  let container: HTMLDivElement;
  let pendingPreviews: Deferred<ProjectResourceImportPreviewResponse>[];
  const apply = vi.fn<() => Promise<ProjectResourceImportApplyResponse>>();
  const onImported = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    pendingPreviews = [];
    apply.mockReset();
    onImported.mockReset();
    onClose.mockReset();
    editorProjectStore.open(
      PROJECT_ROOT,
      migrateProject(exampleProject as never),
    );
    apply.mockImplementation(async () =>
      okApply(editorProjectStore.getSnapshot()!.project),
    );
    (window as unknown as Record<string, unknown>).pandaStage = {
      projectResourceImport: {
        preview: vi.fn(() => {
          const request = deferred<ProjectResourceImportPreviewResponse>();
          pendingPreviews.push(request);
          return request.promise;
        }),
        apply,
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderDialog(): void {
    act(() => {
      root.render(
        createElement(ProjectResourceImportDialog, {
          snapshot: editorProjectStore.getSnapshot()!,
          session: {
            sourceToken: '15290000-0000-4000-8000-0000000000aa',
            sourceProjectName: '来源工程',
            items: OPTIONS,
          },
          onClose,
          onImported,
        }),
      );
    });
  }

  function checkboxes(): HTMLInputElement[] {
    return Array.from(
      document.querySelectorAll<HTMLInputElement>(
        '.project-resource-import-item input[type="checkbox"]',
      ),
    );
  }

  function confirmButton(): HTMLButtonElement {
    return document.querySelector<HTMLButtonElement>(
      '[data-testid="project-resource-import-confirm"]',
    )!;
  }

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('keeps Apply disabled while the first preview is still pending', async () => {
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();

    expect(pendingPreviews).toHaveLength(1);
    expect(
      document.querySelector(
        '[data-testid="project-resource-import-preview-pending"]',
      ),
    ).not.toBeNull();
    expect(confirmButton().disabled).toBe(true);

    await act(async () => {
      pendingPreviews[0]!.resolve(okPreview(1));
      await Promise.resolve();
    });
    expect(confirmButton().disabled).toBe(false);
  });

  it('drops a late preview from an older selection instead of authorizing it', async () => {
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();
    expect(pendingPreviews).toHaveLength(1);

    await act(async () => {
      checkboxes()[1]!.click();
    });
    await flush();
    expect(pendingPreviews).toHaveLength(2);
    expect(confirmButton().disabled).toBe(true);

    // Older response arrives after the newer request started: ignore it.
    await act(async () => {
      pendingPreviews[0]!.resolve(okPreview(1));
      await Promise.resolve();
    });
    expect(confirmButton().disabled).toBe(true);
    expect(document.body.textContent).not.toContain('已选 1 项');

    await act(async () => {
      pendingPreviews[1]!.resolve(okPreview(2));
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('已选 2 项');
    expect(confirmButton().disabled).toBe(false);
  });

  it('suspends Apply immediately when the selection changes after a valid preview', async () => {
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();
    await act(async () => {
      pendingPreviews[0]!.resolve(okPreview(1));
      await Promise.resolve();
    });
    expect(confirmButton().disabled).toBe(false);

    await act(async () => {
      checkboxes()[1]!.click();
    });
    // No flush yet: the old preview must already be unusable.
    expect(confirmButton().disabled).toBe(true);
    confirmButton().click();
    expect(apply).not.toHaveBeenCalled();

    await flush();
    await act(async () => {
      pendingPreviews[1]!.resolve(okPreview(2));
      await Promise.resolve();
    });
    expect(confirmButton().disabled).toBe(false);
  });

  it('requires a fresh preview after the reuse mode changes', async () => {
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();

    const reusable = {
      kind: 'character' as const,
      sourceId: OPTIONS[0]!.id,
      sourceName: '角色甲',
      targetId: TARGET_CHARACTER_ID,
      targetName: '目标角色甲',
    };
    const preview = okPreview(1);
    preview.reusableDefinitions = [reusable];
    preview.effectiveReusedDefinitions = [reusable];
    await act(async () => {
      pendingPreviews[0]!.resolve(preview);
      await Promise.resolve();
    });
    expect(confirmButton().disabled).toBe(false);

    const reuseSelect = document.querySelector<HTMLSelectElement>(
      `[data-testid="project-resource-reuse-select-${OPTIONS[0]!.id}"]`,
    )!;
    await act(async () => {
      reuseSelect.value = 'reuse';
      reuseSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // The old copy-mode preview must not authorize the new reuse request.
    expect(confirmButton().disabled).toBe(true);
    confirmButton().click();
    expect(apply).not.toHaveBeenCalled();

    await flush();
    expect(pendingPreviews).toHaveLength(2);
    await act(async () => {
      pendingPreviews[1]!.resolve(preview);
      await Promise.resolve();
    });
    expect(confirmButton().disabled).toBe(false);
  });

  it('shows a retry path after a failed preview and only enables Apply on success', async () => {
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();
    await act(async () => {
      pendingPreviews[0]!.resolve(failedPreview('依赖检查失败'));
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('依赖检查失败');
    expect(confirmButton().disabled).toBe(true);
    const retry = document.querySelector<HTMLButtonElement>(
      '[data-testid="project-resource-import-preview-retry"]',
    );
    expect(retry).not.toBeNull();

    await act(async () => {
      retry!.click();
    });
    await flush();
    expect(pendingPreviews).toHaveLength(2);
    expect(confirmButton().disabled).toBe(true);

    await act(async () => {
      pendingPreviews[1]!.resolve(okPreview(1));
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain('依赖检查失败');
    expect(confirmButton().disabled).toBe(false);
  });

  it('submits the current selection once through Apply and reports the result', async () => {
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();
    await act(async () => {
      pendingPreviews[0]!.resolve(okPreview(1));
      await Promise.resolve();
    });

    await act(async () => {
      confirmButton().click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceToken: '15290000-0000-4000-8000-0000000000aa',
        resources: [{ kind: 'character', id: OPTIONS[0]!.id }],
      }),
    );
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('does not Apply or write on cancellation (reply late: %s)', async (late) => {
    const before = editorProjectStore.getSnapshot()!;
    renderDialog();
    await act(async () => {
      checkboxes()[0]!.click();
    });
    await flush();
    if (!late) await act(async () => {
      pendingPreviews[0]!.resolve(okPreview(1));
      await Promise.resolve();
    });
    expect(apply).not.toHaveBeenCalled();

    const cancel = document.querySelector<HTMLButtonElement>(
      '.project-resource-import-cancel',
    )!;
    await act(async () => {
      cancel.click();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    // The host removes the closed dialog before the pending read settles.
    // A late reply cannot submit or change the target snapshot.
    if (late) {
      await act(async () => root.render(null));
      await act(async () => pendingPreviews[0]!.resolve(okPreview(1)));
    }
    expect(onImported).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision);
    expect(after.dirty).toBe(before.dirty);
  });
});
