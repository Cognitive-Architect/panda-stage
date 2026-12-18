// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RehearsalWorkbench } from '../../src/renderer/shell/RehearsalWorkbench';
import { buildProject } from './domain/testProject';

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
});

it('uses shared confirmation and removes only the originally reviewed retention and revision', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  const draft = { id: crypto.randomUUID(), label: '原始步态', shotIds: [project.shots[0]!.id],
    source: { candidateId: crypto.randomUUID(), candidateVersion: 2 },
    retainedForConfirmation: false, pinnedImageCount: 1, pinnedAudioCount: 1 };
  const discard = vi.fn();
  vi.stubGlobal('pandaStage', { desktopAutomation: {
    rehearsal: async (command: { name: string; action?: Record<string, unknown> }) => {
      if (command.name === 'query') return { ok: true, data: { session } };
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [draft], total: 1 } };
      if (command.action?.kind === 'discard-draft') discard(command);
      return { ok: true, data: { status: 'discarded' } };
    },
  } });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  const render = (revision: number) => act(async () => root!.render(createElement(RehearsalWorkbench, {
    projectId: project.id, characters: project.characters, shots: project.shots, shot: project.shots[0]!,
    revision, visible: true, onClose: vi.fn(),
  })));
  const opener = () => [...container!.querySelectorAll('button')].find(button => button.textContent === '移除')!;
  const open = () => act(async () => { opener().focus(); opener().click(); });
  const clickConfirm = (action: 'confirm' | 'cancel') => act(async () =>
    document.querySelector<HTMLButtonElement>(`[data-testid="confirm-dialog-${action}"]`)!.click());

  await render(5);
  await open();
  expect(container.querySelector('dialog')?.open).toBe(false);
  expect(document.querySelector('[data-testid="confirm-dialog"]')?.textContent).toContain(draft.label);
  await clickConfirm('cancel');
  expect(container.querySelector('dialog')?.open).toBe(true);
  expect(document.activeElement).toBe(opener());
  expect(discard).not.toHaveBeenCalled();

  await open();
  await render(6);
  await clickConfirm('confirm');
  expect(discard).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('版本已变更');

  await open();
  await clickConfirm('confirm');
  expect(discard).toHaveBeenCalledExactlyOnceWith({ name: 'rehearsal', session,
    action: { kind: 'discard-draft', draftId: draft.id, expectedRevision: 6, expectedSource: draft.source },
  });
});
