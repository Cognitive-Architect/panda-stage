// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type {
  ProjectResourceImportApplyResponse,
  ProjectResourceImportChooseResponse,
  ProjectResourceImportOption,
  ProjectResourceImportPreviewResponse,
} from '../../src/shared/project-resource-import-api';

const PROJECT_ROOT = 'D:/sync02-target.pandastage';
const SOURCE_TOKEN = '15290000-0000-4000-8000-0000000000bb';
const SOURCE_CHARACTER_ID = '15290000-0000-4000-8000-0000000000c1';
const TARGET_CHARACTER_ID = '15290000-0000-4000-8000-0000000000c2';

const OPTIONS = [
  {
    kind: 'character',
    id: SOURCE_CHARACTER_ID,
    name: '角色甲',
    supported: true,
    mode: 'single-image',
    dependencyAnimationCount: 0,
    dependencyAssetCount: 1,
  },
] as unknown as ProjectResourceImportOption[];

type PreviewOk = Extract<ProjectResourceImportPreviewResponse, { ok: true }>;

function previewResponse(): PreviewOk {
  return {
    ok: true,
    selectedCount: 1,
    characterCount: 1,
    animationCount: 0,
    assetCount: 2,
    templateCount: 0,
    subtitleStyleCount: 0,
    reusableAssetCount: 2,
    newFileCount: 0,
    reusedCharacterCount: 1,
    reusedAnimationCount: 0,
    reusableDefinitions: [
      {
        kind: 'character',
        sourceId: SOURCE_CHARACTER_ID,
        sourceName: '角色甲',
        targetId: TARGET_CHARACTER_ID,
        targetName: '目标角色甲',
      },
    ],
    effectiveReusedDefinitions: [
      {
        kind: 'character',
        sourceId: SOURCE_CHARACTER_ID,
        sourceName: '角色甲',
        targetId: TARGET_CHARACTER_ID,
        targetName: '目标角色甲',
      },
    ],
    reuseDiagnostics: [],
    nameConflicts: [],
    issues: [],
  };
}

function applyResponse(): ProjectResourceImportApplyResponse {
  const snapshot = editorProjectStore.getSnapshot()!;
  return {
    ok: true,
    status: 'completed',
    projectRoot: snapshot.projectRoot,
    projectId: snapshot.project.id,
    openInstanceId: editorProjectStore.getProjectInstanceId()!,
    project: snapshot.project,
    baseRevision: snapshot.revision,
    savedRevision: snapshot.revision,
    sourceProjectName: '来源工程',
    importedAssets: [],
    reusedAssetIds: [
      '15290000-0000-4000-8000-0000000000d1',
      '15290000-0000-4000-8000-0000000000d2',
    ],
    importedAnimations: [],
    reusedAnimationIds: [],
    importedCharacters: [],
    reusedCharacterIds: [TARGET_CHARACTER_ID],
    importedVoiceProfiles: [],
    createdShotIds: [],
    nameConflicts: [],
  };
}

