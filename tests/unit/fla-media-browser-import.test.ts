// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlaSoundReview } from '../../src/renderer/fla-import/FlaSoundReview';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

describe('FLA sound workbench', () => {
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
        selection[2]!.click();
      });
      expect(importSound).not.toHaveBeenCalled();
      await render(false);
      await render(true);
      expect(host.querySelector('ul[data-layout="grid"]')).not.toBeNull();
      expect(host.querySelectorAll('input[type=checkbox]:checked')).toHaveLength(3);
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
});
