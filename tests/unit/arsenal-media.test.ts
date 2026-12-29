// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalMedia, type MediaItem } from '../../src/renderer/features/assets/ArsenalMedia';
import { FlaSymbolBrowser } from '../../src/renderer/features/assets/FlaSymbolBrowser';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { ResourceLibraryNativeRequest } from '../../src/shared/resource-library-api';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { ProjectSchema } from '../../src/domain';
import { buildProject, IDS } from './domain/testProject';

it('keeps the exact video and interval when adopting a preview, with a separate audition for audio', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const video = { relativePath: '夜市/风车.gif', sourceVersion: 'v1' };
  const movie = { relativePath: '夜市/风声.mp4', sourceVersion: 'v4' };
  const sound = { relativePath: '街道/叫卖.wav', sourceVersion: 'v2' };
  const pinned = (version: string) => version + ':sha256:' + 'a'.repeat(64);
  const audioId = '14100000-0000-4000-8000-000000000003';
  const initial = buildProject();
  const project = ProjectSchema.parse({ ...initial, assets: [...initial.assets, {
    id: audioId, name: '叫卖', kind: 'audio', relativePath: 'assets/voice.wav',
    mimeType: 'audio/wav', durationMs: 23000, metadata: { status: 'ready', warnings: [] },
  }] });
  let mediaDetached = true;
  const library = vi.fn(async (request: ResourceLibraryNativeRequest) => {
    if (request.kind === 'media-import' && request.sourceVersion === pinned('v2')) return {
      status: 'media-import', result: { ok: true, status: 'completed', project, projectChanged: false, baseRevision: 0, savedRevision: 0,
        results: [{ status: 'duplicate', duplicateOfAssetId: audioId, sourceName: '叫卖.wav' }] },
    };
    if (request.kind === 'media-import') return { status: 'media-import', result: { ok: true, status: 'cancelled' } };
    if (request.kind !== 'fla-symbols') throw Error('Unexpected operation.');
    const op = request.operation;
    if (op.kind === 'search' && op.scenes) return { status: 'fla-symbols', result: { kind: 'page',
      items: [{ relativePath: '夜市/风车.fla', libraryItemName: '第 1 场', displayName: '风车 · 夜景',
        sourceTimelineIndex: 0, sourceVersion: 'v3', code: '0123ABCD' }], next: null, scanned: 1, skipped: 0 } };
    if (op.kind === 'inspect' && op.sourceTimelineIndex === 0) return { status: 'fla-symbols', result: {
      kind: 'preview', jobId: 'test', previewId: 'test-still', code: '0123ABCD', pngBase64: 'AAAA', modes: ['sequence', 'snapshot'],
      target: { kind: 'scene', sourceTimelineIndex: 0, frameCount: 1, selectedFrameIndex: 0 } } };
    if (op.kind === 'media') return { status: 'fla-symbols', result: { kind: 'media', skipped: 0, next: null,
      items: [{ ...video, kind: 'video', related: ['夜市/风车.fla'] }, { ...sound, kind: 'audio' }, { ...movie, kind: 'video' }] } };
    if (op.kind === 'shelf' && op.action.type === 'material-attach') { mediaDetached = false; return { status: 'fla-symbols', result: { kind: 'material-links', materials: [] } }; }
    if (op.kind === 'shelf' && op.action.type === 'material-links') return { status: 'fla-symbols', result: { kind: 'material-links', materials: [{ relativePath: '夜市/风车.fla', sourceVersion: 'v3', kind: 'source', detached: mediaDetached, comparisons: [] }] } };
    if (op.kind === 'media-preview') return { status: 'fla-symbols', result: { kind: 'media-preview',
      ...(op.relativePath === sound.relativePath ? { audioSourceVersion: pinned(op.sourceVersion), audioBase64: 'AAAA', mimeType: 'audio/wav', durationMs: 23000,
          previewRange: op.auditionRange ? { startMs: 22000, endMs: 22750 } : { startMs: 0, endMs: 20000 } }
         : { videoSourceVersion: pinned(op.relativePath === video.relativePath ? video.sourceVersion : movie.sourceVersion),
            hasAudio: op.relativePath === movie.relativePath, ...(op.relativePath === video.relativePath && { playCount: 3 }), pngBase64: op.referenceRange ? 'BBBB' : 'AAAA', durationMs: op.referenceRange ? 500 : 2000, frameCount: 10,
            ...(op.motion ? { motionBase64: 'AQID', motionMimeType: 'video/webm', motionDurationMs: 500 } : {}) }) } };
    return { status: 'fla-symbols', result: { kind: 'page', items: [], next: null, scanned: 0, skipped: 0 } };
  });
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  editorProjectStore.open('D:/test.pandastage', project);
  shotStore.select(IDS.shot);
  const makeUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:motion-sample');
  const release = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const snapshot = editorProjectStore.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(item =>
    item.getAttribute('aria-label') === name || item.textContent?.trim() === name)!;
  const change = async (name: string, value: string) => act(async () => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="' + name + '"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', snapshot, directory: '原画', lastSearch: { current: { phrase: '', deep: false } },
      onClose: vi.fn(), setBusy: vi.fn(),
    })));
    await act(async () => button('展开百宝阁').click());
    await act(async () => button('影音').click());
    const list = host.querySelector('[aria-label="影音列表"]')!;
    expect(list.textContent).not.toContain('夜市');
    expect(button('风车.gif').title).toBe('夜市/风车.gif');
    await act(async () => button('风车.gif').click());
    expect(host.querySelector('img')?.getAttribute('src')).toContain('AAAA');
    await act(async () => button('选段').click());
    await change('开始秒数', '0.5');
    await change('结束秒数', '1');
    expect(button('逐帧入镜')).toBeUndefined();
    await act(async () => button('预览选段').click());
    expect(host.querySelector('img')?.getAttribute('src')).toContain('BBBB');
    expect(library.mock.calls.some(([r]) => r.kind === 'media-import')).toBe(false);
    expect(host.querySelector('video')).toBeNull();
    await act(async () => button('试播').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: 'token', operation: {
      kind: 'media-preview', ...video, sourceVersion: pinned(video.sourceVersion), verifyVideo: true, referenceRange: { startMs: 500, endMs: 1000 }, motion: 'frames',
    } });
    expect(makeUrl).toHaveBeenCalledTimes(1);
    const player = host.querySelector('video');
    expect(player?.src).toBe('blob:motion-sample');
    expect(player?.muted).toBe(true);
    expect(player?.controls).toBe(true);
    expect(player?.loop).toBe(false);
    const repeat = vi.spyOn(player!, 'play').mockResolvedValue(undefined);
    for (let i = 0; i < 3; i++) await act(async () => { player!.dispatchEvent(new Event('ended')); });
    expect(repeat).toHaveBeenCalledTimes(2);
    repeat.mockRestore();
    await act(async () => button('导入选段').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...video, sourceVersion: pinned(video.sourceVersion), scope: {
      projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId() }, referenceRange: { startMs: 500, endMs: 1000 } });
    timelineUiStore.seek(375, 3000);
    await act(async () => button('逐帧入镜').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...video, sourceVersion: pinned(video.sourceVersion), scope: {
      projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId() }, referenceRange: { startMs: 500, endMs: 1000 },
      videoFrames: { placement: { shotId: IDS.shot, startTimeMs: 375 } } });
    await act(async () => button('取图入镜').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...video, sourceVersion: pinned(video.sourceVersion), scope: {
      projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId() }, referenceRange: { startMs: 500, endMs: 1000 },
      videoFrames: { mode: 'still', placement: { shotId: IDS.shot } } });
    expect(button('取声入轨')).toBeUndefined();
    await act(async () => button('风声.mp4').click());
    await act(async () => button('选段').click());
    await change('开始秒数', '0.15');
    await change('结束秒数', '0.71');
    expect(button('取声入轨')).toBeUndefined();
    await act(async () => button('预览选段').click());
    await act(async () => button('试播').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: 'token', operation: {
      kind: 'media-preview', ...movie, sourceVersion: pinned(movie.sourceVersion), verifyVideo: true, referenceRange: { startMs: 150, endMs: 710 }, motion: 'with-audio',
    } });
    expect(host.querySelector('video')?.muted).toBe(true);
    await act(async () => button('取声入轨').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...movie, sourceVersion: pinned(movie.sourceVersion), scope: {
      projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId() }, referenceRange: { startMs: 150, endMs: 710 },
      videoAudio: { placement: { shotId: IDS.shot, startTimeMs: 375 } } });
    await change('开始秒数', '0.3');
    await change('结束秒数', '0.8');
    expect(button('声画一起入镜')).toBeUndefined();
    expect(host.querySelector('video')).toBeNull();
    await act(async () => button('预览选段').click());
    await act(async () => button('声画一起入镜').click());
    expect(library).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'media-import', ...movie,
      sourceVersion: pinned(movie.sourceVersion), referenceRange: { startMs: 300, endMs: 800 },
      videoFrames: { placement: { shotId: IDS.shot, startTimeMs: 375 }, withAudio: true } }));
    timelineUiStore.seek(0, 3000);
    await act(async () => button('叫卖.wav').click());
    expect(button('逐帧入镜')).toBeUndefined();
    expect(button('取图入镜')).toBeUndefined();
    expect(button('取声入轨')).toBeUndefined();
    expect(release).toHaveBeenCalledWith('blob:motion-sample');
    expect(host.querySelector('video')).toBeNull();
    expect(button('试听')).toBeTruthy();
    expect(host.querySelector('img')).toBeNull();
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', snapshot, directory: '原画', lastSearch: { current: { phrase: '', deep: false } },
      onClose: vi.fn(), setBusy: vi.fn(), docked: true,
    })));
    expect(host.querySelector<HTMLElement>('[aria-label="影音列表"]')?.hidden).toBe(true);
    expect(button('返回影音列表')).toBeTruthy();
    await act(async () => button('选段').click());
    await change('开始秒数', '22');
    await change('结束秒数', '24');
    expect(button('试听')).toBeUndefined();
    expect(button('导入原声')).toBeUndefined();
    await act(async () => button('预览选段').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: 'token', operation: {
      kind: 'media-preview', ...sound, verifyAudio: true, auditionRange: { startMs: 22000, endMs: 24000 },
    } });
    expect(host.textContent).toContain('22–22.75 秒');
    await act(async () => button('导入原声').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'media-import', libraryToken: 'token', ...sound, sourceVersion: pinned(sound.sourceVersion), scope: expect.any(Object) });
    const clips = () => editorProjectStore.getSnapshot()!.project.shots[0]!.audioClips;
    expect(clips()).toHaveLength(0);
    await act(async () => button('放入音效').click());
    expect(clips()).toMatchObject([{ role: 'sfx', assetId: audioId, startMs: 0, endMs: 750, offsetMs: 22000 }]);
    expect(editorProjectStore.undo()).toBe(true);
    expect(clips()).toHaveLength(0);
    expect(editorProjectStore.getSnapshot()!.project.assets.some(a => a.id === audioId)).toBe(true);
    timelineUiStore.seek(2500, 3000);
    await act(async () => button('放入配乐').click());
    expect(clips()).toMatchObject([{ role: 'bgm', startMs: 2500, endMs: 3000, offsetMs: 22000 }]);
    expect(host.textContent).toContain('已放入 0.5 秒');
    expect(editorProjectStore.undo()).toBe(true);
    timelineUiStore.seek(3000, 3000);
    await act(async () => button('放入音效').click());
    expect(host.textContent).toContain('播放头已在镜头末尾');
    expect(clips()).toHaveLength(0);
    await act(async () => button('返回影音列表').click());
    expect(host.querySelector<HTMLElement>('[aria-label="影音列表"]')?.hidden).toBe(false);
    expect(button('叫卖.wav')).toBeTruthy();
    await act(async () => button('风车.gif').click());
    await act(async () => button('关联材料').click());
    expect(button('查看文件中的元件')).toBeUndefined();
    await act(async () => button('恢复关联').click());
    await act(async () => button('查看文件中的元件').click());
    expect(library).toHaveBeenCalledWith({ kind: 'fla-symbols', libraryToken: 'token',
      operation: { kind: 'search', search: '', file: '夜市/风车.fla' } });
    expect(host.querySelector('.arsenal-clip')).toBeNull();
    expect(host.querySelector<HTMLSelectElement>('[aria-label="浏览范围"]')?.value).toBe('scenes');
    await act(async () => button('风车 · 夜景').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: 'token', operation: {
      kind: 'inspect', relativePath: '夜市/风车.fla', sourceVersion: 'v3', sourceTimelineIndex: 0,
    } });
    await act(async () => root.render(createElement(FlaSymbolBrowser, {
      libraryToken: 'token', snapshot, directory: '原画', lastSearch: { current: { phrase: '', deep: false } },
      onClose: vi.fn(), setBusy: vi.fn(),
    })));
    expect(host.querySelector<HTMLSelectElement>('[aria-label="采用方式"]')?.value).toBe('snapshot');
    expect(button('演员档案')).toBeUndefined();
    expect(host.querySelector('.fla-symbol-image img')?.getAttribute('src')).toContain('AAAA');
    expect(button('整场').getAttribute('aria-pressed')).toBe('true');
    await act(async () => button('查找元件列表').click());
    expect(button('深入元件库')).toBeTruthy();
    expect(host.textContent).toContain('没有匹配的元件');
    await act(async () => button('整场').click());
    expect(library).toHaveBeenLastCalledWith({ kind: 'fla-symbols', libraryToken: 'token',
      operation: { kind: 'search', search: '', file: '夜市/风车.fla', scenes: true } });
  } finally { await act(async () => root.unmount()); host.remove(); timelineUiStore.seek(0, 3000); editorProjectStore.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});


