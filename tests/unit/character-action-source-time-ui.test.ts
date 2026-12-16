// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type Project,
} from '../../src/domain';
import { CharacterActionAtTimeControl } from '../../src/renderer/features/properties/CharacterActionAtTimeControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000210';
const EVENT_ID = '71000000-0000-4000-8000-000000000211';

function sourceMappingProject(): { project: Project; layerId: string } {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Source mapping ui rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const layer = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, { x: 650, y: 450 });
  const project = ProjectSchema.parse({
    ...layer.project,
    characters: layer.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_ID,
        name: '招手',
        kind: 'layered' as const,
        tracks: [{
          partId: parts[0]!.partId,
          property: 'transform.rotationDeg' as const,
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const }],
        }],
      }],
    }),
  });
  const withEvent = upsertCharacterActionEvent(project, IDS.shot, layer.layer.id, {
    actionId: ACTION_ID, startMs: 0, endMs: 1000,
  }, () => EVENT_ID);
  return { project: withEvent, layerId: layer.layer.id };
}

function eventOf(project: Project): CharacterActionEvent {
  return project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === EVENT_ID,
  )!;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
});

it('confirms a trim/rate/loop draft in one Undo entry and cancels without writing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { project, layerId } = sourceMappingProject();
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const button = (label: string) => Array.from(element.querySelectorAll('button'))
    .find((entry) => entry.textContent === label)!;
  const inputByLabel = (label: string) =>
    element.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const draw = () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    root.render(createElement(CharacterActionAtTimeControl, {
      project: snapshot.project, shot, layer: shot.layers.find((layer) => layer.id === layerId)!,
    }));
  };
  try {
    editorProjectStore.open('D:/source-mapping-ui-test', project);
    shotStore.select(IDS.shot);
    selectionStore.select(layerId);
    timelineUiStore.seek(500, 3000);
    await act(async () => draw());
    expect(button('裁剪/变速')).toBeDefined();
    await act(async () => button('裁剪/变速').click());
    expect(['源起点时间', '源终点时间', '动作播放速率'].map(label => inputByLabel(label).value)).toEqual(['0', '1000', '1']);
    expect(inputByLabel('循环播放源片段').checked).toBe(false);
    expect(inputByLabel('倒放动作').checked).toBe(false);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // Cancel leaves the project and History untouched.
    await act(async () => {
      setInputValue(inputByLabel('源起点时间'), '500');
      setInputValue(inputByLabel('动作播放速率'), '2');
      button('取消').click();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(eventOf(editorProjectStore.getSnapshot()!.project).sourceStartMs).toBeUndefined();
    // Reopen the draft and confirm: exactly one History entry for all fields.
    await act(async () => button('裁剪/变速').click());
    await act(async () => {
      setInputValue(inputByLabel('源起点时间'), '500');
      setInputValue(inputByLabel('源终点时间'), '1000');
      setInputValue(inputByLabel('动作播放速率'), '2');
      inputByLabel('循环播放源片段').click();
      inputByLabel('倒放动作').click();
    });
    await act(async () => {
      setInputValue(inputByLabel('循环次数（留空不限）'), '2');
      const ending = element.querySelector<HTMLSelectElement>('select[aria-label="动作播放结束行为"]')!;
      ending.value = 'release';
      ending.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {
      button('应用').click();
    });
    const committed = eventOf(editorProjectStore.getSnapshot()!.project);
    expect(committed).toMatchObject({
      sourceStartMs: 500,
      sourceEndMs: 1000,
      playbackRate: 2,
      loop: true, reverse: true, loopCount: 2, sourceEndBehavior: 'release',
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    act(() => editorProjectStore.undo());
    expect(eventOf(editorProjectStore.getSnapshot()!.project).sourceStartMs).toBeUndefined();
    // The baked capability stays explicitly local-only: no source fields for a
    // baked action row are offered by the same control (covered by domain test).
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});
