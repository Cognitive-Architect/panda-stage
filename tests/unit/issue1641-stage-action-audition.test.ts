// @vitest-environment happy-dom
import { act, createElement, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { evaluateShotAtTime, ProjectSchema } from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { ExportForegroundPlaybackProvider } from '../../src/renderer/shell/exportForegroundPlayback';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import {
  CanvasPropertyPreviewContext, CanvasPropertyPreviewProvider, type CanvasPropertyPreview,
} from '../../src/renderer/features/properties/CanvasPropertyPreview';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';

afterEach(() => {
  selectionStore.clear();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('filters available actions, auditions on the formal Stage candidate without writes, and applies through one History entry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const resources = vi.fn(async () => ({ kind: 'foreground', accepted: true }));
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) },
    exportPreparation: { resources } });
  const f = buildBoneFixture();
  const draft = structuredClone(f.project);
  const character = draft.characters.find(c => c.id === f.characterId)!;
  if (character.mode !== 'adaptive-parts') throw new Error('Missing Part fixture');
  const walkId = '80000000-0000-4000-8000-000000000001';
  const waveId = '80000000-0000-4000-8000-000000000002';
  character.actions = [[walkId, '步行'], [waveId, '挥手']].map(([id, name]) => ({
    id: id!, name: name!, kind: 'layered',
    tracks: [{ partId: f.partIds[0]!, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 500, value: 45, interpolationToNext: 'linear' }] }],
  }));
  editorProjectStore.open('D:/s03-audition', ProjectSchema.parse(draft));
  shotStore.select(f.shotId);
  timelineUiStore.resetForShot();
  selectionStore.select(f.layerId);
  selectionStore.enterCharacterInstanceEdit(f.layerId);
  const before = editorProjectStore.getSnapshot()!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let preview: CanvasPropertyPreview | null = null;
  function PreviewProbe() { preview = useContext(CanvasPropertyPreviewContext); return null; }
  const requirePreview = () => preview ?? (() => { throw new Error('Stage did not receive audition'); })();
  try {
    const context = { projectRoot: before.projectRoot, projectId: before.project.id, openInstanceId: editorProjectStore.getProjectInstanceId()! };
    await act(async () => root.render(createElement(ExportForegroundPlaybackProvider, { ...context, editorPlaybackActive: false,
      children: createElement(CanvasPropertyPreviewProvider, { children: [
        createElement<RightInspectorProps>(RightInspector, { key: 'props', layerListDocked: true }),
        createElement(PreviewProbe, { key: 'preview' }),
      ] }),
    })));
    const details = host.querySelector<HTMLDetailsElement>('[data-testid="character-action-at-time"]')!;
    act(() => { details.open = true; });
    const search = details.querySelector<HTMLInputElement>('[aria-label="查找角色动作"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '挥');
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect([...details.querySelectorAll('select[aria-label="角色动作"] option')].map(o => o.textContent)).toEqual(['挥手']);
    const audition = details.querySelector<HTMLButtonElement>('[data-testid="character-stage-action-preview"]')!;
    act(() => audition.click());
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: true });
    const stage = requirePreview();
    const shot = stage.project.shots.find(s => s.id === f.shotId)!;
    expect(shot.timelineEvents).toContainEqual(expect.objectContaining({ type: 'character-action', actionId: waveId }));
    expect(evaluateShotAtTime(shot, 250, stage.project).layers.find(l => l.id === f.layerId)?.layeredCharacterAction)
      .toBeDefined();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(0);
    act(() => audition.click());
    expect(preview).toBeNull();
    expect(resources).toHaveBeenLastCalledWith({ operation: 'foreground', context, active: false });
    const apply = [...details.querySelectorAll('button')].find(b => b.textContent === '添加动作')!;
    act(() => apply.click());
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.getSnapshot()?.project.shots[0]!.timelineEvents)
      .toContainEqual(expect.objectContaining({ actionId: waveId }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