it('awaits a separate explicit cloud retrieval click while ordinary media stays usable', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const a = { kind: 'audio' as const, relativePath: '云端甲.wav', sourceVersion: 'v1', availability: 'cloud-only' as const };
  const b = { ...a, relativePath: '云端乙.wav' };
  const local = { kind: 'audio' as const, relativePath: '已到.wav', sourceVersion: 'v2' };
  const query = { search: '' };
  const invoke = vi.fn<Parameters<typeof ArsenalMedia>[0]['invoke']>(async op => {
    if (op.kind === 'media') return { kind: 'media', items: [a, b, local], skipped: 0, next: null };
    if (op.kind === 'retrieve-source') return { kind: 'source-retrieved', relativePath: op.relativePath, sourceVersion: 'v3' };
    if (op.kind === 'media-preview') return { kind: 'media-preview', audioBase64: 'AAAA', mimeType: 'audio/wav' };
    throw Error('Unexpected operation');
  });
  function Browser() {
    const [chosen, setChosen] = useState<MediaItem>();
    const [locked, onBusy] = useState(false);
    return createElement(ArsenalMedia, { query, invoke, chosen, setChosen, onSource: vi.fn(), libraryToken: 'token', locked, onBusy });
  }
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(row =>
    row.getAttribute('aria-label') === name || row.textContent?.trim() === name)!;
  try {
    await act(async () => root.render(createElement(Browser)));
    await act(async () => button('云端乙.wav').click());
    expect(invoke.mock.calls.map(([op]) => op.kind)).toEqual(['media']);
    await act(async () => button('已到.wav').click());
    expect(invoke).toHaveBeenLastCalledWith({ kind: 'media-preview', relativePath: local.relativePath, sourceVersion: local.sourceVersion, verifyAudio: true });
    await act(async () => button('云端甲.wav').click());
    expect(button('取回云端素材')).toBeTruthy();
    expect(invoke.mock.calls.filter(([op]) => op.kind === 'retrieve-source')).toHaveLength(0);
    await act(async () => button('取回云端素材').click());
    expect(invoke.mock.calls.filter(([op]) => op.kind === 'retrieve-source')).toEqual([[{
      kind: 'retrieve-source', relativePath: a.relativePath, sourceVersion: a.sourceVersion,
    }]]);
    expect(invoke).toHaveBeenLastCalledWith({ kind: 'media-preview', relativePath: a.relativePath, sourceVersion: 'v3', verifyAudio: true });
    await act(async () => button('云端乙.wav').click());
    expect(invoke.mock.calls.filter(([op]) => op.kind === 'retrieve-source')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it('opens a compared audio candidate with its exact pinned interval and distinguishes recorded usage from name clues', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const first = { kind: 'audio' as const, relativePath: '参考.wav', sourceVersion: 'v1' };
  const second = { kind: 'audio' as const, relativePath: '落脚.wav', sourceVersion: 'v2' };
  const cloud = { ...second, relativePath: '未到.wav', availability: 'cloud-only' as const };
  const pin = (version: string) => version + ':sha256:' + 'a'.repeat(64);
  const referenceRange = { startMs: 0, endMs: 250 };
  const selectedRange = { startMs: 0, endMs: 150 };
  const query = { search: '', filter: 'audio' as const };
  const invoke = vi.fn<Parameters<typeof ArsenalMedia>[0]['invoke']>(async op => {
    if (op.kind === 'media') return { kind: 'media', items: [first, second, cloud], skipped: 0, next: null };
    if (op.kind === 'media-preview') return { kind: 'media-preview', audioBase64: 'AAAA', mimeType: 'audio/wav',
      audioSourceVersion: op.relativePath === first.relativePath ? pin('v1') : pin('v2'),
      previewRange: op.relativePath === first.relativePath ? referenceRange : selectedRange };
    if (op.kind === 'audio-similar') return { kind: 'audio-similar', results: [{ item: second,
      audioSourceVersion: pin('v2'), range: selectedRange, distance: 0.1 }], requested: 1, skipped: 0 };
    if (op.kind === 'audio-purpose') return { kind: 'audio-purpose', results: [{ item: first, basis: 'recorded-usage',
      usage: '湿泥落脚' }], requested: 2, skipped: 0 };
    throw Error('Unexpected operation');
  });
  function Browser() {
    const [chosen, setChosen] = useState<MediaItem>();
    return createElement(ArsenalMedia, { query, invoke, chosen, setChosen, onSource: vi.fn(), libraryToken: 'token', locked: false, onBusy: vi.fn() });
  }
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(row => row.textContent?.trim() === name)!;
  try {
    await act(async () => root.render(createElement(Browser)));
    await act(async () => button('参考.wav').click());
    await act(async () => button('查本页相似声音').click());
    expect(invoke).toHaveBeenLastCalledWith({ kind: 'audio-similar', reference: { relativePath: first.relativePath,
      sourceVersion: pin('v1'), range: referenceRange }, candidates: [{ relativePath: second.relativePath, sourceVersion: 'v2' }] });
    await act(async () => button('落脚.wav · 0–0.15 秒 · 特征差值 0.10').click());
    expect(invoke).toHaveBeenLastCalledWith({ kind: 'media-preview', relativePath: second.relativePath, sourceVersion: pin('v2'),
      auditionRange: selectedRange, verifyAudio: true });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="声音用途"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '落脚');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('找声音用途').click());
    expect(invoke).toHaveBeenLastCalledWith({ kind: 'audio-purpose', purpose: '落脚', candidates: [
      { relativePath: first.relativePath, sourceVersion: 'v1' }, { relativePath: second.relativePath, sourceVersion: 'v2' },
    ] });
    expect(host.textContent).toContain('用途档案：湿泥落脚');
    expect(host.textContent).toContain('许可另核');
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
