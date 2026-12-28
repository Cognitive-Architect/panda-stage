// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_SCHEMA_VERSION } from '../../src/domain/constants';
import { ProjectResourceImportDialog } from '../../src/renderer/features/assets/ProjectResourceImportDialog';
import type { ProjectResourceImportOption } from '../../src/shared/project-resource-import-api';
import type { EditorProjectSnapshot } from '../../src/renderer/stores/EditorProjectStore';

const TEMPLATE_ID = '14430000-0000-4000-8000-000000000001';

const OPTIONS = [
  {
    kind: 'shot-template',
    id: TEMPLATE_ID,
    name: '开场布景模板',
    supported: true,
    dependencyAssetCount: 3,
    dependencyAnimationCount: 0,
    durationMs: 3_000,
    layerCount: 2,
    audioClipCount: 1,
  },
  {
    kind: 'image',
    id: '14430000-0000-4000-8000-000000000002',
    name: '背景图',
    supported: true,
    usage: 'background',
    dependencyAssetCount: 1,
    dependencyAnimationCount: 0,
  },
] as unknown as ProjectResourceImportOption[];

function buildSnapshot(): EditorProjectSnapshot {
  return {
    projectRoot: 'D:/fake-project',
    revision: 3,
    dirty: false,
    project: {
      id: '14430000-0000-4000-8000-000000000003',
      schemaVersion: PROJECT_SCHEMA_VERSION,
      name: '目标工程',
      assets: [],
      characters: [],
      voices: [],
      subtitleStyles: [],
      shots: [],
    },
  } as unknown as EditorProjectSnapshot;
}

function previewResponse() {
  return {
    ok: true as const,
    selectedCount: 1,
    characterCount: 1,
    animationCount: 0,
    assetCount: 3,
    templateCount: 1,
    subtitleStyleCount: 1,
    reusableAssetCount: 0,
    newFileCount: 3,
    nameConflicts: [],
    issues: [],
  };
}

describe('ProjectResourceImportDialog cross-project Shot templates', () => {
  let root: Root;
  let container: HTMLDivElement;
  const preview = vi.fn(async () => previewResponse());

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    (window as unknown as Record<string, unknown>).pandaStage = {
      projectResourceImport: {
        preview,
        apply: vi.fn(),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    preview.mockClear();
  });

  it('refreshes the exact action request when choosing to leave story names behind', async () => {
    const snapshot = buildSnapshot();
    const actor = { id: '14430000-0000-4000-8000-000000000008', name: '新演员', mode: 'adaptive-parts', parts: [] };
    snapshot.project.characters = [actor] as unknown as typeof snapshot.project.characters;
    const action = { kind: 'character-action' as const, id: TEMPLATE_ID, name: '旧戏中的秘密', supported: true,
      dependencyAssetCount: 0, dependencyAnimationCount: 0, hasNameConflict: false };
    await act(async () => {
      root.render(createElement(ProjectResourceImportDialog, {
        snapshot, session: { sourceToken: '14430000-0000-4000-8000-000000000004', sourceProjectName: '试演', items: [action] },
        onClose: vi.fn(), onImported: vi.fn(),
      }));
    });
    await act(async () => { document.body.querySelector<HTMLButtonElement>('.project-import-card-focus')!.click(); });
    const target = document.body.querySelector<HTMLSelectElement>('.project-import-visual fieldset select')!;
    await act(async () => {
      target.value = actor.id;
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const selection = { kind: action.kind, id: action.id, actionTarget: { characterId: actor.id, partMap: {}, boneMap: {} } };
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ resources: [selection] }));
    const box = document.body.querySelector<HTMLInputElement>('.project-import-visual fieldset input[type="checkbox"]')!;
    expect(box).toBeTruthy();
    await act(async () => { box.click(); });
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ resources: [{ ...selection, motionOnly: true }] }));
    await act(async () => { box.click(); });
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ resources: [selection] }));
  });

  it('lists templates first and previews the selected template as one created Shot', async () => {
    act(() => {
      root.render(
        createElement(ProjectResourceImportDialog, {
          snapshot: buildSnapshot(),
          session: {
            sourceToken: '14430000-0000-4000-8000-000000000004',
            sourceProjectName: '来源工程',
            items: OPTIONS,
          },
          onClose: vi.fn(),
          onImported: vi.fn(),
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('镜头模板');
    expect(document.body.textContent).toContain('3.0 秒');
    expect(document.body.textContent).toContain('2 图层');

    const checkboxes = Array.from(
      document.body.querySelectorAll<HTMLInputElement>(
        '.project-resource-import-item input[type="checkbox"]',
      ),
    );
    expect(checkboxes).toHaveLength(2);
    await act(async () => {
      checkboxes[0]!.click();
      await Promise.resolve();
    });

    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [{ kind: 'shot-template', id: TEMPLATE_ID }],
      }),
    );
    expect(document.body.textContent).toContain('新建 1 个镜头');
    expect(document.body.textContent).toContain('预计复制 3 个素材文件');
  });
});
