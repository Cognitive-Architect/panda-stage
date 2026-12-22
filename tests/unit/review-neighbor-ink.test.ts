// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { calculateViewportTransform, evaluateShotAtTime, frameTimeMs, LayerMotionService, ProjectSchema } from '../../src/domain';
import { editReviewMarks } from '../../src/domain/services/ReviewMarkService';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { ReviewInk } from '../../src/renderer/features/canvas/ReviewInk';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildProject, IDS } from './domain/testProject';

it.each([true, false])('saved anchor, zoom and single-side adopt with replaced resource (frozen image available: %s)', async (frozen) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const motion = new LayerMotionService();
  let project = buildProject();
  const centerMs = frameTimeMs(10);
  for (const [frame, value] of [[4, 10], [10, 100], [16, 200]]) {
    project = motion.applyKeys(project, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: frameTimeMs(frame!) }, { 'transform.offsetX': value });
  }
  project = editReviewMarks(project, IDS.shot, { action: 'add', tool: 'ellipse', layerId: IDS.layerAsset, timeMs: centerMs,
    points: [{ x: 550, y: 550 }, { x: 650, y: 650 }] });
  const mark = project.shots[0]!.reviewMarks![0]!;
  editorProjectStore.open('review-neighbors.pandastage', ProjectSchema.parse(JSON.parse(JSON.stringify(project))));
  shotStore.select(IDS.shot);
  timelineUiStore.seek(centerMs, project.shots[0]!.durationMs);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';
  const oldUrl = URL.createObjectURL(new Blob(['old bitmap'], { type: 'image/png' }));
  const newUrl = URL.createObjectURL(new Blob(['new bitmap'], { type: 'image/png' }));
  const img = new Image(); img.src = oldUrl;
  if (frozen) {
    Object.defineProperties(img, { naturalWidth: { value: 1 }, naturalHeight: { value: 1 } });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(png);
  }
  const paint = async (zoom = 1) => {
    const snapshot = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(ReviewInk, {
      shot: snapshot.project.shots[0]!, snapshot, instanceId: editorProjectStore.getProjectInstanceId()!,
      timeMs: timelineUiStore.getSnapshot().currentTimeMs, camera: false,
      transform: calculateViewportTransform({ width: 960, height: 540 }, 'fit', undefined, { zoom, padding: 0, pan: { x: -20, y: 15 } }),
      hit: () => IDS.layerAsset, onCamera: () => undefined, onClose: () => undefined,
      imageForAsset: id => id === IDS.assetBg ? img : undefined,
    })));
  };
  const btn = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('aria-label') === text || button.textContent === text)!;
  const ghost = (side: string) => host.querySelector(`[data-testid="review-onion-${side}"]`);
  const layerX = (p: typeof project, frame: number) => evaluateShotAtTime(p.shots[0]!, frameTimeMs(frame), p).layers.find(l => l.id === IDS.layerAsset)!.x;
  try {
    await paint();
    await act(() => btn('目标邻帧叠看').click());
    expect(ghost('before')?.getAttribute('data-time-ms')).toBe(String(frameTimeMs(9)));
    expect(ghost('after')?.getAttribute('data-time-ms')).toBe(String(frameTimeMs(11)));
    const beforeMatrix = ghost('before')?.getAttribute('transform');
    const afterMatrix = ghost('after')?.getAttribute('transform');
    expect(beforeMatrix).toBeTruthy();
    await paint(1.7);
    expect(ghost('before')?.getAttribute('transform')).toBe(beforeMatrix);
    expect(ghost('before')?.closest('svg')?.getAttribute('viewBox')).toBe('0 0 1920 1080');
    const original = editorProjectStore.getSnapshot()!;
    await act(() => btn('试演前侧补间').click());
    const oldCandidate = ghost('before')?.getAttribute('transform');
    expect(ghost('before')?.getAttribute('href')).toBe(frozen ? png : oldUrl);
    expect(oldCandidate).not.toBe(beforeMatrix);
    expect(ghost('after')?.getAttribute('transform')).toBe(afterMatrix);
    expect(editorProjectStore.getSnapshot()).toBe(original);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(centerMs);
    // Canvas resource session can revoke an old source while author changes center.
    URL.revokeObjectURL(oldUrl); img.src = newUrl;
    await paint();
    expect(btn('采纳前侧')).toBeUndefined();
    expect(host.textContent).toContain('目标图像资源已变化');
    expect(editorProjectStore.getSnapshot()).toBe(original);
    await act(() => editorProjectStore.editProject(p => motion.applyKeys(p, { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: centerMs }, { 'transform.offsetX': 150 }), '作者手修落点'));
    await paint();
    expect(btn('采纳前侧')).toBeUndefined();
    expect(host.textContent).toContain('旧补间未采纳');
    const manuallyEdited = editorProjectStore.getSnapshot()!.project;
    const currentGhost = ghost('before')?.getAttribute('transform');
    expect(currentGhost).not.toBe(oldCandidate);
    if (frozen) {
      await act(() => btn('回看旧候选').click());
      expect(ghost('before')?.getAttribute('transform')).toBe(oldCandidate);
      expect(ghost('before')?.getAttribute('href')).toBe(png);
      expect(host.textContent).toContain('旧候选·只读');
      expect(btn('采纳前侧')).toBeUndefined();
      expect(editorProjectStore.getSnapshot()!.project).toBe(manuallyEdited);
      await act(() => btn('查看当前手调').click());
    } else {
      expect(btn('回看旧候选').disabled).toBe(true);
      expect(host.textContent).toContain('旧候选图像资源已不可用');
    }
    expect(ghost('before')?.getAttribute('transform')).toBe(currentGhost);
    await act(() => btn('按当前关键帧重新试演').click());
    expect(btn('采纳前侧')).toBeTruthy();
    expect(ghost('before')?.getAttribute('transform')).not.toBe(oldCandidate);
    expect(editorProjectStore.getSnapshot()!.project).toBe(manuallyEdited);
    await act(() => btn('试演后侧补间').click());
    await act(() => btn('采纳后侧').click());
    await paint();
    const adopted = editorProjectStore.getSnapshot()!.project;
    expect(layerX(adopted, 10)).toBe(layerX(manuallyEdited, 10));
    expect(layerX(adopted, 9)).toBe(layerX(manuallyEdited, 9));
    expect(layerX(adopted, 11)).not.toBe(layerX(manuallyEdited, 11));
    expect(adopted.shots[0]!.reviewMarks![0]).toEqual(mark);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    // Saved marks and UI-only onion never enter the formal renderer model.
    const noInk = ProjectSchema.parse({ ...adopted, shots: adopted.shots.map(shot => ({ ...shot, reviewMarks: undefined })) });
    const urls = Object.fromEntries(adopted.assets.filter(asset => asset.kind === 'image').map(asset => [asset.id, `memory:${asset.id}`]));
    const formal = (p: typeof project) => buildStageRenderModel(p, evaluateShotAtTime(p.shots[0]!, centerMs, p), urls);
    expect(formal(adopted)).toEqual(formal(noInk));
    await act(() => editorProjectStore.undo());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(manuallyEdited);
  } finally {
    await act(async () => root.unmount()); host.remove(); selectionStore.clear(); editorProjectStore.clear(); URL.revokeObjectURL(newUrl); vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});
