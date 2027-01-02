// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalActorWork } from '../../src/renderer/features/assets/ArsenalActorWork';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../src/shared/fla-library-api';

it('binds only an explicit saved role in the active work and detaches that exact link', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const id = (num: number) => '00000000-0000-4000-8000-00000000000' + num;
  const candidate = { relativePath: 'actor.fla', sourceVersion: 'v1', libraryItemName: 'Actor/Back', code: 'ABCDE123' };
  const scope = { projectRoot: '/saved-work', projectId: id(1), openInstanceId: 2, revision: 3 };
  const preview = { kind: 'preview', code: candidate.code, jobId: id(2), previewId: id(3) } as Extract<FlaLibraryResult, { kind: 'preview' }>;
  const role = { id: id(4), name: '本作品角色', voiceCount: 1, voices: [{ id: id(5), name: '本作声线' }] };
  type Report = Extract<FlaLibraryResult, { kind: 'actor-work' }>;
  let mapping: Report['mapping'];
  let relocated = false;
  const invoke = vi.fn(async (operation: FlaLibraryOperation): Promise<FlaLibraryResult> => {
    if (operation.kind === 'shelf' && operation.action.type === 'actor-work-bind') mapping = {
      id: id(6), characterId: role.id, role, sourceVersion: candidate.sourceVersion, sourceDigest: 'a'.repeat(64), status: 'current',
    };
    if (operation.kind === 'shelf' && operation.action.type === 'actor-work-detach') mapping = undefined;
    return { kind: 'actor-work', selectedSourceDigest: 'c'.repeat(64), ...(relocated && { relocatedMapping: true as const }), projectId: scope.projectId, projectName: '当前作品', supportsBinding: true, roles: [role], next: null, mapping };
  });
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const examine = vi.fn();
  const props = { candidate, scope, preview, invoke, busy: false,
    approvedActorCheck: (actor: string, selected: { sha256: string; libraryItemName: string }) =>
      actor === id(8) && selected.sha256 === 'c'.repeat(64) && selected.libraryItemName === candidate.libraryItemName ? examine : undefined };
  try {
    await act(async () => root.render(createElement(ArsenalActorWork, props)));
    const button = (label: string) => Array.from(host.querySelectorAll('button')).find(row => row.textContent === label)!;
    expect(button('明确建立映射').disabled).toBe(true);
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('select')!;
      select.value = role.id; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => button('明确建立映射').click());
    const anchor = { relativePath: candidate.relativePath, sourceVersion: candidate.sourceVersion, libraryItemName: candidate.libraryItemName, archiveEntry: undefined };
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'actor-work-bind', anchor, scope, characterId: role.id,
      jobId: preview.jobId, previewId: preview.previewId } });
    expect(host.textContent).toContain('本作声线');
    const sourceDetails = host.querySelector('details');
    expect(sourceDetails?.open).toBe(false);
    expect(sourceDetails?.textContent).toContain('素材版本：v1');
    expect(sourceDetails?.querySelector('summary')?.textContent).toBe('映射详情');
    await act(async () => button('只撤掉本作品映射').click());
    expect(invoke).toHaveBeenCalledWith({ kind: 'shelf', action: { type: 'actor-work-detach', anchor, scope, id: id(6) } });
    expect(host.textContent).not.toContain('本作声线');
    relocated = true;
    mapping = { id: id(7), characterId: id(8), role: { ...role, id: id(8), name: '同名旧角色' },
      sourceVersion: 'old', sourceDigest: 'b'.repeat(64), status: 'needs-recheck' };
    await act(async () => button('刷新作品映射').click());
    invoke.mockClear();
    await act(async () => button('试换所选元件的认可版').click());
    expect(examine).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    expect(button('确认更新本作品映射').disabled).toBe(false);
    expect(button('单独建立映射').disabled).toBe(true);
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('select')!;
      select.value = role.id; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    invoke.mockClear();
    await act(async () => button('单独建立映射').click());
    expect(invoke.mock.calls[0]![0]).toEqual({ kind: 'shelf', action: { type: 'actor-work-bind', anchor, scope,
      characterId: role.id, jobId: preview.jobId, previewId: preview.previewId } });
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
