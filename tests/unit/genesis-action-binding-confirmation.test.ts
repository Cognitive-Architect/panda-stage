// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectSchema, editCreativeIntent, type Project } from '../../src/domain';
import { GenesisCompletionPanel } from '../../src/renderer/features/assets/GenesisCompletionPanel';
import { GenesisScriptContext } from '../../src/renderer/features/shots/GenesisScriptContext';
import { CreativeIntentEditor } from '../../src/renderer/features/timeline/CreativeIntentEditor';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { executeGenesisCompletionCommand } from '../../src/renderer/shell/desktopAutomationCompletion';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IDS, buildProject } from './domain/testProject';

const presetId = '12900000-0000-4000-8000-000000000071';
const sessionId = '12900000-0000-4000-8000-000000000072';
const requestId = '12900000-0000-4000-8000-000000000073';
const source = { kind: 'motion', presetId } as const;

let detach: (() => void) | undefined;
afterEach(() => {
  detach?.();
  editorProjectStore.clear();
  vi.unstubAllGlobals();
});

function fixture() {
  const withMotion = ProjectSchema.parse({ ...buildProject(), userMotionPresets: [{
    id: presetId, name: '回旋', durationFrames: 6, tracks: [{ property: 'transform.rotationDeg', keys: [
      { frameOffset: 0, value: 0, interpolationToNext: 'linear' }, { frameOffset: 6, value: 20, interpolationToNext: 'step' },
    ] }],
  }] });
  const { project, intentId } = editCreativeIntent(withMotion, IDS.shot, { kind: 'create', intent: {
    kind: 'action', layerId: IDS.layerChar, name: '回旋安排', startMs: 500, endMs: 1500,
  } });
  editorProjectStore.open('/test/genesis-arrangement-receipt', project);
  shotStore.select(IDS.shot);
  return { intentId, snapshot: editorProjectStore.getSnapshot()! };
}

function mount(view: React.ReactNode) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  detach = () => { act(() => root.unmount()); host.remove(); detach = undefined; };
  act(() => root.render(view));
  return host;
}

