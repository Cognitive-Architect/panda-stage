// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ActionWorkbenchContext, type CharacterAppearanceLaunch } from '../../src/renderer/features/actions/actionWorkbench';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { frameIndexForTimeMs } from '../../src/domain/timeline/frame-grid';
import { KneeAuditionControl } from '../../src/renderer/features/properties/KneeAuditionControl';
import { DialogueVoiceSpliceControls } from '../../src/renderer/features/dialogue/DialogueVoiceSpliceControls';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import type { Dialogue } from '../../src/domain/models';

const callbacks = vi.hoisted(() => ({ knee: vi.fn(), voice: vi.fn(), plan: vi.fn(() => ({
  status: 'compatible', actualBendDeg: 32, drawOrder: 2, skinned: false,
} as Record<string, unknown>)) }));
vi.mock('../../src/renderer/features/characters/applyVerifiedKneePatch', () => ({ applyVerifiedKneePatch: callbacks.knee }));
vi.mock('../../src/domain/services/KneeAuditionService', () => ({ planKneeAudition: callbacks.plan }));
vi.mock('../../src/renderer/shell/desktopAutomationDialogueSplice', () => ({ prepareVerifiedDialogueSplice: callbacks.voice }));
vi.mock('../../src/renderer/shell/ProductPreviewOverlay', () => ({ ProductPreviewOverlay: () => null }));

async function editorHarness(run: (input: ReturnType<typeof buildBoneFixture>, paint: (node: ReactNode) => Promise<void>,
  click: (text: string) => Promise<void>, host: HTMLDivElement) => Promise<void>) {
  const fixture = buildBoneFixture();
  store.open('stale-target.pandastage', fixture.project);
  shotStore.select(fixture.shotId);
  selectionStore.setSelectedLayerIds([fixture.layerId], fixture.layerId);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: {} });
  try {
    await run(fixture, async node => { await act(() => root.render(node)); }, async label => {
      await act(() => {
        const button = [...host.querySelectorAll('button')].find(node => node.textContent === label);
        expect(button, label).toBeDefined();
        button!.click();
      });
    }, host);
  } finally {
    await act(() => root.unmount());
    host.remove();
    store.clear();
    vi.unstubAllGlobals();
  }
}

it('refuses pending knee art when the selection changes to a different character in the same shot', async () => {
  await editorHarness(async (fixture, paint, click, host) => {
    const snapshot = store.getEditingSnapshot()!, shot = snapshot.project.shots.find(row => row.id === fixture.shotId)!;
    const layer = shot.layers.find(row => row.id === fixture.layerId)!;
    let unblock!: () => void;
    const deferred = new Promise<void>(resolve => { unblock = resolve; });
    callbacks.knee.mockImplementation(async (_snapshot, _instance, _shot, _layer, _result, isCurrent: () => void) => {
      await deferred;
      isCurrent();
      store.editProject(project => ({ ...project, name: 'unwanted stale edit' }));
    });
    await paint(createElement(KneeAuditionControl, { snapshot, shot, layer, suspended: false }));
    await act(() => { host.querySelector('details')!.open = true; });
    await click('在播放头核对动作与补图');
    await click('只采用这处补图');
    expect(callbacks.knee).toHaveBeenCalledOnce();
    const other = shot.layers.find(row => row.id !== layer.id)!;
    await act(() => {
      selectionStore.setSelectedLayerIds([other.id], other.id);
      unblock();
    });
    expect(store.getEditingSnapshot()).toBe(snapshot);
    expect(store.history.getSnapshot().undoCount).toBe(0);
  });
});

it('does not restore a detached or no-longer-editable dialogue after its media read', async () => {
  await editorHarness(async (fixture, paint, click, host) => {
    const snapshot = store.getEditingSnapshot()!, shot = snapshot.project.shots.find(row => row.id === fixture.shotId)!;
    const dialogue = { id: fixture.layerId, voiceSplice: { mode: 'fixed', label: '补录' } } as Dialogue;
    let resolve!: (project: typeof snapshot.project) => void;
    callbacks.voice.mockImplementation(() => new Promise(done => { resolve = done; }));
    let allowed = true;
    await paint(createElement(DialogueVoiceSpliceControls, { snapshot, shot, dialogue, canEdit: () => allowed }));
    await act(() => {
      const details = host.querySelector('details')!;
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    await click('恢复原录音');
    expect(callbacks.voice).toHaveBeenCalledOnce();
    allowed = false;
    await act(() => resolve({ ...snapshot.project, name: 'unwanted stale dialogue' }));
    expect(store.getEditingSnapshot()).toBe(snapshot);
    expect(store.history.getSnapshot().undoCount).toBe(0);
  });
});

it('opens the formal whole-image option only for the exact unresolved knee target', async () => {
  await editorHarness(async (fixture, paint, click, host) => {
    const snapshot = store.getSnapshot()!, shot = snapshot.project.shots.find(row => row.id === fixture.shotId)!;
    const layer = shot.layers.find(row => row.id === fixture.layerId)!;
    callbacks.plan.mockReturnValueOnce({ status: 'approximate', reason: '缺小腿', fallback: [],
      frame: frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs) });
    const open = vi.fn<(target: CharacterAppearanceLaunch) => void>();
    await paint(createElement(ActionWorkbenchContext.Provider, { value: { openLibrary: vi.fn(),
      openCharacterAppearance: open, openPreset: vi.fn(), previewPreset: vi.fn(), quickApply: vi.fn(), stagePick: null } },
    createElement(KneeAuditionControl, { snapshot, shot, layer, suspended: false })));
    await act(() => { host.querySelector('details')!.open = true; });
    await click('在播放头核对动作与补图');
    await click('用整图替代这次出场（非单帧）');
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shotId: shot.id, layerId: layer.id }));
    const target = open.mock.calls[0]![0];
    expect(target.wholeFallback?.isCurrent()).toBe(true);
    await act(() => selectionStore.setSelectedLayerIds([], null));
    expect(target.wholeFallback?.isCurrent()).toBe(false);
    expect(store.getSnapshot()).toBe(snapshot);
    expect(store.history.getSnapshot().undoCount).toBe(0);
  });
});
