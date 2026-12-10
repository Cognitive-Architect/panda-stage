// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { evaluateShotAtTime, ProjectSchema, resolveLayerVisualParts } from '../../src/domain';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.unstubAllGlobals();
});

it('authors a frame switch and inheritance through the real Inspector, and can change the covered base independently', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const fixture = buildBoneFixture();
  editorProjectStore.open('D:/s02-attachment', fixture.project);
  shotStore.select(fixture.shotId);
  timelineUiStore.resetForShot();
  timelineUiStore.setCharacterMotionAutoKey(true);
  selectionStore.select(fixture.layerId);
  selectionStore.enterCharacterInstanceEdit(fixture.layerId);
  const partId = fixture.partIds[0]!;
  selectionStore.selectCharacterPart(partId);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const get = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const project = () => editorProjectStore.getSnapshot()!.project;
  const shot = () => project().shots.find(s => s.id === fixture.shotId)!;
  const layer = () => shot().layers.find(l => l.id === fixture.layerId)!;
  const imageAt = (timeMs: number) => {
    const evaluated = evaluateShotAtTime(shot(), timeMs, project()).layers.find(l => l.id === fixture.layerId)!;
    const part = resolveLayerVisualParts(project(), shot(), evaluated, timeMs).parts.find(p =>
      p.source.kind === 'adaptive-part' && p.source.characterPartId === partId);
    return part?.assetId;
  };
  const choose = async (id: string) => {
    await act(async () => get('character-instance-source-replace').click());
    act(() => get(`character-swap-candidate-image-${id}`).click());
    await act(async () => get('character-swap-confirm').click());
  };
  try {
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, {
      embedded: true, layerListDocked: true, shellMode: 'landscape',
    })));
    act(() => timelineUiStore.seek(1250, shot().durationMs));
    await choose(IDS.assetChar2);
    const first = shot().timelineEvents.find(e => e.type === 'character-part-attachment')!;
    expect(first).toMatchObject({ startMs: 1250, endMs: 1250, partId, attachment: { kind: 'source', visual: { source: { assetId: IDS.assetChar2 } } } });
    expect(layer().characterPartOverrides).toBeUndefined();
    expect(layer().shotMotion).toBeUndefined();
    expect(imageAt(1249)).toBe(IDS.assetChar);
    expect(imageAt(1250)).toBe(IDS.assetChar2);

    act(() => timelineUiStore.seek(2500, shot().durationMs));
    act(() => get('character-instance-source-restore').click());
    expect(imageAt(2500)).toBe(IDS.assetChar);
    expect(imageAt(1700)).toBe(IDS.assetChar2);
    expect(shot().timelineEvents.find(e => e.type === 'character-part-attachment' && e.startMs === 2500))
      .toMatchObject({ attachment: { kind: 'inherit' } });

    act(() => timelineUiStore.seek(1250, shot().durationMs));
    const write = host.querySelector<HTMLSelectElement>('[aria-label="部件素材写入目标"]')!;
    act(() => { write.value = 'base'; write.dispatchEvent(new Event('change', { bubbles: true })); });
    await choose(IDS.assetBg);
    expect(imageAt(1700)).toBe(IDS.assetChar2);
    expect(imageAt(2500)).toBe(IDS.assetBg);
    expect(imageAt(0)).toBe(IDS.assetBg);
    expect(shot().timelineEvents.find(e => e.id === first.id)).toEqual(first);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);

    act(() => get('character-instance-source-key-delete').click());
    expect(imageAt(1700)).toBe(IDS.assetBg);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
    act(() => editorProjectStore.undo());
    expect(imageAt(1700)).toBe(IDS.assetChar2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('inserts the already selected Graphic subtree as the exact source rather than replacing it with the whole Graphic', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const fixture = characterPartAnimationFixture();
  const project = structuredClone(fixture.project);
  const character = project.characters.find(c => c.id === fixture.characterId)!;
  if (character.mode !== 'adaptive-parts') throw new Error('Missing adaptive fixture');
  const source = { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID, nodePath: ['group-1', 'arm-1', 'leaf-1'], poseFrameOrdinal: 1 } as const;
  character.parts.find(p => p.partId === fixture.graphicPartId)!.visualSource = { ...source, nodePath: [...source.nodePath] };
  editorProjectStore.open('D:/s02-subtree', ProjectSchema.parse(project));
  shotStore.select(IDS.shot);
  timelineUiStore.resetForShot();
  timelineUiStore.setCharacterMotionAutoKey(true);
  selectionStore.select(fixture.layerId);
  selectionStore.enterCharacterInstanceEdit(fixture.layerId);
  selectionStore.selectCharacterPart(fixture.graphicPartId);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, {
      embedded: true, layerListDocked: true, shellMode: 'landscape',
    })));
    const button = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
    await act(async () => button('character-instance-source-replace').click());
    await act(async () => button('character-swap-confirm').click());
    const shot = editorProjectStore.getSnapshot()!.project.shots.find(s => s.id === IDS.shot)!;
    expect(shot.timelineEvents.find(e => e.type === 'character-part-attachment')).toMatchObject({
      attachment: { kind: 'source', visual: { source } },
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
