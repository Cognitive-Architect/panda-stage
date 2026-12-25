// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { AssetReplacementRehearsalControls } from '../../src/renderer/shell/AssetReplacementRehearsalControls';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

vi.mock('../../src/renderer/shell/RehearsalObservationControls', () => ({ RehearsalObservationControls: ({ candidates, shotId }: { candidates: { id: string }[]; shotId: string }) =>
  createElement('div', { 'data-testid': 'native-observer', 'data-candidates': candidates.map(row => row.id).join(','), 'data-shot': shotId }) }));

it('selects exact reference rows before creating a native group, and discards the group without a write', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, assets: base.assets.map(row => ({ ...row, sha256: 'a'.repeat(64) })) });
  editor.open('asset-replacement.pandastage', project);
  const snapshot = editor.getSnapshot()!;
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editor.getProjectInstanceId()! };
  const rows = [IDS.layerBg, IDS.layerAsset].map(layerId => ({ state: 'ready', sharedDefinition: false,
    target: { kind: 'layer', shotId: IDS.shot, layerId } }));
  const plan = { canApply: true, originalReferenceCount: 2, remainingReferenceCount: 1, affectedShotIds: [IDS.shot],
    sharedDefinitionImpacts: [], targets: rows };
  const group = { ...plan, revision: snapshot.revision, setId: crypto.randomUUID(), shotIds: [IDS.shot],
    candidates: [{ id: crypto.randomUUID(), label: '原版', version: 1, changed: 0 }, { id: crypto.randomUUID(), label: '换源', version: 1, changed: 1 }] };
  const run = vi.fn(async ({ action }: { action: { kind: string } }) => ({ ok: true, data: action.kind === 'asset-replacement-plan' ? plan :
    action.kind === 'asset-replacement-start' ? group : { status: 'released' } }));
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: run } });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const select = async (index: number, value: string) => act(async () => {
    const input = host.querySelectorAll('select')[index]!; input.value = value; input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const click = (name: string) => act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === name)!.click());
  try {
    await act(async () => root.render(createElement(AssetReplacementRehearsalControls, { project: snapshot.project, revision: snapshot.revision, session, disabled: false })));
    await select(0, IDS.assetBg); await select(1, IDS.assetChar);
    await click('核对实际引用');
    expect(run).toHaveBeenLastCalledWith({ name: 'rehearsal', session, action: { kind: 'asset-replacement-plan', expectedRevision: snapshot.revision,
      sourceAssetId: IDS.assetBg, replacementAssetId: IDS.assetChar, scope: { kind: 'project' } } });
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[1]!.click());
    await click('生成同版原图／新图对照');
    expect(run).toHaveBeenLastCalledWith({ name: 'rehearsal', session, action: { kind: 'asset-replacement-start', expectedRevision: snapshot.revision,
      sourceAssetId: IDS.assetBg, replacementAssetId: IDS.assetChar, scope: { kind: 'selected', targets: [rows[1]!.target] } } });
    expect(host.querySelector('[data-testid="native-observer"]')?.getAttribute('data-candidates')).toBe(group.candidates.map(row => row.id).join(','));
    await click('放弃候选');
    expect(run).toHaveBeenLastCalledWith({ name: 'rehearsal', session, action: { kind: 'release', setId: group.setId } });
    expect(host.querySelector('[data-testid="native-observer"]')).toBeNull();
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await click('生成同版原图／新图对照');
    run.mockImplementationOnce(async () => { throw Error('连接结果未知'); });
    await click('确认采纳选定引用');
    expect(host.querySelector('[role=alert]')?.textContent).toContain('不重复提交');
    expect([...host.querySelectorAll('button')].find(row => row.textContent === '确认采纳选定引用')?.disabled).toBe(true);
    const calls = run.mock.calls.length;
    await act(async () => root.unmount());
    expect(run.mock.calls).toHaveLength(calls);
  } finally { if (host.firstChild) await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
