// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlaVideoReview } from '../../src/renderer/fla-import/FlaVideoReview';
import { importFlaEmbeddedVideoToEditor } from '../../src/renderer/features/fla-import/importFlaEmbeddedVideo';
import { FlaSoundReview } from '../../src/renderer/fla-import/FlaSoundReview';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

vi.mock('../../src/renderer/features/fla-import/importFlaEmbeddedVideo', () => ({
  importFlaEmbeddedVideoToEditor: vi.fn(),
}));

describe('FLA media workbench', () => {
  afterEach(() => {
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  });

  it('keeps browsing and selection separate across category changes and stops the checked series at a rollback failure', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = buildProject();
    const projectRoot = 'D:/target.pandastage';
    editorProjectStore.open(projectRoot, project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const sounds = ['Audition', 'Bell', 'Chime'].map(name => ({ id: name, href: name + '.wav', name }));
    const importSound = vi.fn(async ({ soundId }: { soundId: string }) => {
      if (soundId === 'Audition') return {
        ok: true, status: 'completed', project, baseRevision: 0, savedRevision: 0, projectChanged: false,
        results: [{ status: 'duplicate', message: 'Already imported' }],
      };
      return { ok: false, error: {
        code: 'ASSET_IMPORT_ROLLBACK_FAILED', message: 'Clean up first', residualPaths: ['assets/sound.wav'],
      } };
    });
    vi.stubGlobal('pandaStage', { fla: { importSound } });
    const onRecoveryRequired = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const render = (enabled: boolean) => act(async () => root.render(createElement(FlaSoundReview, {
      sessionId: 'fla-session', enabled, sounds, snapshot, importing: false, onRecoveryRequired,
      createPreviewUrl: () => 'blob:audio', onImporting: () => true, onImported: vi.fn(async () => undefined),
    })));
    const named = (name: string) => Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === name || button.getAttribute('aria-label') === name)!;
    try {
      await render(true);
      expect(host.querySelector('ul[data-layout="list"]')).not.toBeNull();
      await act(async () => named('切换为网格').click());
      const selection = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
      await act(async () => {
        selection[0]!.click();
        selection[1]!.click();
      });
      await act(async () => named('Chime').click());
      expect(named('导入声音')).toBeUndefined();
      expect(named('试听')).toBeDefined();
      expect(importSound).not.toHaveBeenCalled();
      await render(false);
      await render(true);
      expect(host.querySelector('ul[data-layout="grid"]')).not.toBeNull();
      expect(host.querySelectorAll('input[type=checkbox]:checked')).toHaveLength(2);
      await act(async () => named('清空').click());
      expect(named('导入声音')).toBeDefined();
      expect(named('导入所选声音（2）')).toBeUndefined();
      await act(async () => Array.from(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')).forEach(input => input.click()));
      await act(async () => named('导入所选声音（3）').click());
      expect(importSound.mock.calls.map(([request]) => request.soundId)).toEqual(['Audition', 'Bell']);
      expect(onRecoveryRequired).toHaveBeenCalledWith('Clean up first；assets/sound.wav');
      expect(host.querySelector('[aria-label="声音导入回执"]')?.textContent).toContain('Chime：未尝试');
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('imports only checked videos, and keeps intentional reinsertion distinct from batch retry', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = buildProject();
    editorProjectStore.open('D:/target.pandastage', project);
    const snapshot = editorProjectStore.getSnapshot()!;
    const videos = ['Rain', 'Snow', 'Hail'].map(name => ({ name, href: name + '.flv', width: 64, height: 48 }));
    const commit = vi.mocked(importFlaEmbeddedVideoToEditor);
    commit.mockReset();
    commit.mockResolvedValue({ ok: true } as Awaited<ReturnType<typeof importFlaEmbeddedVideoToEditor>>);
    const previewVideo = vi.fn(async () => ({ ok: false, message: '视频仅可读取首帧。' }));
    vi.stubGlobal('pandaStage', { fla: { previewVideo, cancelVideoPreview: vi.fn(async () => undefined) } });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const named = (name: string) => Array.from(host.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === name || button.querySelector('strong')?.title === name);
    try {
      await act(async () => root.render(createElement(FlaVideoReview, {
        sessionId: 'fla-session', videos, snapshot, importing: false, onImporting: () => true,
      })));
      const mode = host.querySelector('select')!;
      await act(async () => {
        mode.value = 'loop';
        mode.dispatchEvent(new Event('change', { bubbles: true }));
        host.querySelector<HTMLInputElement>('input[aria-label="选择 Rain"]')!.click();
        host.querySelector<HTMLInputElement>('input[aria-label="选择 Snow"]')!.click();
      });
      await act(async () => named('Hail')!.click());
      await act(async () => named('预览视频')!.click());
      expect(previewVideo).toHaveBeenCalledWith(expect.objectContaining({ videoName: 'Hail', mode: 'video' }));
      expect(commit).not.toHaveBeenCalled();
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
      expect(named('导入视频到当前镜头')).toBeUndefined();
      await act(async () => named('导入所选视频（2）')!.click());
      expect(commit.mock.calls.map(([request]) => [request.videoName, request.playbackMode]))
        .toEqual([['Rain', 'loop'], ['Snow', 'play-once']]);
      await act(async () => named('导入所选视频（2）')!.click());
      expect(commit).toHaveBeenCalledTimes(2);
      await act(async () => named('Rain')!.click());
      expect(named('再次导入到当前镜头')?.dataset.uiVariant).toBe('secondary');
      await act(async () => named('再次导入到当前镜头')!.click());
      expect(commit.mock.lastCall?.[0]).toMatchObject({ videoName: 'Rain', playbackMode: 'loop' });
      expect(commit).toHaveBeenCalledTimes(3);
      await act(async () => named('清空')!.click());
      await act(async () => named('Hail')!.click());
      expect(named('导入视频到当前镜头')).toBeDefined();
      expect(named('导入所选视频（2）')).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

});
