// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RehearsalWorkbench } from '../../src/renderer/shell/RehearsalWorkbench';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildFaceRepairFixture } from '../helpers/faceRepairFixture';

it.each(['preview', 'approved', 'closed'])('uses the local face comparison only while approved and open (%s)', async mode => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { project } = buildFaceRepairFixture();
  editor.open('workbench-face.pandastage', project);
  const shot = project.shots[0]!;
  const { revision } = editor.getSnapshot()!;
  timelineUiStore.seek(250, shot.durationMs);
  const instanceId = editor.getProjectInstanceId()!;
  const session = { projectId: project.id, instanceId, sessionId: randomUUID() };
  const setId = randomUUID(), jobId = randomUUID(), id = randomUUID();
  const actions: Record<string, unknown>[] = [];
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const ok = (data: object) => ({ ok: true, data });
  vi.stubGlobal('pandaStage', { desktopAutomation: {
    rehearsal: async ({ action }: { action?: Record<string, unknown> }) => {
      if (!action) return ok({ session });
      if (action.kind === 'list-drafts') return ok({ summaries: [], total: 0 });
      actions.push(action);
      if (action.kind === 'repair-start') return ok({ setId, candidates: [{ id: randomUUID(), version: 1, label: '原版', changed: 0 }] });
      if (action.kind === 'repair-derive') return ok({ status: 'repair-candidate', candidate: { id, version: 1, label: '试修', changed: 1 },
        faceComparison: { kind: 'observe', setId, jobId } });
      if (action.kind === 'observe') return ok({ status: 'running', jobId });
      return ok({ status: 'confirmed', changed: true });
    },
    rehearsalObservationControl: async () => {
      if (mode === 'closed') await wait;
      return ok({ status: 'completed', revision, jobId });
    },
  } });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const props = { projectId: project.id, characters: project.characters, shots: project.shots, assets: project.assets,
    shot, revision, visible: true, onClose: () => {}, receiptChecks: createDirectorReceiptChecks(instanceId) };
  try {
    await act(async () => root.render(createElement(RehearsalWorkbench, props)));
    const option = node.querySelector<HTMLInputElement>('input[name=approve]')!;
    expect(option.checked).toBe(false);
    if (mode !== 'preview') await act(async () => option.click());
    await act(async () => option.form!.querySelector('button')!.click());
    expect(node.querySelector<HTMLInputElement>('input[name=approve]')?.checked).toBe(false);
    expect(actions[0]?.kind).toBe('repair-start');
    expect((actions[0]?.scope as { allowVerifiedRestore?: true }).allowVerifiedRestore).toBe(mode === 'preview' ? undefined : true);
    if (mode === 'closed') await act(async () => root.render(createElement(RehearsalWorkbench, { ...props, visible: false })));
    await act(async () => finish());
    expect(actions.some(row => row.kind === 'observe')).toBe(mode !== 'preview');
    expect(actions.filter(row => row.kind === 'confirm')).toEqual(mode === 'approved' ? [
      { kind: 'confirm', setId, candidateId: id, expectedRevision: revision, repairApproval: true, faceComparisonJobId: jobId }] : []);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    node.remove();
    vi.unstubAllGlobals();
  }
});
