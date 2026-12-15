// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { ProjectSchema, readCharacterBoneAuthoredKeyValues } from '../../src/domain';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import { CharacterProfessionalAssemblyEntry } from '../../src/renderer/features/characters/CharacterProfessionalAssemblyEntry';
import { isAdaptivePartsAssemblySnapshot } from '../../src/renderer/features/characters/characterAssemblyPreview';
import { CharacterBoneControl } from '../../src/renderer/features/properties/CharacterBoneControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { buildVectorSkinFixture } from '../helpers/vectorSkinFixtures';

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));

function Harness({ characterId }: { characterId: string }) {
  const projectSnapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
  const session = useSyncExternalStore(characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot);
  return createElement('div', null,
    createElement(CharacterProfessionalAssemblyEntry, { characterId }),
    session && projectSnapshot ? createElement(CharacterAssemblyWorkbench, { session, projectSnapshot }) : null,
  );
}

it('routes unplaced definition tools through existing assembly and keeps P6.1 reachable without replacing a pending draft', async () => {
  const fixture = buildVectorSkinFixture();
  const project = ProjectSchema.parse({
    ...fixture.project,
    shots: fixture.project.shots.map((shot) => ({
      ...shot,
      layers: shot.layers.filter(({ id }) => id !== fixture.layerId),
    })),
    characters: fixture.project.characters.map((character) =>
      character.id === fixture.characterId ? { ...character, bones: undefined } : character),
  });
  editorProjectStore.open('D:/p62-professional.pandastage', project);
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  const query = <T extends HTMLElement = HTMLElement>(id: string) =>
    target.querySelector<T>(`[data-testid="${id}"]`);
  const click = async (id: string) => {
    const button = query<HTMLButtonElement>(id);
    expect(button, id).not.toBeNull();
    await act(async () => button?.click());
  };
  const clickText = async (text: string) => {
    const button = [...target.querySelectorAll('button')].find((node) => node.textContent?.trim() === text);
    expect(button, text).not.toBeUndefined();
    expect(button?.disabled).toBe(false);
    await act(async () => button?.click());
  };
  const getDefinition = () => {
    const character = editorProjectStore.getSnapshot()?.project.characters.find(({ id }) => id === fixture.characterId);
    if (character?.mode !== 'adaptive-parts') throw new Error('Missing adaptive definition.');
    return character;
  };
  try {
    await act(async () => root.render(createElement(Harness, { characterId: fixture.characterId })));
    const history = editorProjectStore.history.getSnapshot().undoCount;
    await click('character-professional-assembly-entry');
    expect(query('adaptive-parts-assembly-workbench')?.dataset.workspaceMode).toBe('professional');
    expect(query('adaptive-parts-assembly-canvas')).not.toBeNull();
    expect(query('adaptive-parts-tab-expressions')).toBeNull();
    expect(query('adaptive-parts-tab-mouth')).toBeNull();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history);
    expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(project.shots);

    await click('adaptive-parts-rig-context');
    expect(query('character-end-effector-lock')).toBeNull();
    await clickText('新建根骨骼');
    const parent = getDefinition().bones?.[0];
    expect(parent?.parentBoneId).toBeNull();
    await clickText('新建子骨骼');
    const middle = getDefinition().bones?.[1];
    expect(middle?.parentBoneId).toBe(parent?.id);
    await clickText('新建子骨骼');
    expect(getDefinition().bones?.[2]?.parentBoneId).toBe(middle?.id);
    const parentPicker = [...target.querySelectorAll('label')]
      .find((label) => label.firstChild?.textContent === '父骨骼')?.querySelector('select');
    expect(parentPicker?.value).toBe(middle?.id);
    await act(async () => {
      parentPicker!.value = parent!.id;
      parentPicker!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(getDefinition().bones?.[2]?.parentBoneId).toBe(middle?.id);
    await clickText('更换父骨骼');
    expect(getDefinition().bones?.[2]?.parentBoneId).toBe(parent?.id);
    await clickText('创建蒙皮');
    expect(getDefinition().vectorSkins?.[0]?.boneIds).toEqual([parent?.id, middle?.id]);
    expect(getDefinition().vectorSkins?.[0]?.partId).toBe(fixture.sleevePartId);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history + 5);
    expect(editorProjectStore.getSnapshot()?.project.shots).toEqual(project.shots);

    const handle = characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()!;
    const session = handle.getSnapshot()!;
    await act(async () => {
      handle.selectPart(fixture.sleevePartId);
      handle.setDraft({
        ...session.draft,
        parts: session.draft.parts.map((part) => part.partId === fixture.imagePartId ? { ...part, visible: false } : part),
      });
    });
    const pending = handle.getSnapshot();
    expect(query('adaptive-parts-rig-context')?.getAttribute('aria-expanded')).toBe('true');
    expect(characterAssemblySessionStore.beginProfessionalAdaptiveParts(fixture.characterId).ok).toBe(false);
    await click('adaptive-parts-workspace-switch');
    expect(query('adaptive-parts-assembly-workbench')?.dataset.workspaceMode).toBe('character');
    expect(query('adaptive-parts-tab-expressions')).not.toBeNull();
    expect(query('adaptive-parts-tab-mouth')).not.toBeNull();
    const actions = [...target.querySelectorAll('button')].find((node) => node.textContent?.trim() === '动作');
    expect(actions).toBeDefined();
    await click('adaptive-parts-workspace-switch');
    expect(handle.getSnapshot()).toBe(pending);
    expect(handle.getSnapshot()?.selectedPartId).toBe(fixture.sleevePartId);
    await click('adaptive-parts-rig-context');
    expect([...target.querySelectorAll('button')].find((node) => node.textContent?.trim() === '新建子骨骼')?.disabled).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history + 5);

    await click('adaptive-parts-close');
    const discardDialog = document.body.querySelector<HTMLElement>('[data-testid="confirm-dialog"]');
    expect(discardDialog).not.toBeNull();
    await act(async () => {
      discardDialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    });
    const active = characterAssemblySessionStore.getSnapshot();
    expect(active !== null && isAdaptivePartsAssemblySnapshot(active)).toBe(true);
    await click('adaptive-parts-close');
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!.click();
    });
    expect(characterAssemblySessionStore.getSnapshot()).toBeNull();
    expect(getDefinition().parts.find(({ partId }) => partId === fixture.imagePartId)?.visible).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(history + 5);
  } finally {
    await act(async () => root.unmount());
    target.remove();
    characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()?.cancel();
    editorProjectStore.clear();
  }
});

