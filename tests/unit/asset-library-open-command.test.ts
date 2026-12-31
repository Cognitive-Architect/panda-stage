// @vitest-environment happy-dom
import { act, createElement, useRef, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject, ProjectSchema, type Project } from '../../src/domain';
import { ResourceActivityDock, type ResourceCommands } from '../../src/renderer/shell/ResourceActivityDock';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => current.unmount());
  }
  container?.remove();
  container = null;
  editorProjectStore.clear();
  vi.unstubAllGlobals();
});

const animationId = '17250000-0000-4000-8000-000000000010';
const animationFrameAssetId = '17250000-0000-4000-8000-000000000011';
const rootPath = 'D:/issue1725/open-library.pandastage';

function createProjectWithAnimation(): Project {
  const base = migrateProject(exampleProject);
  const frameSha = 'a'.repeat(64);
  return ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets,
      {
        id: animationFrameAssetId,
        kind: 'image',
        name: '云朵帧0',
        relativePath: 'assets/cloud-0.png',
        mimeType: 'image/png',
        width: 120,
        height: 80,
        sha256: frameSha,
        usage: 'prop',
        keywords: [],
      },
    ],
    animations: [
      ...base.animations,
      {
        id: animationId,
        name: '云朵飘动',
        usage: 'prop',
        keywords: [],
        source: {
          basename: 'cloud.fla',
          sha256: 'c'.repeat(64),
          renderTargetId: 'target-cloud',
          targetKind: 'graphic-symbol',
          targetName: 'LIBRARY/云朵飘动.xml',
          startFrameIndex: 0,
          endFrameIndex: 0,
          sourceFps: 10,
          canvas: { width: 120, height: 80 },
          anchor: { x: 0, y: 0 },
          documentCanvas: { width: 1920, height: 1080 },
        },
        durationMs: 100,
        frames: [
          {
            ordinal: 0,
            sourceFrameIndex: 0,
            assetId: animationFrameAssetId,
            sha256: frameSha,
            sourceViewport: { x: 0, y: 0, width: 120, height: 80 },
            offset: { x: 0, y: 0 },
            startMs: 0,
            durationMs: 100,
            createdBySequenceImport: true,
          },
        ],
      },
    ],
  });
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function mountDock(project: Project) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('pandaStage', {
    assets: {
      readThumbnail: vi.fn(async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } })),
      scanReferences: vi.fn(async () => ({ ok: true, value: { references: [] } })),
    },
  });
  editorProjectStore.open(rootPath, project);
  shotStore.select(project.shots[0]!.id);
  const commandsRef: { current: ResourceCommands | null } = { current: null };

  function Harness() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
    const ref = useRef<ResourceCommands | null>(null);
    return createElement(ResourceActivityDock, {
      snapshot,
      commandsRef: (value: ResourceCommands | null) => {
        ref.current = value;
        commandsRef.current = value;
      },
    });
  }

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(Harness)));
  return { commandsRef };
}