const setSelect = (select: HTMLSelectElement, value: string) => act(() => {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
const button = (host: HTMLElement, label: string) => Array.from(host.querySelectorAll('button')).find(element => element.textContent === label)!;
const click = (element: HTMLElement) => act(async () => { element.click(); });
const receipt = () => editorProjectStore.getSnapshot()?.project.shots[0]?.layers.find(layer => layer.id === IDS.layerChar)?.creativeActionBindings?.[0];

it('previews the true motion and restoration before accepting the timeline conversion', async () => {
  const { intentId, snapshot } = fixture();
  const preview = vi.fn<(project: Project, at: number) => void>();
  const close = vi.fn();
  const host = mount(createElement(CreativeIntentEditor, { snapshot, shot: snapshot.project.shots[0]!,
    target: { id: intentId }, initialStartMs: 500, onClose: close, onPreview: preview }));
  setSelect(host.querySelector('select')!, 'motion:' + presetId);
  const commit = button(host, '确认转换');
  expect(commit.disabled).toBe(true);
  expect(host.textContent).toContain('500–750 ms');
  expect(host.textContent).toContain('792 ms 还原');
  expect(host.textContent).toContain('750–1500 ms');
  await click(button(host, '预演'));
  expect(preview).toHaveBeenCalledWith(expect.anything(), 500);
  await click(commit);
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  await click(host.querySelector('input[type=checkbox]')!);
  await click(commit);
  expect(close).toHaveBeenCalledOnce();
  expect(receipt()).toMatchObject({ id: intentId, steps: [{ kind: 'keyframes', endMs: 750, restoreAtMs: 792 }] });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});

it('does not consume a batch arrangement on preview or cancel, and exposes the accepted history without a fake clip', async () => {
  const { intentId, snapshot } = fixture();
  const preview = vi.fn(() => true);
  const host = mount(createElement(GenesisScriptContext.Provider, {
    value: { plan: vi.fn(), commit: vi.fn(), preview },
  }, createElement(GenesisCompletionPanel)));
  await click(button(host, '完善素材'));
  const picker = host.querySelector<HTMLSelectElement>('select[aria-label="回旋安排的来源"]')!;
  setSelect(picker, Array.from(picker.options).find(option => option.textContent?.includes('运动 · 回旋'))!.value);
  await click(button(host, '检查并预演所选'));
  await click(button(host, '播放候选'));
  expect(preview).toHaveBeenCalledOnce();
  expect(button(host, '确认合法项').disabled).toBe(true);
  await click(button(host, '取消'));
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  await click(button(host, '检查并预演所选'));
  await click(host.querySelector('input[type=checkbox]')!);
  await click(button(host, '确认合法项'));
  expect(receipt()?.id).toBe(intentId);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  setSelect(host.querySelector('select')!, 'completed');
  expect(host.textContent).toContain('动作完成记录');
  expect(host.textContent).toContain('确认时：含关键帧转换');
});

it('requires explicit action changes in both automation apply commands while plans are read-only', async () => {
  const { intentId, snapshot } = fixture();
  const session = { sessionId, projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const request = (command: unknown) => DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  });
  const run = (command: unknown) => executeDesktopAutomation(request(command), () => true);
  const base = { session, shotId: IDS.shot, intentId, source };
  const expectedRevision = snapshot.revision;
  expect(run({ name: 'arrangement.plan', ...base })).toMatchObject({ ok: true, data: {
    startMs: 500, endMs: 750, shortened: true, actionOutcome: { converted: true, requiresAcceptance: true } } });
  expect(run({ name: 'arrangement.apply', ...base, expectedRevision })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  const batch = { session, choices: [{ kind: 'arrangement', shotId: IDS.shot, intentId, source }] };
  const complete = (command: unknown) => executeGenesisCompletionCommand(request(command), () => true);
  expect(await complete({ name: 'completion.plan', ...batch })).toMatchObject({ ok: true, data: {
    changed: false, actionBindings: [{ index: 0, outcome: { endMs: 750, converted: true } }] } });
  expect(await complete({ name: 'completion.apply', ...batch, expectedRevision, allowPartial: true })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(await complete({ name: 'completion.apply', ...batch, expectedRevision, acceptActionChanges: true })).toMatchObject({
    ok: true, data: { changed: true },
  });
  expect(run({ name: 'state' })).toMatchObject({ ok: true, data: { shot: { layers: expect.arrayContaining([
    expect.objectContaining({ id: IDS.layerChar, creativeActionBindings: [expect.objectContaining({ id: intentId })] }),
  ]) } } });
});

it('preserves original choice indices when a missing file precedes a legal item', async () => {
  const { intentId, snapshot } = fixture();
  const session = { sessionId, projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const genesisHealth = vi.fn(async () => ({ ok: true, health: { [IDS.assetChar2]: 'missing' } }));
  vi.stubGlobal('pandaStage', { assets: { genesisHealth } });
  const motion = { kind: 'arrangement', shotId: IDS.shot, intentId, source };
  const choices = [
    { kind: 'visual', shotId: IDS.shot, layerId: IDS.layerAsset, assetId: IDS.assetChar2 },
    motion,
    motion, // The planner, not the file check, rejects this second request for the already-qualified intent.
  ];
  const complete = (command: unknown) => executeGenesisCompletionCommand(DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => true);
  const base = { session, choices };
  expect(await complete({ name: 'completion.plan', ...base })).toMatchObject({
    ok: true,
    data: { included: [1], skipped: [{ index: 0, message: '来源文件不可用。' }, { index: 2 }],
      actionBindings: [{ index: 1 }], changed: false },
  });
  expect(genesisHealth).toHaveBeenCalledWith(expect.objectContaining({ assetIds: [IDS.assetChar2] }));
  const apply = { name: 'completion.apply', ...base, expectedRevision: snapshot.revision, acceptActionChanges: true };
  expect(await complete(apply)).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  expect(await complete({ ...apply, allowPartial: true })).toMatchObject({ ok: true, data: { included: [1], changed: true } });
  expect(receipt()?.id).toBe(intentId);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});