it('scoped numeric pose edits and resets honor Auto Key without mutating the shared skeleton', async () => {
  const fixture = buildVectorSkinFixture();
  editorProjectStore.open('D:/p62-numeric-bone.pandastage', fixture.project);
  timelineUiStore.seek(250, 3000);
  timelineUiStore.setCharacterMotionAutoKey(false);
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  function PoseInspector() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
    const shot = snapshot.project.shots.find(({ id }) => id === fixture.shotId)!;
    const layer = shot.layers.find(({ id }) => id === fixture.layerId)!;
    return createElement(CharacterBoneControl, { snapshot, shot, layer, hideDefinitionControls: true });
  }
  const currentLayer = () => editorProjectStore.getSnapshot()!.project.shots
    .find(({ id }) => id === fixture.shotId)!.layers.find(({ id }) => id === fixture.layerId)!;
  const initial = currentLayer();
  const shared = editorProjectStore.getSnapshot()!.project.characters.find(({ id }) => id === fixture.characterId);
  if (shared?.mode !== 'adaptive-parts') throw new Error('Missing adaptive definition.');
  const boneId = shared.bones![0]!.id;
  const typeRotation = async (value: string) => {
    const input = target.querySelector<HTMLInputElement>('input[aria-label="旋转 °"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe(value);
  };
  const click = async (text: string) => {
    const button = [...target.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)!;
    expect(button?.disabled).toBe(false);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(createElement(PoseInspector)));
    const before = editorProjectStore.history.getSnapshot().undoCount;
    expect(target.textContent).not.toContain('保存骨骼设置');
    await typeRotation('12');
    await click('应用基础姿态');
    expect(currentLayer().characterBoneBasePose?.[boneId]?.rotationDeg).toBe(12);
    expect(currentLayer().shotMotion).toEqual(initial.shotMotion);

    await act(async () => timelineUiStore.setCharacterMotionAutoKey(true));
    await typeRotation('15');
    await click('记录姿态');
    const keyed = currentLayer();
    expect(keyed.characterBoneBasePose?.[boneId]?.rotationDeg).toBe(12);
    expect(readCharacterBoneAuthoredKeyValues(keyed, boneId, 250)?.['transform.rotationDeg']).toBe(15);

    await act(async () => timelineUiStore.setCharacterMotionAutoKey(false));
    await click('重置基础姿态');
    expect(currentLayer().characterBoneBasePose).toBeUndefined();
    expect(currentLayer().shotMotion).toEqual(keyed.shotMotion);
    expect(editorProjectStore.getSnapshot()!.project.characters.find(({ id }) => id === fixture.characterId)).toEqual(shared);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(before + 3);
  } finally {
    await act(async () => root.unmount());
    target.remove();
    timelineUiStore.setCharacterMotionAutoKey(false);
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
