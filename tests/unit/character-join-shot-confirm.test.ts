// @vitest-environment happy-dom
import { act, createElement, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, ShotService } from '../../src/domain';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import {
  CharacterManager,
  type AdaptivePartsAssemblyActions,
  type CharacterWorkspaceView,
} from '../../src/renderer/features/characters/CharacterManager';
import { placeCharacterInCurrentShot } from '../../src/renderer/features/characters/placeCharacterInCurrentShot';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildVectorSkinFixture } from '../helpers/vectorSkinFixtures';
import { buildProject, IDS } from './domain/testProject';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()?.cancel();
  characterAssemblySessionStore.getActiveAssemblySessionHandle()?.cancel();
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

function createTwoShotAdaptiveProject() {
  const fixture = buildVectorSkinFixture();
  const cleared = ProjectSchema.parse({
    ...fixture.project,
    shots: fixture.project.shots.map((shot) => ({
      ...shot,
      layers: shot.layers.filter((layer) => layer.id !== fixture.layerId),
    })),
  });
  const withSecond = new ShotService().create(cleared, { name: '镜头二', durationMs: 2000 });
  return {
    project: withSecond,
    characterId: fixture.characterId,
    shot1Id: withSecond.shots[0]!.id,
    shot2Id: withSecond.shots[1]!.id,
  };
}

function createTwoShotCompositeProject() {
  const base = buildProject();
  const baseChar = base.characters[0]!;
  const composite = ProjectSchema.parse({
    ...base,
    characters: [
      {
        ...baseChar,
        mode: 'composite',
        name: '组合熊猫',
        bodyAssetId: IDS.assetChar,
        bodyPlacement: { offsetX: 0, offsetY: 0, scale: 1 },
        facePlacement: { offsetX: 0, offsetY: 0, scale: 1 },
      },
    ],
    shots: base.shots.map((shot) => ({
      ...shot,
      layers: shot.layers.filter((layer) => layer.id !== IDS.layerChar),
    })),
  });
  const withSecond = new ShotService().create(composite, { name: '镜头二', durationMs: 2000 });
  return {
    project: withSecond,
    characterId: baseChar.id,
    shot1Id: withSecond.shots[0]!.id,
    shot2Id: withSecond.shots[1]!.id,
  };
}

function characterLayerCount(shotIndex: number, characterId: string): number {
  const shot = editorProjectStore.getSnapshot()!.project.shots[shotIndex]!;
  return shot.layers.filter(
    (layer) => layer.source.kind === 'character' && layer.source.characterId === characterId,
  ).length;
}

function stubPandaStage() {
  vi.stubGlobal('pandaStage', {
    assets: {
      readThumbnail: vi.fn(async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } })),
    },
  });
}

