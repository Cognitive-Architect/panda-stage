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
