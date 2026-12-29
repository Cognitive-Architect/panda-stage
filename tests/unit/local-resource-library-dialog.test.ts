// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { LocalResourceLibraryDialog } from '../../src/renderer/features/assets/LocalResourceLibraryDialog';
import { dropTrial, hasTrialDrag, captureTrialPartSelection, type TrialDestination } from '../../src/renderer/features/assets/arsenalDrag';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { AssetCanvasImageReadRequest, AssetCanvasImageReadResponse } from '../../src/shared/asset-canvas-image-api';
import type { ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../src/shared/resource-library-api';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';

const token = '10000000-0000-4000-8000-000000000050';
const entryId = '10000000-0000-4000-8000-000000000051';
const version = '10000000-0000-4000-8000-000000000052';

it('looks up a symbol by board code, previews another frame and places only on explicit selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const item = { libraryItemName: '乙/背面', sourceVersion: 'v1', relativePath: 'folder/item.fla',
    companions: [{ relativePath: 'folder/item.png', sourceVersion: 'pic1' }],
    code: '0000ABCD', location: 'nested', stageOwner: '大侠', frame: 30, layer: '演员', scene: '外景', occurrences: 1 };
  let waitForFrame: Promise<void> | undefined;
  let definitionAvailable = false;
  let detached = false;
  let rejectKeep = false;
  const submitted = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: '动画', libraryToken: token, entries: [] };
    if (request.kind !== 'fla-symbols') throw Error('Unexpected request.');
    const op = request.operation;
    if (op.kind === 'cancel') return { status: 'cancelled' };
    if (op.kind === 'search') return { status: 'fla-symbols', result: { kind: 'page', items: [item], scanned: 1, skipped: 0, next: null } };
    if (op.kind === 'profile') return { status: 'fla-symbols', result: { kind: 'profile', label: '乙',
      items: [{ ...item, variant: '背面' }, { ...item, variant: '打坐', code: '0000ABCE', libraryItemName: '乙/打坐' }],
      total: 2, next: null } };
    if (op.kind === 'frame' && waitForFrame) await waitForFrame;
    if (op.kind === 'media') return { status: 'fla-symbols', result: { kind: 'media', skipped: 0, next: null, items: [] } };
    if (op.kind === 'motion-stop') return { status: 'cancelled' };
    if (op.kind === 'motion') return { status: 'fla-symbols', result: { kind: 'motion',
      frameIndex: Math.round(op.position * 59), frameCount: 60, pngBase64: 'EEEE' } };
    if (op.kind === 'shelf') {
      if (op.action.type === 'material-note') return { status: 'fla-symbols', result: { kind: 'material-links', materials: [] } };
      if (op.action.type === 'material-attach') { detached = false; return { status: 'fla-symbols', result: { kind: 'material-links', materials: [] } }; }
      if (op.action.type === 'material-detach') { detached = true; return { status: 'fla-symbols', result: { kind: 'material-links', materials: [] } }; }
      if (op.action.type === 'material-description') return { status: 'fla-symbols', result: { kind: 'material-description', text: '<script>作者说明</script>' } };
      if (op.action.type === 'material-links' && op.action.anchor.relativePath === item.companions[0]!.relativePath) return { status: 'fla-symbols', result: { kind: 'material-links', materials: [{ relativePath: item.relativePath, sourceVersion: item.sourceVersion, kind: 'source', detached, comparisons: [] }] } };
      if (op.action.type === 'material-links') return { status: 'fla-symbols', result: { kind: 'material-links', materials: [
        { ...item.companions[0], kind: 'preview', detached, comparisons: [] },
        { relativePath: 'item.md', sourceVersion: 'md', kind: 'description', detached: false, comparisons: [] },
      ] } };
      if (op.action.type === 'cover') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'DDDD' } };
      const card = { id: version, source: 'agent', candidate: item, decision: rejectKeep ? 'exclude' : 'keep', frameIndex: 1, frameCount: 60,
        favorite: false, approved: false, note: '旧批注', tags: [], ...(op.action.type === 'edit' ? op.action.change : {}) };
      return { status: 'fla-symbols', result: { kind: 'shelf', items: [card], next: null } };
    }
    if (op.kind === 'visual') return { status: 'fla-symbols', result: { kind: 'pictures', method: 'browse', scanned: 1,
      skipped: 0, next: null, items: [{ ...item.companions[0], related: [item.relativePath] }] } };
    if (op.kind === 'thumbnail') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'CCCC' } };
    if (op.kind === 'companion') return { status: 'fla-symbols', result: { kind: 'companion', pngBase64: 'BBBB', companionDigest: 'a'.repeat(64) } };
    if (op.kind === 'motion-ranges') return { status: 'fla-symbols', result: { kind: 'motion-ranges', items: [
      { startFrameIndex: 40, endFrameIndex: 59, turns: [46], keyframes: [40, 50, 55], pathLength: 20,
        subject: { sourceLayerName: '手', occurrenceSymbol: '伸手', sourceAddress: 'right', windowStart: 40, windowEnd: 59 } },
    ] } };
    if (op.kind === 'rehearse') return { status: 'fla-symbols', result: { kind: 'rehearsal', sequenceId: version,
      fps: 30, canvas: { width: 120, height: 60 }, frames: Array.from({ length: 60 }, (_, frameIndex) => ({
        frameIndex, x: frameIndex, y: 0, width: 60, height: 60, pngBase64: frameIndex === 0 ? 'EEEE' : 'FFFF',
      })).slice(op.clip?.startFrameIndex ?? 0, op.clip ? op.clip.endFrameIndex + 1 : 60) } };
    if (op.kind === 'prepare') return { status: 'fla-symbols', result: { kind: 'ready', prepared: { mode: op.mode } } };
    const name = op.kind === 'inspect' ? op.libraryItemName : item.libraryItemName;
    return { status: 'fla-symbols', result: { kind: 'preview', jobId: entryId, previewId: version,
      code: name === '乙/打坐' ? '0000ABCE' : item.code,
      pngBase64: 'AAAA', modes: ['snapshot', 'sequence', 'graphic', ...(definitionAvailable ? ['definition'] : [])], target: { sourceLibraryItemName: name,
        frameCount: 60, selectedFrameIndex: op.kind === 'frame' || op.kind === 'inspect' ? op.frameIndex ?? 0 : 0 } } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submitted } });
  editorProjectStore.open('D:/director.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onClose = vi.fn();
  const onPlaceFlaSymbol = vi.fn().mockResolvedValue(undefined);
  const dock = document.body.appendChild(document.createElement('section'));
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item =>
    item.getAttribute('aria-label') === label || item.textContent?.trim() === label)!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose, onSelect: vi.fn(), onPlaceFlaSymbol, dockTarget: { current: dock } })));
    await act(async () => button('查找元件').click());
    const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索元件"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '#0000ABCD');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'search', search: '#0000ABCD' } });
    await act(async () => button('深入元件库').click());
    expect(submitted).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'search', search: '#0000ABCD', includeLibrary: true } });
    await act(async () => button('返回资源库').click());
    await act(async () => button('查找元件').click());
    expect(button('深入元件库').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector<HTMLInputElement>('input[aria-label="搜索元件"]')!.value).toBe('#0000ABCD');
    await act(async () => button('乙/背面').click());
    expect(document.querySelector('img[alt="乙/背面"]')).toBeTruthy();
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="采用方式"]')?.value).toBe('sequence');
    const dragStage = host.appendChild(document.createElement('aside'));
    dragStage.id = 'project-canvas-stage';
    const dragCanvas = dragStage.appendChild(document.createElement('canvas'));
    dragCanvas.dataset.stageContent = 'true';
    dragCanvas.toDataURL = () => 'data:image/png;base64,CCCC';
    await act(async () => button('停靠到资源栏').click());
    const dragCandidate = async (destination: TrialDestination) => {
      const source = dock.querySelector<HTMLButtonElement>('.fla-symbol-list > button[aria-pressed]')!;
      expect(source?.getAttribute('draggable'), source?.outerHTML ?? dock.textContent ?? '').toBe('true');
      // Happy DOM does not reflect this enumerated HTML attribute into the native property.
      source.draggable = true;
      const transfer = new DataTransfer(), event = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.assign(event, { dataTransfer: transfer });
      await act(async () => source.dispatchEvent(event));
      expect(hasTrialDrag(transfer)).toBe(true);
      await act(async () => expect(dropTrial(transfer, { projectId: snapshot.project.id,
        projectInstanceId: editorProjectStore.getProjectInstanceId()!, projectRevision: snapshot.revision,
        shotId: shotStore.getCurrentShotId()! }, destination)).toBe(true));
    };
    const actor = { kind: 'part' as const, point: { x: 400, y: 300 }, partId: 'hand', layerId: 'actor',
      label: '角色 · 手', autoKey: false, timeMs: 0, selection: captureTrialPartSelection() };
    await dragCandidate(actor);
    const actorTrial = document.querySelector('[role="dialog"][aria-label="替换实例部件"]')!;
    expect(actorTrial.textContent).toContain('角色 · 手');
    expect(actorTrial.querySelector('[aria-label="试摆大小"]')).toBeNull();
    expect(actorTrial.querySelector('img[alt="待换入的原生元件"]')).toBeTruthy();
    expect(actorTrial.querySelector<HTMLSelectElement>('[aria-label="试摆采用方式"]')?.value).toBe('graphic');
    await act(async () => actorTrial.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    const timeline = { kind: 'timeline' as const, timeMs: 500 };
    await dragCandidate(timeline);
    const timelineTrial = document.querySelector('[role="dialog"][aria-label="插入片段"]')!;
    expect(timelineTrial.textContent).toContain('00:00.500');
    expect([...timelineTrial.querySelector<HTMLSelectElement>('[aria-label="试摆采用方式"]')!.options].map(row => row.value)).toEqual(['graphic', 'sequence']);
    await act(async () => timelineTrial.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    // A shelf handoff may not include the source's stage occurrence.
    definitionAvailable = true;
    item.location = 'unknown';
    await act(async () => button('乙/背面').click());
    await dragCandidate(actor);
    const part = document.querySelector('[role="dialog"][aria-label="替换实例部件"]')!;
    expect(part.querySelector<HTMLSelectElement>('[aria-label="试摆采用方式"]')?.value).toBe('definition');
    await act(async () => part.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    definitionAvailable = false;
    item.location = 'nested';
    await act(async () => button('乙/背面').click());
    expect(onPlaceFlaSymbol).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => button('展开百宝阁').click());
    await act(async () => button('收起百宝阁').click());
    dragStage.remove();
    const notesButton = button('镜头场记');
    notesButton.focus();
    await act(async () => notesButton.click());
    const notes = document.querySelector('dialog[aria-label="镜头场记"]')!;
    await act(async () => { notes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.activeElement).toBe(notesButton);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('img[alt="乙/背面"]')).toBeTruthy();
    await act(async () => button('对照同名 PNG').click());
    expect(document.querySelector('img[alt="同名 PNG"]')?.getAttribute('src')).toBe('data:image/png;base64,BBBB');
    expect(document.querySelector('img[alt="乙/背面"]')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    const difference = document.querySelector<HTMLInputElement>('input[aria-label="对照差异"]')!;
    expect(difference).toBeTruthy();
    rejectKeep = true;
    difference.value = '袖口颜色不同';
    await act(async () => button('记入选集').click());
    expect(document.body.textContent).toContain('差异已保存、当前帧未加入选集');
    expect(difference.value).toBe('');
    rejectKeep = false;
    difference.value = '袖口颜色不同';
    await act(async () => button('记入选集').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token, operation: {
      kind: 'shelf', action: { type: 'material-note', source: { relativePath: item.relativePath, sourceVersion: item.sourceVersion,
        archiveEntry: undefined }, companion: item.companions[0], jobId: entryId, previewId: version, companionDigest: 'a'.repeat(64), text: '袖口颜色不同' },
    } });
    expect(submitted).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'shelf', action: { type: 'keep', jobId: entryId, previewId: version } } });
    expect(submitted.mock.calls.some(([request]) => request.kind === 'fla-symbols' && request.operation.kind === 'shelf' &&
      request.operation.action.type === 'edit')).toBe(false);
    expect(difference.value).toBe('');
    await act(async () => button('关联材料').click());
    await act(async () => button('读说明').click());
    expect(document.querySelector('.arsenal-material-description')?.textContent).toBe('<script>作者说明</script>');
    expect(document.querySelector('.arsenal-material-description script')).toBeNull();
    await act(async () => button('解除关联').click());
    expect(button('对照同名 PNG')).toBeUndefined();
    expect(document.querySelector('img[alt="同名 PNG"]')).toBeNull();
    expect(document.querySelector('img[alt="乙/背面"]')).toBeTruthy();
    await act(async () => button('下一帧').click());
    expect(submitted).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'frame', jobId: entryId, previewId: version, frameIndex: 1 } });
    expect(input.value).toBe('#0000ABCD');
    await act(async () => button('放大查看').click());
    expect(button('圈选找图')).toBeTruthy();
    await act(async () => button('退出大图').click());
    await act(async () => button('展开百宝阁').click());
    let release!: () => void;
    waitForFrame = new Promise<void>(resolve => { release = resolve; });
    await act(async () => button('下一帧').click());
    await act(async () => button('浏览图片').click());
    await act(async () => button('影音').click());
    await act(async () => { release(); await waitForFrame; });
    waitForFrame = undefined;
    expect(button('影音').getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('查找元件列表').click());
    expect(document.querySelector('.fla-symbol-playhead output')?.textContent).toContain('3 / 60');
    await act(async () => button('上一帧').click());
    const divider = (name: string) => document.querySelector<HTMLElement>('[role="separator"][aria-label="' + name + '"]')!;
    const left = divider('调整来源栏宽度'), right = divider('调整预览栏宽度');
    const arrow = () => new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    expect(left).toBeTruthy();
    expect(right).toBeTruthy();
    const orig = [Number(left.getAttribute('aria-valuenow')), Number(right.getAttribute('aria-valuenow'))];
    await act(async () => { left.dispatchEvent(arrow()); right.dispatchEvent(arrow()); });
    expect(Number(left.getAttribute('aria-valuenow'))).toBeGreaterThan(orig[0]!);
    expect(Number(right.getAttribute('aria-valuenow'))).toBeLessThan(orig[1]!);
    await act(async () => button('来源栏').click());
    expect(divider('调整来源栏宽度')).toBeNull();
    await act(async () => button('来源栏').click());
    expect(Number(divider('调整来源栏宽度').getAttribute('aria-valuenow'))).toBeGreaterThan(orig[0]!);
    await act(async () => right.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(Number(right.getAttribute('aria-valuenow'))).toBe(orig[1]!);
    expect(document.querySelector('.fla-symbol-list [aria-label="乙/背面"]')?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('演员档案').click());
    expect(document.querySelector('.arsenal-actor')?.textContent).toContain('乙');
    const filter = document.querySelector<HTMLInputElement>('[aria-label="筛选造型"]')!;
    const filterPoses = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(filter, value);
      filter.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await filterPoses('打坐');
    expect(button('切换造型 背面')).toBeUndefined();
    await act(async () => button('切换造型 打坐').click());
    await filterPoses('');
    expect(document.querySelector('.fla-symbol-detail img')?.getAttribute('alt')).toBe('乙/打坐');
    expect(button('切换造型 打坐')?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('切换造型 背面').click());
    await act(async () => button('返回候选').click());
    expect(document.querySelector('.arsenal-actor')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('[aria-label="搜索元件"]')!.value).toBe('#0000ABCD');
    expect(onPlaceFlaSymbol).not.toHaveBeenCalled();
    await act(async () => button('浏览图片').click());
    expect(button('从画布找图')).toBeTruthy();
    expect(button('从图片或视频找图')).toBeTruthy();
    const box = document.querySelector<HTMLElement>('[aria-label="搜索图片"]')!;
    const paste = (files: File[]) => Object.assign(new Event('paste', { bubbles: true, cancelable: true }),
      { clipboardData: { files } });
    const text = paste([]);
    await act(async () => { box.focus(); box.dispatchEvent(text); });
    expect(text.defaultPrevented).toBe(false);
    const sample = paste([new File(['picture'], 'paste.png', { type: 'image/png' })]);
    await act(async () => { box.dispatchEvent(sample); });
    expect(sample.defaultPrevented).toBe(true);
    expect(button('搜全图')).toBeTruthy();
    const aspect = document.querySelector<HTMLSelectElement>('[aria-label="找图关注点"]')!;
    expect(Array.from(aspect.options).map(o => o.textContent)).toEqual(['外观', '身份线索（推测）', '气质线索（推测）', '画风', '姿势', '服装', '颜色', '构图']);
    await act(async () => {
      aspect.value = 'pose';
      aspect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(aspect.title).toContain('轮廓');
    expect(button('下一件')).toBeUndefined();
    await act(async () => button('退出大图').click());
    expect(document.activeElement).toBe(box);
    await act(async () => button('纯图模式').click());
    expect(document.querySelector('.arsenal-caption')).toBeNull();
    await act(async () => button('item.png').click());
    expect(document.querySelector('img[alt="item.png"]')?.getAttribute('src')).toBe('data:image/png;base64,CCCC');
    expect(button('放入镜头')).toBeUndefined();
    const picture = button('item.png');
    await act(async () => {
      picture.focus();
      picture.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    const quick = document.querySelector<HTMLElement>('[aria-label="大图预览"]')!;
    expect(quick?.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,CCCC');
    expect(button('圈选找图')).toBeTruthy();
    await act(async () => quick.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.querySelector('[aria-label="大图预览"]')).toBeNull();
    expect(document.activeElement).toBe(picture);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => button('找相似').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'visual', reference: item.companions[0] } });
    await act(async () => button('查找元件列表').click());
    expect(document.querySelector<HTMLInputElement>('input[aria-label="搜索元件"]')?.value).toBe('#0000ABCD');
    expect(document.querySelector('output')?.textContent).toContain('2 / 60');
    await act(async () => button('浏览图片').click());
    await act(async () => button('item.png').click());
    await act(async () => button('关联材料').click());
    expect(button('查看文件中的元件')).toBeUndefined();
    await act(async () => button('恢复关联').click());
    await act(async () => button('查看文件中的元件').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'search', search: '', file: item.relativePath, includeLibrary: true } });
    expect(button('放入镜头')).toBeUndefined();
    expect(document.querySelector('.fla-symbol-list')?.textContent).not.toContain('item.fla');
    await act(async () => button('返回图片').click());
    expect(button('item.png').getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('查找元件列表').click());
    await act(async () => button('乙/背面').click());
    await act(async () => button('下一帧').click());
    await act(async () => button('加入选集').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'shelf', action: { type: 'keep', jobId: entryId, previewId: version } } });
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
      observe(target: Element) { this.callback([{ target, isIntersecting: true }]); }
      disconnect() {}
    });
    await act(async () => button('选集').click());
    expect(document.querySelector('.arsenal-shelf img')?.getAttribute('src')).toBe('data:image/png;base64,DDDD');
    const pick = button('选集 乙/背面 第 2 帧');
    vi.useFakeTimers();
    try {
      await act(async () => {
        pick.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(document.querySelector('.arsenal-shelf img')?.getAttribute('src')).toBe('data:image/png;base64,EEEE');
      await act(async () => pick.dispatchEvent(new PointerEvent('pointerout', { bubbles: true })));
      expect(document.querySelector('.arsenal-shelf img')?.getAttribute('src')).toBe('data:image/png;base64,DDDD');
      await act(async () => button('悬停试播').click());
      await act(async () => {
        pick.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(document.querySelector('.arsenal-shelf img')?.getAttribute('src')).toBe('data:image/png;base64,DDDD');
    } finally { vi.useRealTimers(); }
    await act(async () => pick.click());
    expect(button('加入选集')).toBeDefined();
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token, operation: {
      kind: 'shelf', action: { type: 'reconnect', id: version } } });
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token, operation: {
      kind: 'inspect', relativePath: 'folder/item.fla', sourceVersion: 'v1', libraryItemName: '乙/背面', frameIndex: 1 } });
    await act(async () => button('锁定候选').click());
    expect(button('锁定候选').getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('撤销选集修改').click());
    expect(button('锁定候选').getAttribute('aria-pressed')).toBe('false');
    const requests = submitted.mock.calls.length;
    const savedShelf = document.querySelector('.arsenal-shelf')!;
    await act(async () => button('停靠到资源栏').click());
    expect(dock.querySelector('[role="region"] .arsenal-shelf')).toBe(savedShelf);
    expect(dock.querySelector('[aria-modal="true"]')).toBeNull();
    expect(dock.querySelector('[aria-label="筛选选集"]')).toBe(document.activeElement);
    await act(async () => button('展开百宝阁').click());
    expect(dock.childElementCount).toBe(0);
    expect(document.querySelector('[aria-modal="true"] .arsenal-shelf')).toBe(savedShelf);
    expect(document.querySelector('output')?.textContent).toContain('2 / 60');
    expect(submitted.mock.calls).toHaveLength(requests);
    await act(async () => button('收起百宝阁').click());
    expect(document.querySelector('output')?.textContent).toContain('2 / 60');
    const stage = host.appendChild(document.createElement('aside'));
    stage.id = 'project-canvas-stage';
    const canvas = stage.appendChild(document.createElement('canvas'));
    canvas.dataset.stageContent = 'true';
    canvas.toDataURL = () => 'data:image/png;base64,CCCC';
    await act(async () => button('镜头试摆').click());
    const trial = document.querySelector<HTMLElement>('[role="dialog"][aria-label="镜头试摆"]')!;
    expect(trial.querySelector('img[alt="试摆背景"]')?.getAttribute('src')).toBe('data:image/png;base64,CCCC');
    expect(trial.querySelector('img[alt="试摆候选"]')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    const board = trial.querySelector<HTMLElement>('.arsenal-stage-board')!;
    board.getBoundingClientRect = () => new DOMRect(20, 50, 960, 540);
    board.setPointerCapture = vi.fn();
    await act(async () => {
      board.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 3, isPrimary: true, clientX: 500, clientY: 320, bubbles: true }));
      board.dispatchEvent(new PointerEvent('pointerup', { pointerId: 3, isPrimary: true, clientX: 740, clientY: 185, bubbles: true }));
    });
    const figure = board.querySelector<HTMLImageElement>('img[alt="试摆候选"]')!;
    expect([figure.style.left, figure.style.top]).toEqual(['75%', '25%']);
    const mode = trial.querySelector<HTMLSelectElement>('[aria-label="试摆采用方式"]')!;
    await act(async () => { mode.value = 'sequence'; mode.dispatchEvent(new Event('change', { bubbles: true })); });
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await act(async () => button('试播逐帧动画').click());
      expect(button('暂停试播')).toBeTruthy();
      await act(async () => vi.advanceTimersByTimeAsync(1001));
      expect(trial.querySelector('output:last-of-type')?.textContent).toBe('31 / 60');
      await act(async () => button('暂停试播').click());
    } finally { vi.useRealTimers(); }
    await act(async () => button('试摆下一帧').click());
    expect(figure.getAttribute('src')).toBe('data:image/png;base64,FFFF');
    const editFrame = async (label: string, number: number) => {
      const field = trial.querySelector<HTMLInputElement>('[aria-label="' + label + '"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, String(number));
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await act(async () => trial.querySelector<HTMLButtonElement>('[aria-label="动画选段"]')!.click());
    await editFrame('选段起始帧', 55);
    await editFrame('选段结束帧', 51);
    expect(button('采用试摆').disabled).toBe(true);
    expect(button('试播逐帧动画').disabled).toBe(true);
    await editFrame('选段结束帧', 60);
    expect(button('采用试摆').disabled).toBe(false);
    await act(async () => button('试播逐帧动画').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'rehearse', jobId: entryId, previewId: version, clip: { startFrameIndex: 54, endFrameIndex: 59 } } });
    await act(async () => button('暂停试播').click());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const before = submitted.mock.calls.length;
      await editFrame('选段起始帧', 5);
      await editFrame('选段起始帧', 57);
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(submitted.mock.calls).toHaveLength(before + 1);
      expect(submitted).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: token,
        operation: { kind: 'frame', jobId: entryId, previewId: version, frameIndex: 56 } });
      expect(trial.querySelector('output:last-of-type')?.textContent).toBe('57 / 60');
      await act(async () => button('试摆下一帧').click());
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(trial.querySelector('output:last-of-type')?.textContent).toBe('58 / 60');
    } finally { vi.useRealTimers(); }
    expect(button('试播逐帧动画')).toBeTruthy();
    expect(figure.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(onPlaceFlaSymbol).not.toHaveBeenCalled();
    const control = (name: string) => trial.querySelector<HTMLButtonElement>('[aria-label="' + name + '"]')!;
    await act(async () => control('查找部件动作').click());
    await act(async () => control('手 · 伸手 · 41–60').click());
    await act(async () => control('选取 51–55').click());
    await act(async () => control('查找部件动作').click());
    await act(async () => control('查找部件动作').click());
    expect(control('手 · 伸手 · 41–60').getAttribute('aria-pressed')).toBe('true');
    await act(async () => control('选取 56–60').click());
    await act(async () => button('试播逐帧动画').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'rehearse', jobId: entryId, previewId: version, clip: { startFrameIndex: 50, endFrameIndex: 59,
        subject: { sourceLayerName: '手', occurrenceSymbol: '伸手', sourceAddress: 'right', windowStart: 40, windowEnd: 59 } } } });
    await act(async () => button('暂停试播').click());
    const scope = trial.querySelector<HTMLSelectElement>('[aria-label="选段画面"]')!;
    expect(scope.value).toBe('full');
    await act(async () => { scope.value = 'subject'; scope.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('试播逐帧动画').click());
    expect(submitted).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: token,
      operation: { kind: 'rehearse', jobId: entryId, previewId: version, clip: { startFrameIndex: 50, endFrameIndex: 59,
        subjectOnly: true, subject: { sourceLayerName: '手', occurrenceSymbol: '伸手', sourceAddress: 'right', windowStart: 40, windowEnd: 59 } } } });
    await act(async () => button('暂停试播').click());
    await act(async () => { mode.value = 'snapshot'; mode.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(figure.getAttribute('src')).toBe('data:image/png;base64,AAAA');
    submitted.mockRejectedValueOnce(Error('来源已变化，请重新精查。'));
    await act(async () => pick.click());
    expect(trial.querySelector('[role=alert]')?.textContent).toContain('来源已变化');
    expect(trial.querySelector('img[alt="试摆候选"]')).toBeNull();
    expect(button('采用试摆').disabled).toBe(true);
    await act(async () => pick.click());
    expect(button('采用试摆').disabled).toBe(false);
    await act(async () => trial.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(trial.isConnected).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(onPlaceFlaSymbol).not.toHaveBeenCalled();
    await act(async () => button('放入镜头').click());
    expect(onPlaceFlaSymbol).toHaveBeenCalledWith({ mode: 'snapshot' }, snapshot.project.shots[0]!.id, snapshot);
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    dock.remove();
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('chooses a directory, publishes explicitly, and hands the selected version to the normal import preview', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '演员', tags: ['双皮肤'],
    favorite: false, sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'cancelled' };
    if (request.kind === 'choose') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [] };
    if (request.kind === 'publish') return { status: 'entry', entry };
    if (request.kind === 'select') return { status: 'source', selection: { ok: true, status: 'selected',
      sourceToken: token, sourceProjectName: entry.name, items: [] } };
    return { status: 'error', message: 'Unexpected request in test.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onSelect = vi.fn();
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose: vi.fn(), onSelect })));
    await act(async () => button('选择资源库目录').click());
    expect(submit).toHaveBeenNthCalledWith(1, { kind: 'resume' });
    expect(submit).toHaveBeenNthCalledWith(2, { kind: 'choose' });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await act(async () => button('发布新版本').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'publish', libraryToken: token,
      characterId: IDS.character, scope: expect.objectContaining({ projectRoot: 'D:/actor.pandastage' }) }));
    await act(async () => button('预览并导入').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'select', entryId, libraryToken: token }));
    expect(onSelect).toHaveBeenCalledWith({ sourceToken: token, sourceProjectName: '邮差', items: [] });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('discards a delayed purge preview after deselection and requires a named confirmation for a fresh one', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '演员', tags: [],
    favorite: false, retired: true, sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const plan = { status: 'purge-plan' as const, plan: { entryId, versionId: version, retired: true,
    knownProjectCount: 1, unavailableProjectCount: 0, registryAvailable: true, activeSelection: false,
    canPurge: true, references: [] } };
  let complete: (value: ResourceLibraryNativeResponse) => void = () => undefined;
  const delayed = new Promise<ResourceLibraryNativeResponse>(resolve => { complete = resolve; });
  let checks = 0;
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [entry] };
    if (request.kind === 'purge-plan') return ++checks === 1 ? delayed : plan;
    if (request.kind === 'purge') return { status: 'purged', entryId, entry: null, residual: false };
    return { status: 'error', message: 'Unexpected request in test.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label);
  const retired = () => Array.from(document.querySelectorAll('label')).find(label => label.textContent === '显示退役')!
    .querySelector('input')!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, {
      snapshot: editorProjectStore.getSnapshot()!, onClose: vi.fn(), onSelect: vi.fn(),
    })));
    await act(async () => retired().click());
    await act(async () => button('邮差（已退役）')!.click());
    await act(async () => button('检查永久清理')!.click());
    await act(async () => retired().click());
    await act(async () => complete(plan));
    expect(button('确认永久删除此版本')).toBeUndefined();
    await act(async () => retired().click());
    await act(async () => button('邮差（已退役）')!.click());
    await act(async () => button('检查永久清理')!.click());
    await act(async () => button('确认永久删除此版本')!.click());
    expect(document.body.textContent).toContain('永久删除「邮差」第 1 版');
    expect(submit.mock.calls.some(([request]) => request.kind === 'purge')).toBe(false);
    await act(async () => button('永久删除')!.click());
    expect(submit).toHaveBeenLastCalledWith({ kind: 'purge', libraryToken: token, entryId, versionId: version, confirmPermanent: true });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('opens exact first and last action uses, and resets the name draft when selecting through search', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const secondId = '10000000-0000-4000-8000-000000000053';
  const onClose = vi.fn();
  let failFrame = false;
  const firstEvent = '10000000-0000-4000-8000-000000000054';
  const lastEvent = '10000000-0000-4000-8000-000000000055';
  const firstEntry = { id: entryId, kind: 'whole-shot' as const, name: '镜头 A', category: '', tags: [],
    favorite: false, sourceProjectId: IDS.project, definitionId: IDS.shot,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const secondEntry = { ...firstEntry, id: secondId, name: '镜头 B' };
  let finishFrame: ((response: ResourceLibraryNativeResponse) => void) | undefined;
  let delayFrame = false;
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [firstEntry, secondEntry] };
    if (request.kind === 'muse-search') return { status: 'muse-search', museSearch: {
      searchId: version, revision: request.scope.baseRevision, historyChoices: [], historyUnavailable: 0,
      appearanceMode: 'not-requested', rhythmMode: 'not-measured', filters: request.search.filters, truncated: false,
      rows: [{ key: 'actionB', name: '拍桌', kind: 'part', labels: [], matches: [],
        appearance: { mode: 'not-measured', reason: '' }, rhythm: { mode: 'not-measured', reason: '' },
        locator: { scope: 'library', entryId: secondId, versionId: version, definitionId: IDS.shot,
          subObjectId: firstEvent, uses: [{ shotId: IDS.shot, layerId: IDS.layerChar, eventId: firstEvent, shotName: '镜头 B', startMs: 0, endMs: 42 },
            { shotId: IDS.shot, layerId: IDS.layerChar, eventId: lastEvent, shotName: '镜头 B', startMs: 958, endMs: 1000 }] } }],
    } };
    if (request.kind === 'muse-open-library-use') {
      if (failFrame) return { status: 'error', message: '库中原帧暂不可用，请恢复库版本后重试。' };
      if (delayFrame) return await new Promise<ResourceLibraryNativeResponse>(resolve => { finishFrame = resolve; });
      return { status: 'muse-frame', image: 'data:image/png;base64,AAAA' };
    }
    return { status: 'error', message: 'Unexpected request in test.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/actor.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  const editName = () => Array.from(document.querySelectorAll('label')).find(label => label.textContent === '名称')!.querySelector('input')!;
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose, onSelect: vi.fn() })));
    await act(async () => button('镜头 A').click());
    expect(editName().value).toBe(firstEntry.name);
    const include = document.querySelector<HTMLInputElement>('input[placeholder="如：老板，西装"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(include, '红领带');
      include.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const scroller = document.querySelector<HTMLElement>('.project-resource-import-body')!;
    await act(async () => button('联查所选来源').click());
    const first = button('镜头 B · 0–42 ms · 查看库中片段原帧');
    scroller.scrollTop = 420;
    await act(async () => first.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'muse-open-library-use',
      searchId: version, rowKey: 'actionB', useIndex: 0 }));
    expect(document.querySelector('figure img')?.getAttribute('alt')).toBe('镜头 B · 0 ms');
    expect(document.activeElement).toBe(button('关闭片段原帧'));
    scroller.scrollTop = 12;
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(first);
    expect(scroller.scrollTop).toBe(420);
    expect(include.value).toBe('红领带');
    const last = button('镜头 B · 958–1000 ms · 查看库中片段原帧');
    await act(async () => last.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'muse-open-library-use',
      searchId: version, rowKey: 'actionB', useIndex: 1 }));
    expect(document.querySelector('figure img')?.getAttribute('alt')).toBe('镜头 B · 958 ms');
    await act(async () => button('关闭片段原帧').click());
    expect(document.activeElement).toBe(last);
    failFrame = true;
    await act(async () => last.click());
    expect(document.querySelector('[role=alert]')?.textContent).toContain('库中原帧暂不可用');
    expect(last.isConnected).toBe(true);
    failFrame = false;
    await act(async () => button('查看该部件所属的库版本').click());
    expect(editName().value).toBe(secondEntry.name);
    expect(button('保存名称').disabled).toBe(true);
    delayFrame = true;
    await act(async () => button('镜头 B · 958–1000 ms · 查看库中片段原帧').click());
    await act(async () => button('镜头 A').click());
    await act(async () => finishFrame!({ status: 'muse-frame', image: 'data:image/png;base64,AAAA' }));
    expect(document.querySelector('figure img')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('scopes an approved old-shot report to the current project instance and mounted library', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const approved = '10000000-0000-4000-8000-000000000055';
  const nextToken = '10000000-0000-4000-8000-000000000056';
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '', tags: [],
    favorite: false, sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' },
      { id: approved, publishedAt: '2026-12-16T15:17:00.000Z', review: 'approved' as const }] };
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library A', libraryToken: token, entries: [entry] };
    if (request.kind === 'choose') return { status: 'catalog', directoryName: 'Library B', libraryToken: nextToken, entries: [entry] };
    if (request.kind === 'sync' && request.impactScope) return { status: 'sync-plan', sync: {
      characterId: IDS.character, entryId, installedVersionId: version, availableVersionId: approved,
      mode: 'follow', structuralChange: false, changes: [], occurrenceImpact: { scope: request.impactScope,
        rows: [{ shotId: IDS.shot, shotName: '甲目录的原镜名', layerId: IDS.layerChar, layerName: '旧演员', motionEventCount: 1, parts: [] }] },
    } };
    return { status: 'error', message: 'Unexpected request.' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  const base = buildProject();
  const project = { ...base, characters: base.characters.map(character => ({ ...character,
    importProvenance: { sourceProjectId: IDS.project, sourceDefinitionId: IDS.character,
      library: { entryId, versionId: version, mode: 'follow' as const } } })) };
  editorProjectStore.open('D:/original.pandastage', project);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = () => root.render(createElement(LocalResourceLibraryDialog, {
    snapshot: editorProjectStore.getSnapshot()!, onClose: vi.fn(), onSelect: vi.fn(),
  }));
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  const report = () => document.querySelector('[aria-label="认可版旧镜影响"]');
  try {
    await act(async () => render());
    await act(async () => button('看认可版对旧镜的影响').click());
    expect(report()?.textContent).toContain('甲目录的原镜名');
    await act(async () => button('重新定位目录').click());
    expect(report()).toBeNull();
    expect(document.body.textContent).toContain('Library B');
    await act(async () => button('看认可版对旧镜的影响').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sync', libraryToken: nextToken }));
    expect(report()).not.toBeNull();
    const original = editorProjectStore.getSnapshot()!;
    await act(async () => {
      editorProjectStore.open('D:/same-id-copy.pandastage', project);
      render();
    });
    expect(editorProjectStore.getSnapshot()).toMatchObject({ revision: original.revision, project: { id: original.project.id } });
    expect(report()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});


it('shows only both exact approved local bitmap reads for one selected old-shot part, and drops late bytes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const approved = '10000000-0000-4000-8000-000000000055';
  const fixture = buildBoneFixture(2);
  const sourcePartId = crypto.randomUUID(), localPartId = fixture.partIds[0]!;
  let delayProof = false;
  let finishProof: (() => void) | undefined;
  const original = { id: IDS.assetChar, sha256: 'a'.repeat(64) };
  const replacement = { id: IDS.assetChar2, sha256: 'b'.repeat(64) };
  const entry = { id: entryId, kind: 'character' as const, name: '邮差', category: '', tags: [], favorite: false,
    sourceProjectId: IDS.project, definitionId: IDS.character,
    versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' },
      { id: approved, publishedAt: '2026-12-16T15:17:00.000Z', review: 'approved' as const }] };
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library A', libraryToken: token, entries: [entry] };
    if (request.kind !== 'sync' || !request.impactScope) throw new Error('A comparison cannot apply or select a shared update.');
    const reply: ResourceLibraryNativeResponse = { status: 'sync-plan', sync: {
      characterId: fixture.characterId, entryId, installedVersionId: version, availableVersionId: approved,
      mode: 'follow', structuralChange: false, changes: [],
      occurrenceImpact: { scope: request.impactScope, rows: [{ shotId: IDS.shot, shotName: '待试旧镜', layerId: fixture.layerId,
        layerName: '旧演员', motionEventCount: 1, parts: [{ sourcePartId, localPartId, name: '袖口', status: 'available',
          artwork: { originalAssetId: original.id, replacementAssetId: replacement.id } }] }] },
      ...(request.proposalPartId && { verifiedArtworkProposal: { status: 'verified-read-only', revision: request.scope.baseRevision,
        shotId: IDS.shot, layerId: fixture.layerId, sourcePartId, localPartId, original, replacement } }),
    } };
    return request.proposalPartId && delayProof
      ? new Promise(resolve => { finishProof = () => resolve(reply); }) : reply;
  });
  let delayReplacement = false, failReplacement = false;
  let finish: (() => void) | undefined;
  const read = vi.fn<(request: AssetCanvasImageReadRequest) => Promise<AssetCanvasImageReadResponse>>(async request => {
    const ready: AssetCanvasImageReadResponse = { ok: true, status: 'ready', assetId: request.assetId,
      mimeType: 'image/png', width: 1, height: 1, byteLength: 1, bytes: new Uint8Array([request.assetId === original.id ? 17 : 34]) };
    if (request.assetId !== replacement.id) return ready;
    if (failReplacement) return { ok: false, error: { code: 'ASSET_CANVAS_IMAGE_HASH_MISMATCH', assetId: request.assetId,
      message: 'image changed after the proposal' } };
    return delayReplacement ? new Promise(resolve => { finish = () => resolve(ready); }) : ready;
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit }, assets: { readCanvasImage: read } });
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockImplementationOnce(() => 'blob:old').mockImplementationOnce(() => 'blob:new');
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const { project: base } = fixture;
  const project = { ...base,
    assets: base.assets.map(row => ({ ...row, sha256: [original, replacement].find(asset => asset.id === row.id)?.sha256 ?? row.sha256 })),
    characters: base.characters.map(character => character.id !== fixture.characterId ? character : ({ ...character,
      importProvenance: { sourceProjectId: IDS.project, sourceDefinitionId: IDS.character,
        library: { entryId, versionId: version, mode: 'follow' as const } } })) };
  const projectRoot = 'D:/original.pandastage';
  editorProjectStore.open(projectRoot, project);
  const initial = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onSelect = vi.fn();
  const preview = vi.fn(() => true);
  const render = () => root.render(createElement(LocalResourceLibraryDialog, {
    snapshot: editorProjectStore.getSnapshot()!, onClose: vi.fn(), onSelect, onPreviewApprovedArtwork: preview,
  }));
  const click = async (label: string) => {
    await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === label)!.click());
  };
  const pair = () => document.querySelector('[aria-label="认可版画稿对照"]');
  try {
    await act(async () => render());
    await click('看认可版对旧镜的影响');
    await click('核对画稿');
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sync', versionId: approved, libraryToken: token,
      proposalPartId: sourcePartId, impactScope: { kind: 'instance', shotId: IDS.shot, layerId: fixture.layerId } }));
    expect(read.mock.calls.flat()).toEqual([original, replacement].map(({ id: assetId, sha256 }) => ({ projectRoot, assetId, sha256 })));
    expect(pair()?.textContent).toContain('不代表镜头合成画面；未采纳');
    const images = [...pair()!.querySelectorAll('img')];
    expect(images.map(image => [image.alt, image.getAttribute('src')])).toEqual([['旧镜原画', 'blob:old'], ['认可版新画', 'blob:new']]);
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(onSelect).not.toHaveBeenCalled();
    expect([...document.querySelectorAll('button')].some(button => button.textContent?.trim() === '采用此镜此部件')).toBe(false);
    await click('试看旧镜换稿');
    expect([...document.querySelectorAll('button')].some(button => button.textContent?.trim() === '采用此镜此部件')).toBe(true);
    expect(preview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: initial, shotId: IDS.shot, draft: expect.objectContaining({ shots: [{ ...initial.project.shots[0]!, layers:
        initial.project.shots[0]!.layers.map(layer => layer.id !== fixture.layerId ? layer :
          expect.objectContaining({ characterAppearance: { partImages: { [localPartId]: expect.objectContaining({ assetId: replacement.id }) } } })) }] }),
    }));
    expect(submit.mock.calls.filter(([request]) => request.kind === 'sync' && request.proposalPartId)).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(2); // Player handoff uses the exact compared bytes.
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    delayProof = true;
    await click('查看旧镜原版');
    expect(finishProof).toBeDefined();
    await click('关闭画稿对照');
    await act(async () => finishProof!());
    delayProof = false;
    expect(preview).toHaveBeenCalledTimes(1);
    expect(revokeUrl.mock.calls.flat()).toEqual(['blob:old', 'blob:new']);

    failReplacement = true;
    await click('核对画稿');
    expect(pair()?.textContent).toContain('无法核对两张原始位图');
    expect(pair()?.querySelector('img')).toBeNull();
    expect(createUrl).toHaveBeenCalledTimes(2);
    failReplacement = false;
    delayReplacement = true;
    await click('核对画稿');
    expect(finish).toBeDefined();
    await act(async () => {
      editorProjectStore.open('D:/same-id-copy.pandastage', project);
      render();
    });
    await act(async () => finish!());
    expect(pair()).toBeNull();
    expect(createUrl).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    createUrl.mockRestore();
    revokeUrl.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('selects trial parts, requires an exact preview, and publishes only pending', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fixture = buildBoneFixture(1);
  const actor = fixture.project.characters.find(row => row.id === fixture.characterId)!;
  if (actor.mode !== 'adaptive-parts') throw Error('fixture');
  const added = { ...actor.parts[0]!, partId: crypto.randomUUID(), source: { kind: 'manual' as const, sourceId: 'trial-hand' },
    displayName: '试装手势', drawOrder: 1 };
  const project = { ...fixture.project, shots: fixture.project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === fixture.layerId
    ? { ...layer, characterAppearance: { rig: { sourceRootTransform: actor.sourceRootTransform, parts: [...actor.parts, added], supplementVisibility: {} } } } : layer) })) };
  const entry = { id: entryId, kind: 'character' as const, name: actor.name, category: '', tags: [], favorite: false,
    sourceProjectId: IDS.project, definitionId: actor.id, versions: [{ id: version, publishedAt: '2026-12-16T15:15:00.000Z' }] };
  const digest = 'a'.repeat(64);
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [entry] };
    if (request.kind === 'trial-preview') return { status: 'trial-preview', trialPreview: {
      digest, selection: request.selection, previousVersionId: version, characterId: actor.id, characterName: actor.name,
      addedParts: [{ partId: added.partId, name: added.displayName, sourceId: added.source.sourceId, assetId: IDS.assetChar, assetName: '手', boneIds: [] }],
      hiddenParts: [], dependencyCount: 1, versionChanges: [{ partId: added.partId, name: added.displayName, status: 'added' }],
    } };
    if (request.kind === 'publish') return { status: 'entry', entry };
    return { status: 'error', message: 'unexpected' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  editorProjectStore.open('D:/trial.pandastage', project); const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(item => item.textContent?.trim() === label)!;
  const select = async (name: string, value: string) => {
    const control = [...document.querySelectorAll('label')].find(row => row.firstChild?.textContent === name)!.querySelector('select')!;
    await act(async () => { control.value = value; control.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose: vi.fn(), onSelect: vi.fn() })));
    await select('角色', actor.id); await select('来源', fixture.layerId);
    const checkbox = [...document.querySelectorAll('label')].find(row => row.textContent === added.displayName)!.querySelector('input')!;
    await act(async () => checkbox.click());
    expect(button('发布新版本').disabled).toBe(true);
    await act(async () => button('预览选件差异').click());
    expect(document.querySelector('[aria-label="试装发布差异"]')?.textContent).toContain(added.displayName);
    expect(button('发布新版本').disabled).toBe(false);
    await act(async () => checkbox.click());
    expect(button('发布新版本').disabled).toBe(true);
    await act(async () => checkbox.click()); await act(async () => button('预览选件差异').click());
    await act(async () => button('发布新版本').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'publish', pendingReview: true,
      trial: { selection: { shotId: fixture.shotId, layerId: fixture.layerId, partIds: [added.partId], hidePartIds: [], frameMs: 0 }, expectedDigest: digest } }));
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});