describe('Character join-current-shot confirmation locks target shot (R017)', () => {
  it('blocks placeCharacterInCurrentShot before leaveAssembly if expectedShotId or project instance changed', () => {
    const { project, characterId, shot1Id, shot2Id } = createTwoShotAdaptiveProject();
    editorProjectStore.open('D:/r017-direct.pandastage', project);
    const originalInstance = editorProjectStore.getProjectInstanceId();
    shotStore.setCurrentShotId(shot2Id);
    timelineUiStore.returnToStart(2000);

    const leaveAssembly = vi.fn(() => true);
    const statuses: string[] = [];
    const placedShotMismatch = placeCharacterInCurrentShot({
      characterId,
      getCurrentCharacterId: () => characterId,
      defaultTransformPending: false,
      leaveAssembly,
      reportStatus: (message) => statuses.push(message),
      expectedShotId: shot1Id,
      expectedProjectInstanceId: originalInstance,
    });
    expect(placedShotMismatch).toBe(false);
    expect(leaveAssembly).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toContain('已变化');
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(0);

    // Reopen same project root (new openInstanceId) while staying on shot1Id.
    shotStore.setCurrentShotId(shot1Id);
    editorProjectStore.open('D:/r017-direct.pandastage', project);
    const placedInstanceMismatch = placeCharacterInCurrentShot({
      characterId,
      getCurrentCharacterId: () => characterId,
      defaultTransformPending: false,
      leaveAssembly,
      reportStatus: (message) => statuses.push(message),
      expectedShotId: shot1Id,
      expectedProjectInstanceId: originalInstance,
    });
    expect(placedInstanceMismatch).toBe(false);
    expect(leaveAssembly).not.toHaveBeenCalled();
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(0);
  });

  it('guards standalone CharacterAssemblyWorkbench joinCurrentShot when shot switches during confirmation', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { project, characterId, shot1Id, shot2Id } = createTwoShotAdaptiveProject();
    editorProjectStore.open('D:/r017-standalone.pandastage', project);
    shotStore.setCurrentShotId(shot1Id);
    timelineUiStore.returnToStart(2000);

    const begin = characterAssemblySessionStore.beginAdaptiveParts(characterId);
    expect(begin.ok).toBe(true);
    if (!begin.ok) return;
    const draft = begin.session.getSnapshot()!.draft;
    expect(begin.session.setDraft({
      ...draft,
      parts: draft.parts.map((part, index) => (index === 0 ? { ...part, displayName: '修改中的部件' } : part)),
    }).ok).toBe(true);

    function Harness() {
      const projectSnapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const session = useSyncExternalStore(characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot);
      return session && projectSnapshot
        ? createElement(CharacterAssemblyWorkbench, { session, projectSnapshot })
        : null;
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Harness)));

    const joinButton = () =>
      container!.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-join-current-shot"]')!;
    expect(joinButton()).not.toBeNull();

    // 1. Cancel keeps draft and does not place.
    await act(async () => joinButton().click());
    const cancelBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
    await act(async () => cancelBtn.click());
    expect(characterAssemblySessionStore.getSnapshot()).not.toBeNull();
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(0);

    // 2. Switch shot while confirmation is open -> confirm stops without placing or dropping draft.
    await act(async () => joinButton().click());
    await act(async () => shotStore.setCurrentShotId(shot2Id));
    const confirmStale = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmStale.click());
    expect(characterAssemblySessionStore.getSnapshot()).not.toBeNull();
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(0);
    expect(container!.textContent).toContain('当前镜头已变化');

    // 3. Normal join with unchanged shot (now shot2) succeeds and closes session.
    await act(async () => joinButton().click());
    const confirmValid = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmValid.click());
    expect(characterAssemblySessionStore.getSnapshot()).toBeNull();
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(1);
  });

  it('guards CharacterManager adaptivePartsActions.joinCurrentShot when shot switches during confirmation', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    stubPandaStage();
    const { project, characterId, shot1Id, shot2Id } = createTwoShotAdaptiveProject();
    editorProjectStore.open('D:/r017-adaptive-actions.pandastage', project);
    shotStore.setCurrentShotId(shot1Id);
    timelineUiStore.returnToStart(2000);

    const begin = characterAssemblySessionStore.beginAdaptiveParts(characterId);
    expect(begin.ok).toBe(true);
    if (!begin.ok) return;
    const draft = begin.session.getSnapshot()!.draft;
    expect(begin.session.setDraft({
      ...draft,
      parts: draft.parts.map((part, index) => (index === 0 ? { ...part, displayName: '修改中的部件2' } : part)),
    }).ok).toBe(true);

    const actionsRef: { current: AdaptivePartsAssemblyActions | null } = { current: null };
    function Harness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const [view, setView] = useState<CharacterWorkspaceView>('detail');
      const ref = useRef<AdaptivePartsAssemblyActions | null>(null);
      actionsRef.current = ref.current;
      return createElement(CharacterManager, {
        snapshot,
        view,
        onViewChange: setView,
        adaptivePartsActionsRef: ref,
      });
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Harness)));
    await act(async () => root!.render(createElement(Harness)));
    expect(actionsRef.current).not.toBeNull();

    // Switch shot while confirm dialog is pending -> rejected, draft preserved, no layer placed.
    let pendingResult: Promise<{ ok: boolean; message?: string }> | null = null;
    await act(async () => {
      pendingResult = Promise.resolve(actionsRef.current!.joinCurrentShot());
    });
    await act(async () => shotStore.setCurrentShotId(shot2Id));
    const confirmStale = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmStale.click());
    const staleOutcome = await pendingResult!;
    expect(staleOutcome.ok).toBe(false);
    expect(staleOutcome.message).toContain('当前镜头已变化');
    expect(characterAssemblySessionStore.getSnapshot()).not.toBeNull();
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(0);

    // Retry on shot2 without switching -> succeeds and places into shot2.
    let validResult: Promise<{ ok: boolean; message?: string }> | null = null;
    await act(async () => {
      validResult = Promise.resolve(actionsRef.current!.joinCurrentShot());
    });
    const confirmValid = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmValid.click());
    const validOutcome = await validResult!;
    expect(validOutcome.ok).toBe(true);
    expect(characterAssemblySessionStore.getSnapshot()).toBeNull();
    expect(characterLayerCount(1, characterId)).toBe(1);
  });

  it('guards ordinary composite CharacterManager detail placement when shot switches during confirmation', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    stubPandaStage();
    const { project, characterId, shot1Id, shot2Id } = createTwoShotCompositeProject();
    editorProjectStore.open('D:/r017-composite-detail.pandastage', project);
    shotStore.setCurrentShotId(shot1Id);
    timelineUiStore.returnToStart(2000);

    const begin = characterAssemblySessionStore.begin(characterId);
    expect(begin.ok).toBe(true);
    if (!begin.ok) return;
    expect(begin.session.updateDraft({ bodyAssetId: IDS.assetChar2 }).ok).toBe(true);

    function Harness() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const [view, setView] = useState<CharacterWorkspaceView>('detail');
      return createElement(CharacterManager, {
        snapshot,
        view,
        onViewChange: setView,
      });
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(createElement(Harness)));

    const placeBtn = container!.querySelector<HTMLButtonElement>('[data-testid="character-detail-place-current-shot"]')!;
    expect(placeBtn).not.toBeNull();

    // Switch shot while confirmation is pending -> stops, preserves composite draft, places nothing.
    await act(async () => placeBtn.click());
    await act(async () => shotStore.setCurrentShotId(shot2Id));
    const confirmStale = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmStale.click());
    expect(characterAssemblySessionStore.getSnapshot()).not.toBeNull();
    expect(characterLayerCount(0, characterId)).toBe(0);
    expect(characterLayerCount(1, characterId)).toBe(0);
    expect(container!.textContent).toContain('当前镜头或角色已变化');

    // Retry without switching -> places into shot2 and discards assembly draft.
    await act(async () => placeBtn.click());
    const confirmValid = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmValid.click());
    expect(characterAssemblySessionStore.getSnapshot()).toBeNull();
    expect(characterLayerCount(1, characterId)).toBe(1);
  });
});
