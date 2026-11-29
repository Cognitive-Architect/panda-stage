// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { timelineUiStore } from '../../../../src/renderer/features/timeline/timelineUiStore';
import { useEditorPlayback } from '../../../../src/renderer/shell/useEditorPlayback';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../../../src/renderer/stores/shotStore';
import { buildProject, IDS } from '../../domain/testProject';

vi.mock('../../../../src/renderer/shell/productPreviewAudio', () => ({
  PRODUCT_PREVIEW_AUDIO_SYNC_INTERVAL_MS: 100,
  useProductPreviewAudio: () => ({
    warning: null,
    prepareForPlayback: async () => ({ ready: true, reason: 'ready', waitedMs: 0 }),
    cancelPlaybackImmediately: vi.fn(),
    syncImmediately: vi.fn(),
  }),
}));

it('starts in-place playback at a persisted frame rounded down to a millisecond', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  editorProjectStore.open('D:/timeline-playback-test.pandastage', buildProject());
  shotStore.select(IDS.shot);
  const snapshot = editorProjectStore.getSnapshot()!;
  const shot = snapshot.project.shots.find(shot => shot.id === IDS.shot)!;
  timelineUiStore.seek(83, shot.durationMs);
  const root = createRoot(document.createElement('div'));
  let playback: ReturnType<typeof useEditorPlayback> | undefined;
  function Harness() {
    playback = useEditorPlayback(snapshot, shot, editorProjectStore.getProjectInstanceId(), true, useRef(null));
    return null;
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => playback?.toggle());
    expect(playback?.status).toBe('playing');
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(83);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
