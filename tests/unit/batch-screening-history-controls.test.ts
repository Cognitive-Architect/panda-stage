// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BatchGridControls } from '../../src/renderer/shell/BatchGridControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

it('offers explicit compaction of listed superseded settled receipts without deleting the current cursor', async () => {
  const project = buildProject();
  editorProjectStore.open('screening-history-controls.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!, setId = crypto.randomUUID(), currentId = crypto.randomUUID();
  const old = [{ receiptId: crypto.randomUUID(), requestDigest: 'a'.repeat(64) },
    { receiptId: crypto.randomUUID(), requestDigest: 'b'.repeat(64) }];
  const remaining = [...old], historical = [...old];
  const currentDigest = 'c'.repeat(64);
  let currentArchived = false;
  const actions: unknown[] = [];
  let pending: Promise<void> | undefined;
  const dispatch: ComponentProps<typeof BatchGridControls>['dispatch'] = task => {
    pending = task(async action => {
      actions.push(action);
      if (action.kind === 'batch-screening-list') return { status: 'screening-list', rows: [{
        receiptId: currentId, setId, goal: '同一计划', generation: 3, ready: 4, pending: 0,
        status: 'checkpoint', compactable: [...remaining], discardable: [...historical],
        ...(!currentArchived && { archiveRequestDigest: currentDigest }),
      }] };
      if (action.kind === 'batch-screening-discard') {
        if (action.receiptId === currentId) {
          expect(action.requestDigest).toBe(currentDigest);
          expect(action.archiveOnly).toBe(true);
          currentArchived = true;
        } else {
          const rows = action.archiveOnly ? remaining : historical;
          const index = rows.findIndex(row => row.receiptId === action.receiptId && row.requestDigest === action.requestDigest);
          expect(index).toBeGreaterThanOrEqual(0);
          rows.splice(index, 1);
        }
        return { status: action.archiveOnly ? 'screening-archived' : 'screening-discarded', receiptId: action.receiptId };
      }
      throw Error('Unexpected command');
    });
  };
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  try {
    await act(async () => root.render(createElement(BatchGridControls, {
      shot: project.shots[0]!, fps: project.fps, revision: snapshot.revision, disabled: false,
      dispatch, release: async () => {},
    })));
    await act(async () => { button('查看留存初选')!.click(); await pending; });
    expect(button('收纳 2 条旧回执')?.disabled).toBe(false);
    expect(actions).toHaveLength(1);
    await act(async () => { button('收纳 2 条旧回执')!.click(); await pending; });
    expect(actions).toEqual([
      { kind: 'batch-screening-list', shotId: project.shots[0]!.id, expectedRevision: snapshot.revision },
      ...old.map(row => ({ kind: 'batch-screening-discard', ...row, expectedRevision: snapshot.revision, archiveOnly: true })),
      { kind: 'batch-screening-list', shotId: project.shots[0]!.id, expectedRevision: snapshot.revision },
    ]);
    expect(button('收纳 2 条旧回执')).toBeUndefined();
    expect(button('核对并恢复')?.disabled).toBe(false);
    await act(async () => { button('收纳此计划回执')!.click(); await pending; });
    expect(actions.at(-2)).toEqual({ kind: 'batch-screening-discard', receiptId: currentId,
      requestDigest: currentDigest, expectedRevision: snapshot.revision, archiveOnly: true });
    expect(button('收纳此计划回执')).toBeUndefined();
    expect(button('核对并恢复')?.disabled).toBe(false);
    const beforeDiscard = actions.length;
    await act(async () => button('清理 2 条旧历史')!.click());
    expect(actions).toHaveLength(beforeDiscard);
    const confirmation = [...document.body.querySelectorAll('button')].find(item => item.textContent === '清理旧历史');
    expect(confirmation).toBeDefined();
    await act(async () => { confirmation!.click(); await Promise.resolve(); await pending; });
    expect(actions.slice(beforeDiscard, -1)).toEqual(old.map(row => ({
      kind: 'batch-screening-discard', ...row, expectedRevision: snapshot.revision,
    })));
    expect(button('清理 2 条旧历史')).toBeUndefined();
    expect(button('核对并恢复')?.disabled).toBe(false);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); editorProjectStore.clear();
  }
});