describe('SYNC-02 docked resource bar import entries', () => {
  let root: Root;
  let container: HTMLDivElement;
  const chooseSource = vi.fn<
    () => Promise<ProjectResourceImportChooseResponse>
  >(async () => ({ ok: true, status: 'cancelled' }));
  const preview = vi.fn(async () => previewResponse());
  const apply = vi.fn(async () => applyResponse());
  const chooseFiles = vi.fn(async () => ({ ok: true as const, status: 'cancelled' as const }));

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    editorProjectStore.open(
      PROJECT_ROOT,
      migrateProject(exampleProject as never),
    );
    (window as unknown as Record<string, unknown>).pandaStage = {
      projectResourceImport: { chooseSource, preview, apply },
      assets: {
        choose: chooseFiles,
        readThumbnail: vi.fn(async () => ({
          ok: false,
          error: { message: 'no thumbnail in this test' },
        })),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    chooseFiles.mockClear();
    chooseSource.mockClear();
    preview.mockClear();
    apply.mockClear();
  });

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  function renderDocked(): void {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) throw new Error('expected an open project');
    act(() => {
      root.render(
        createElement(ResourceActivityDock, {
          snapshot,
        }),
      );
    });
  }

  async function openImportMenu(): Promise<HTMLElement[]> {
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="resource-asset-import-menu"]')!;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, button: 0, isPrimary: true, pointerType: 'mouse',
      }));
    });
    return Array.from(document.querySelectorAll<HTMLElement>('.workbench-menu [role="menuitem"]'));
  }

  it('uses the primary button for files and the docked menu for the other import paths', async () => {
    renderDocked();

    const bar = document.querySelector('.workbench-resource-bar');
    expect(bar).not.toBeNull();
    const labels = Array.from(
      bar!.querySelectorAll<HTMLButtonElement>('.workbench-resource-bar > button'),
    ).map((button) => button.getAttribute('aria-label'));
    expect(labels).toEqual(['导入素材', '导入方式']);
    const primary = bar!.querySelector<HTMLButtonElement>('[data-testid="resource-primary-action"]')!;
    await act(async () => primary.click());
    expect(chooseFiles).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ projectRoot: PROJECT_ROOT }));
    expect((await openImportMenu()).map(item => item.textContent)).toEqual(['导入 FLA / XFL', '从其他工程导入']);
  });

  it('opens the source-project chooser without writing to the project', async () => {
    renderDocked();
    const before = editorProjectStore.getSnapshot()!;

    const button = (await openImportMenu()).find(item => item.dataset.testid === 'resource-asset-import-project');
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(chooseSource).toHaveBeenCalledTimes(1);
    expect(chooseSource).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: PROJECT_ROOT }),
    );
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision);
    expect(after.dirty).toBe(false);
  });

  it('carries a real docked import from source choice through reuse preview to Apply', async () => {
    chooseSource.mockResolvedValueOnce({
      ok: true as const,
      status: 'selected' as const,
      sourceToken: SOURCE_TOKEN,
      sourceProjectName: '来源工程',
      items: OPTIONS,
    });
    renderDocked();
    const item = (await openImportMenu()).find(item => item.dataset.testid === 'resource-asset-import-project');

    await act(async () => {
      item!.click();
    });
    await flush();

    const dialog = document.querySelector(
      '[data-testid="project-resource-import-dialog"]',
    );
    expect(dialog).not.toBeNull();
    expect(document.body.textContent).toContain('从“来源工程”导入');

    const checkbox = document.querySelector<HTMLInputElement>(
      '.project-resource-import-item input[type="checkbox"]',
    )!;
    await act(async () => {
      checkbox.click();
    });
    await flush();
    expect(preview).toHaveBeenCalledTimes(1);

    const reuseSelect = document.querySelector<HTMLSelectElement>(
      `[data-testid="project-resource-reuse-select-${SOURCE_CHARACTER_ID}"]`,
    );
    expect(reuseSelect).not.toBeNull();
    await act(async () => {
      reuseSelect!.value = 'reuse';
      reuseSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(preview).toHaveBeenCalledTimes(2);
    expect(preview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reuseDefinitions: [
          {
            kind: 'character',
            sourceId: SOURCE_CHARACTER_ID,
            targetId: TARGET_CHARACTER_ID,
          },
        ],
      }),
    );

    const confirm = document.querySelector<HTMLButtonElement>(
      '[data-testid="project-resource-import-confirm"]',
    )!;
    expect(confirm.disabled).toBe(false);
    expect(apply).not.toHaveBeenCalled();

    await act(async () => {
      confirm.click();
    });
    await flush();

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceToken: SOURCE_TOKEN,
        resources: [{ kind: 'character', id: SOURCE_CHARACTER_ID }],
        reuseDefinitions: [
          {
            kind: 'character',
            sourceId: SOURCE_CHARACTER_ID,
            targetId: TARGET_CHARACTER_ID,
          },
        ],
      }),
    );
    expect(
      document.querySelector('[data-testid="project-resource-import-dialog"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain('重新选择来源可继续');
    expect(document.body.textContent).toContain(
      '已从“来源工程”导入：复用 2 个素材、1 个角色。',
    );
    expect(document.body.textContent).not.toContain('复用未成立');
  });

  it.each([
    { name: 'pure copy', reuse: false, copied: 2, reused: 0, degraded: 0,
      detail: '新增 2 个素材' },
    { name: 'pure reuse', reuse: true, copied: 0, reused: 2, degraded: 0,
      detail: '复用 2 个素材' },
    { name: 'mixed', reuse: true, copied: 1, reused: 1, degraded: 0,
      detail: '新增 1 个素材；复用 1 个素材' },
    { name: 'verification fallback after reuse preview', reuse: true, copied: 1, reused: 1, degraded: 1,
      detail: '新增 1 个素材；复用 1 个素材；有 1 项复用未成立，已按复制导入' },
  ])('reports docked ordinary asset import actual result: $name', async ({ reuse, copied, reused, degraded, detail }) => {
    const images = [
      { id: '15290000-0000-4000-8000-0000000000d1', name: '背景甲', usage: 'background' as const },
      { id: '15290000-0000-4000-8000-0000000000d2', name: '道具乙', usage: 'prop' as const },
    ];
    chooseSource.mockResolvedValueOnce({
      ok: true, status: 'selected', sourceToken: SOURCE_TOKEN, sourceProjectName: '来源工程',
      items: images.map(image => ({
        ...image, kind: 'image', supported: true, hasNameConflict: false,
        dependencyAssetCount: 1, dependencyAnimationCount: 0,
      })),
    });
    const plan = {
      ...previewResponse(), selectedCount: 2, assetCount: 2, characterCount: 0,
      reusedCharacterCount: 0, reusableDefinitions: [], effectiveReusedDefinitions: [],
    };
    preview.mockImplementation(async () => plan);
    apply.mockImplementationOnce(async () => {
      const receipt = applyResponse();
      if (!receipt.ok) throw new Error('expected successful response');
      const existingAssets = receipt.project.assets.filter(asset => asset.kind === 'image').slice(0, 2);
      const importedAssets = existingAssets.slice(0, copied).map((asset, index) => ({
        ...asset, id: `15290000-0000-4000-8000-0000000001d${index}`,
        relativePath: `assets/copied-${index}.png`,
      }));
      return {
        ...receipt,
        savedRevision: receipt.baseRevision + (copied > 0 ? 1 : 0),
        project: { ...receipt.project, assets: [...receipt.project.assets, ...importedAssets] },
        importedAssets, reusedAssetIds: existingAssets.slice(0, reused).map(asset => asset.id),
        reusedCharacterIds: [], degradedAssetReuseCount: degraded,
      };
    });
    try {
      renderDocked();
      const item = (await openImportMenu()).find(item => item.dataset.testid === 'resource-asset-import-project')!;
      await act(async () => item.click());
      await flush();
      const checkboxes = Array.from(document.querySelectorAll<HTMLInputElement>(
        '.project-resource-import-item input[type="checkbox"]',
      ));
      expect(checkboxes).toHaveLength(2);
      await act(async () => { for (const checkbox of checkboxes) checkbox.click(); });
      await flush();
      const reuseCheckbox = document.querySelector<HTMLInputElement>('.project-resource-import-reuse-option input')!;
      if (reuseCheckbox.checked !== reuse) {
        await act(async () => reuseCheckbox.click());
        await flush();
      }
      const confirm = document.querySelector<HTMLButtonElement>('[data-testid="project-resource-import-confirm"]')!;
      expect(confirm.disabled).toBe(false);
      expect(apply).not.toHaveBeenCalled();
      await act(async () => confirm.click());
      await flush();
      expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        resources: images.map(({ id }) => ({ kind: 'image', id })), reuseIdenticalAssets: reuse,
      }));
      expect(document.body.textContent).toContain(`已从“来源工程”导入：${detail}。`);
      if (!degraded) expect(document.body.textContent).not.toContain('复用未成立');
    } finally {
      preview.mockImplementation(async () => previewResponse());
    }
  });

});