it('opens the remembered offline shelf and shows the saved cover without a source inspection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const card = { id: version, source: 'agent', candidate: { libraryItemName: '雾松', sourceVersion: 'v1',
    relativePath: 'folder/tree.fla', code: '1234ABCD' }, decision: 'keep', frameIndex: 1, frameCount: 60,
    favorite: false, approved: false, note: '雪山', tags: [] };
  const api = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: '雪林', libraryToken: token, offline: true, entries: [] };
    if (request.kind !== 'fla-symbols' || request.operation.kind !== 'shelf') return { status: 'cancelled' };
    if (request.operation.action.type === 'cover') return { status: 'fla-symbols', result: { kind: 'thumbnail', pngBase64: 'AQID' } };
    return { status: 'fla-symbols', result: { kind: 'shelf', items: [card], next: null, offline: true } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: api } });
  editorProjectStore.open('D:/offline.pandastage', buildProject());
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, {
      snapshot: editorProjectStore.getSnapshot()!, onClose: vi.fn(), onSelect: vi.fn(), onPlaceFlaSymbol: vi.fn(),
    })));
    expect(document.body.textContent).toContain('离线');
    await act(async () => document.querySelector<HTMLButtonElement>('.arsenal-shelf-item')!.click());
    expect(document.querySelector<HTMLImageElement>('.fla-symbol-detail img')?.src).toBe('data:image/png;base64,AQID');
    expect(api.mock.calls.some(([r]) => r.kind === 'fla-symbols' && ['inspect', 'prepare', 'search'].includes(r.operation.kind))).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="收藏候选"]')?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('P7 previews only the selected editable resource without publishing or conferring its permission', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const raw = buildProject();
  editorProjectStore.open('D:/actor.pandastage', { ...raw, assets: raw.assets.map(asset => asset.id === IDS.assetBg && asset.kind === 'image'
    ? { ...asset, usage: 'background' } : asset) });
  const snapshot = editorProjectStore.getSnapshot()!;
  let failed = false;
  const submit = vi.fn<(request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>>(async request => {
    if (request.kind === 'resume') return { status: 'catalog', directoryName: 'Library', libraryToken: token, entries: [] };
    if (request.kind === 'resource-preview' && failed) return { status: 'error', message: '正式预览失败' };
    if (request.kind === 'resource-preview') return { status: 'resource-preview', resourcePreview: { resource: request.resource,
      name: '背景', sourceName: '测试项目', metadataBytes: 100, availableAssetBytes: 0, total: 1, missing: 1, unverified: 0,
      restricted: 1, offset: 0, assets: [{ assetId: IDS.assetBg, name: '背景', relativePath: 'bg.png', availability: 'missing',
        distribution: 'restricted' }] } };
    return { status: 'error', message: 'unexpected request' };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library: submit } });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  try {
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot, onClose: vi.fn(), onSelect: vi.fn() })));
    const form = [...document.querySelectorAll('form')].find(form => form.textContent?.includes('发布所选资源'))!;
    const select = form.querySelector('select')!;
    await act(async () => { select.value = 'image:' + IDS.assetBg; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const inspect = [...form.querySelectorAll('button')].find(button => button.textContent === '核对资源包内容与授权')!;
    await act(async () => inspect.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'resource-preview', resource: { kind: 'image', id: IDS.assetBg }, offset: 0 }));
    expect(form.textContent).toContain('缺件 1');
    expect(form.textContent).toContain('限制转交');
    expect(form.textContent).toContain('接收方需另行核对使用权');
    expect(submit.mock.calls.some(([request]) => request.kind === 'publish-resource' || request.kind === 'publish')).toBe(false);
    failed = true;
    await act(async () => inspect.click());
    expect(document.body.textContent).toContain('正式预览失败');
    expect(form.textContent).not.toContain('缺件 1');
    failed = false;
    await act(async () => inspect.click());
    expect(form.textContent).toContain('缺件 1');
    const oldInstance = editorProjectStore.getProjectInstanceId();
    editorProjectStore.open(snapshot.projectRoot, snapshot.project);
    const reopened = editorProjectStore.getSnapshot()!;
    expect(reopened.revision).toBe(snapshot.revision);
    expect(editorProjectStore.getProjectInstanceId()).not.toBe(oldInstance);
    await act(async () => root.render(createElement(LocalResourceLibraryDialog, { snapshot: reopened, onClose: vi.fn(), onSelect: vi.fn() })));
    expect(form.textContent).not.toContain('缺件 1');
  } finally {
    await act(async () => root.unmount()); host.remove(); editorProjectStore.clear(); vi.unstubAllGlobals();
  }
});
