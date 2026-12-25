// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialSequencePanel } from '../../src/renderer/features/shots/EditorialSequencePanel';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { saveEditorialSequence, switchEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { buildProject, IDS } from './domain/testProject';

vi.mock('../../src/domain/services/EditorialVoiceGuard', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/domain/services/EditorialVoiceGuard')>(),
  crosscutVoiceTrimImpact: () => ({ canAccept: true, message: '此剪法会裁切原声。' }),
}));

it('restores the saved transition duration after keeping the original cut, with no second prompt on unchanged blur', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const seq = crypto.randomUUID();
  const span = () => ({ id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 700 });
  const project = switchEditorialSequence(saveEditorialSequence(buildProject(), { id: seq, name: '叠化复位',
    occurrences: [span(), { ...span(), transitionIn: { kind: 'dissolve', durationMs: 20 } }] }), seq);
  const Harness = () => createElement(EditorialSequencePanel, {
    snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, disabled: false,
  });
  const button = () => [...document.querySelectorAll('button')].find(item => item.textContent === '保留原剪法');
  try {
    editor.open('transition-cancel.pandastage', project);
    const before = editor.getSnapshot();
    await act(async () => root.render(createElement(Harness)));
    const input = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('过渡时长'))!.querySelector('input')!;
    await act(async () => { input.value = '100'; input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(document.querySelector('[data-testid="confirm-dialog-confirm"]')?.getAttribute('data-ui-variant')).toBe('danger');
    expect(button()).toBeDefined();
    await act(async () => button()!.click());
    expect(input.value).toBe('20');
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(button()).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    editor.clear(); host.remove(); vi.unstubAllGlobals();
  }
});

it('opens exactly the marked repeated occurrence, selects its native key without editing the source, and withdraws stale locations', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const base = buildProject(), sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const project = switchEditorialSequence(saveEditorialSequence({ ...base, shots: base.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, shotMotion: { tracks: [{
      target: { kind: 'layer' as const, layerId: layer.id }, property: 'transform.offsetX' as const,
      keys: [0, 83, 125, 167].map((timeMs, index) => ({ timeMs, value: index * 2, interpolationToNext: 'linear' as const })),
    }] } } : layer) })) }, { id: sequenceId, name: '两次出场', occurrences: [first, second].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 })) }), sequenceId);
  try {
    editor.open('review-jump.pandastage', project);
    const before = editor.getSnapshot()!;
    const picture = { jobId: crypto.randomUUID(), projectId: project.id, shotId: IDS.shot, sequenceId, occurrenceId: second,
      candidateId: crypto.randomUUID(), candidateVersion: 1, revision: before.revision, frame: 27, timeMs: 1125, sourceTimeMs: 125,
      subjectLayerId: IDS.layerBg, occluderLayerId: IDS.layerAsset, region: { x: 100, y: 100, width: 4, height: 4 },
      pngSha256: 'a'.repeat(64), coveredPixels: 16, exposedPixels: 0, unknownPixels: 0 };
    const reviewRequest = { picture, instanceId: editor.getProjectInstanceId()! };
    const Harness = () => createElement(EditorialSequencePanel, {
      snapshot: useSyncExternalStore(editor.subscribe, editor.getSnapshot)!, disabled: false, reviewRequest,
    });
    await act(async () => root.render(createElement(Harness)));
    const buttons = () => [...host.querySelectorAll('button')].filter(button => button.textContent === '选中此出场横移键');
    expect(buttons()).toHaveLength(1);
    expect(buttons()[0]!.closest('li')?.querySelector('label')?.textContent).toContain('第 2 次引用');
    expect(host.textContent).not.toContain('定位源镜对象及时间');
    await act(async () => buttons()[0]!.click());
    expect(buttons()[0]!.closest('details')?.textContent).toContain('仅授权此出场 · 83–167ms');
    expect(editor.getSnapshot()).toBe(before);
    await act(async () => { editor.editProject(p => ({ ...p, name: '新版本' }), '改名'); });
    expect(buttons()).toHaveLength(0);
    expect(host.textContent).not.toContain('仅授权此出场 · 83–167ms');
  } finally { await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});