async function openDetailsFromCard(card: HTMLElement): Promise<void> {
  const host = card.closest<HTMLElement>('[data-asset-browser-item-id]') ?? card;
  const more = host.querySelector<HTMLButtonElement>('button.asset-browser-more');
  expect(more, 'card more button').not.toBeNull();
  await act(async () => {
    more!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  const item = document.querySelector<HTMLElement>('[data-asset-command="details"]');
  expect(item, 'details command menuitem').not.toBeNull();
  await act(async () => item!.click());
}

describe('openAssetLibrary command from asset and animation definition details (R016)', () => {
  it('offers explicit ordinary-image placement without changing a character expression card', async () => {
    const project = createProjectWithAnimation();
    const actor = project.characters.find(character => character.mode === 'single-image')!;
    if (actor.mode !== 'single-image') throw Error('Expected an expression actor');
    const assetId = actor.expressions[0]!.assetId!;
    await mountDock(project);
    const card = container!.querySelector<HTMLElement>(`[data-asset-id="${assetId}"]`)!;
    const host = card.closest<HTMLElement>('[data-asset-browser-item-id]') ?? card;
    await act(async () => host.querySelector<HTMLButtonElement>('button.asset-browser-more')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    const action = document.querySelector<HTMLElement>('[data-asset-command="place-image"]');
    expect(action?.textContent).toBe('作为普通图片放入镜头');
    await act(async () => action!.click());
    const after = editorProjectStore.getSnapshot()!.project;
    expect(after.characters).toEqual(project.characters);
    expect(after.assets).toEqual(project.assets);
    expect(after.shots[0]!.layers.at(-1)?.source).toEqual({ kind: 'asset', assetId });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers).toEqual(project.shots[0]!.layers);
  });

  it('returns to browser from ordinary asset details and guards dirty metadata drafts', async () => {
    const project = createProjectWithAnimation();
    const imageAsset = project.assets.find((asset) => asset.kind === 'image')!;
    const { commandsRef } = await mountDock(project);

    const card = container!.querySelector<HTMLElement>(`[data-asset-id="${imageAsset.id}"]`)!;
    await openDetailsFromCard(card);
    expect(container!.querySelector('[data-testid="asset-details"]')).not.toBeNull();

    // Clean details close directly via the formal openAssetLibrary command.
    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    expect(container!.querySelector('[data-testid="asset-details"]')).toBeNull();

    // Reopen ordinary details, dirty the name, and verify cancel keeps draft while confirm closes.
    const cardAgain = container!.querySelector<HTMLElement>(`[data-asset-id="${imageAsset.id}"]`)!;
    await openDetailsFromCard(cardAgain);
    const nameInput = container!.querySelector<HTMLInputElement>('[data-testid="asset-details"] input')!;
    await act(async () => setInputValue(nameInput, '修改中的素材'));

    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    const cancelBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
    await act(async () => cancelBtn.click());
    expect(container!.querySelector('[data-testid="asset-details"]')).not.toBeNull();
    expect(nameInput.value).toBe('修改中的素材');

    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn.click());
    expect(container!.querySelector('[data-testid="asset-details"]')).toBeNull();
  });

  it('returns to browser from animation definition details, guards dirty drafts, and stops safely if instance changes', async () => {
    const project = createProjectWithAnimation();
    const { commandsRef } = await mountDock(project);

    const animTab = Array.from(container!.querySelectorAll<HTMLButtonElement>('nav[aria-label="素材分类"] button'))
      .find((btn) => btn.textContent?.includes('动画'))!;
    await act(async () => animTab.click());

    const openAnimDetails = async () => {
      const animCard = container!.querySelector<HTMLElement>(`[data-asset-browser-item-id="animation:${animationId}"]`)!;
      await openDetailsFromCard(animCard);
      expect(container!.querySelector('[data-testid="animation-definition-details"]')).not.toBeNull();
    };

    // Clean animation definition details close via openAssetLibrary command.
    await openAnimDetails();
    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    expect(container!.querySelector('[data-testid="animation-definition-details"]')).toBeNull();

    // Dirty animation definition details prompt; cancel keeps details + draft; confirm closes.
    await openAnimDetails();
    const nameInput = container!.querySelector<HTMLInputElement>('[data-testid="animation-definition-details"] input')!;
    await act(async () => setInputValue(nameInput, '云朵新草稿'));

    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    const cancelBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
    await act(async () => cancelBtn.click());
    expect(container!.querySelector('[data-testid="animation-definition-details"]')).not.toBeNull();
    expect(nameInput.value).toBe('云朵新草稿');

    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn.click());
    expect(container!.querySelector('[data-testid="animation-definition-details"]')).toBeNull();

    // If the same project is reopened while dirty discard confirmation is pending, do not discard or crash.
    await openAnimDetails();
    const nameInput2 = container!.querySelector<HTMLInputElement>('[data-testid="animation-definition-details"] input')!;
    await act(async () => setInputValue(nameInput2, '重开前草稿'));
    await act(async () => { commandsRef.current?.openAssetLibrary?.(); });
    expect(document.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();

    await act(async () => { editorProjectStore.open(rootPath, project); });
    const confirmStale = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]');
    if (confirmStale) {
      await act(async () => confirmStale.click());
    }
    expect(container!.querySelector('[data-testid="animation-definition-details"]')).toBeNull();
  });
});
