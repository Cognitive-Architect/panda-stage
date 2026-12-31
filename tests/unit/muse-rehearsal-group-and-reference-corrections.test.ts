// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MAX_REFERENCE_FOOT_ANCHORS } from '../../src/domain/models/footContactObservation';
import { FootContactReference } from '../../src/renderer/features/timeline/FootContactReference';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { RehearsalWorkbench } from '../../src/renderer/shell/RehearsalWorkbench';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

let root: Root;
let container: HTMLElement;
const pick = vi.hoisted(() => ({ point: undefined as ((frame: number, position: { x: number; y: number }) => void) | undefined }));
vi.mock('../../src/renderer/features/assets/AssetVideoReference', () => ({
  AssetVideoReference: ({ onPickPoint }: { onPickPoint: typeof pick.point }) => { pick.point = onPickPoint; return null; },
}));
vi.mock('../../src/renderer/shell/FootContactRehearsalControls', () => ({
  FootContactRehearsalControls: ({ disabled, start }: { disabled: boolean; start(operation: { delayFrames: number }): void }) =>
    createElement('button', { disabled, onClick: () => start({ delayFrames: 2 }) }, '试演原速和延迟'),
}));

function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
}

function button(label: string) {
  return [...container.querySelectorAll('button')].find(item => item.textContent === label)!;
}

const click = (label: string) => act(async () => { button(label).click(); });

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('drops old merge picks when a new heel-rehearsal group replaces their candidates', async () => {
  mount();
  const project = buildProject();
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  const firstPath = [{ field: 'name' }];
  let group = 0;
  let holdCompare = false;
  let finishCompare!: () => void;
  const compareGate = new Promise<void>(resolve => { finishCompare = resolve; });
  const rehearsal = vi.fn(async ({ name, action }: { name: string; action?: { kind: string; setId?: string } }) => {
    if (name === 'query') return { ok: true, data: { session } };
    if (action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
    if (action?.kind === 'start') group += 1;
    if (action?.kind === 'compare' && holdCompare) await compareGate;
    const setId = `group-${group}`;
    const candidates = ['B', 'C'].map(id => ({ id: setId + id, label: setId + id, version: 1, changed: 1,
      details: [{ path: firstPath, beforePresent: true, currentPresent: true, afterPresent: true, targetPresent: true }] }));
    return { ok: true, data: { setId, candidates, currentRevision: 7 } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
  const receiptChecks = createDirectorReceiptChecks(session.instanceId);
  const render = (visible: boolean) => act(async () => root.render(createElement(RehearsalWorkbench, {
    receiptChecks, projectId: project.id, characters: project.characters, assets: project.assets, shots: project.shots, shot: project.shots[0]!,
    revision: 7, visible, onClose: vi.fn(),
  })));
  await render(true);
  await click('试演原速和延迟');
  await click('比较并合版');
  const picks = () => container.querySelector('[aria-label="合版选择"]');
  await act(async () => { picks()!.querySelector<HTMLInputElement>('input')!.click(); });
  expect(button('合成候选').disabled).toBe(false);
  await click('试演原速和延迟');
  expect(picks()).toBeNull();
  expect(button('合成候选')).toBeUndefined();

  holdCompare = true;
  await click('比较并合版');
  await render(false);
  await render(true);
  await act(async () => { finishCompare(); });
  expect(picks()).toBeNull();

  await click('比较并合版');
  expect(button('合成候选').disabled).toBe(true);
  expect(picks()?.textContent).toContain('group-2B');
  expect(picks()?.textContent).not.toContain('group-1B');
  await act(async () => { picks()!.querySelector<HTMLInputElement>('input')!.click(); });
  await click('合成候选');
  expect(rehearsal.mock.calls.filter(([command]) => command.action?.kind === 'combine')).toEqual([[
    expect.objectContaining({ action: expect.objectContaining({ setId: 'group-2',
      expectedRevision: 7, picks: [{ candidateId: 'group-2B', paths: [firstPath] }] }) }),
  ]]);
});

it('offers exact conflict-selection on a single ordinary returned candidate', async () => {
  mount();
  const project = buildProject();
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  const firstPath = [{ field: 'name' }];
  const candidate = { id: 'single', label: '返回候选', version: 1, changed: 1,
    details: [{ path: firstPath, beforePresent: true, currentPresent: true, afterPresent: true, targetPresent: true,
      before: '旧名', current: '手改', after: '候选' }] };
  const rehearsal = vi.fn(async ({ name, action }: { name: string; action?: { kind: string; setId?: string } }) => {
    if (name === 'query') return { ok: true, data: { session } };
    if (action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
    return { ok: true, data: { setId: 'returned', candidates: [candidate], currentRevision: 7 } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
  await act(async () => root.render(createElement(RehearsalWorkbench, {
    receiptChecks: createDirectorReceiptChecks(session.instanceId), projectId: project.id, characters: project.characters,
    assets: project.assets, shots: project.shots, shot: project.shots[0]!, revision: 7, visible: true, onClose: vi.fn(),
  })));
  await click('试演原速和延迟');
  expect(button('比较并合版')).toBeDefined();
  await click('比较并合版');
  const picks = container.querySelector('[aria-label="合版选择"]')!;
  expect(picks.textContent).toContain('手改');
  await act(async () => picks.querySelector<HTMLInputElement>('input')!.click());
  await click('只合无冲突项');
  expect(rehearsal.mock.calls.filter(([command]) => command.action?.kind === 'combine')).toEqual([[
    expect.objectContaining({ action: expect.objectContaining({ setId: 'returned', expectedRevision: 7,
      picks: [{ candidateId: 'single', paths: [firstPath] }], conflictPolicy: 'skip-conflicts' }) }),
  ]]);
});

it('allows a same-frame shoe detail at capacity, rejects a new frame honestly, and removes a prior correction to add it', async () => {
  mount();
  const project = buildProject();
  const assetId = crypto.randomUUID();
  project.assets.push({ kind: 'video', id: assetId, name: '参考', sha256: 'f'.repeat(64), relativePath: 'reference.mp4',
    mimeType: 'video/mp4', width: 1280, height: 720,
    videoTiming: { codec: 'h264', streamIndex: 0, timeBase: { numerator: 1, denominator: 1000 }, startTick: 0, endTick: 1000, hasAudio: false,
      presentationTicks: Array.from({ length: 26 }, (_, frame) => frame * 30) } });
  const shot = project.shots[0]!;
  const session = { projectId: project.id, sessionId: crypto.randomUUID(), instanceId: 1 };
  vi.spyOn(editorProjectStore, 'getEditingSnapshot').mockReturnValue({ project, revision: 7, projectRoot: '/project', dirty: false });
  vi.spyOn(editorProjectStore, 'getProjectInstanceId').mockReturnValue(session.instanceId);
  vi.spyOn(shotStore, 'getCurrentShotId').mockReturnValue(shot.id);
  const rehearsal = vi.fn(async (command: { name: string; anchors?: unknown }) => command.name === 'query'
    ? { ok: true, data: { session } }
    : { ok: true, data: { proposals: [], gaps: [], observation: 'ankles-observed' } });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal } });
  await act(async () => root.render(createElement(FootContactReference, { shot, layerId: IDS.layerChar, suspended: false })));
  await click('对应当前帧分析');
  await act(async () => {
    for (let frame = 0; frame < MAX_REFERENCE_FOOT_ANCHORS; frame++) pick.point!(frame, { x: frame, y: 1 });
  });
  await act(async () => { pick.point!(24, { x: 24, y: 1 }); });
  expect(container.textContent).toContain('校正点已满');
  expect(container.querySelector('[aria-label="移除校正点 F24 左脚"]')).toBeNull();

  const point = [...container.querySelectorAll('label')].find(label => label.textContent?.startsWith('点位'))!.querySelector('select')!;
  await act(async () => { point.value = 'heel'; point.dispatchEvent(new Event('change', { bubbles: true })); });
  await act(async () => { pick.point!(0, { x: 0, y: 2 }); });
  expect(container.textContent).toContain('已标记参考 F0');
  await click('补分析标记附近');
  expect(rehearsal.mock.lastCall?.[0]).toMatchObject({ anchors: expect.arrayContaining([
    { frame: 0, side: 'left', points: { ankle: { x: 0, y: 1 }, heel: { x: 0, y: 2 } } },
  ]) });

  await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="移除校正点 F0 左脚"]')!.click(); });
  await act(async () => { pick.point!(24, { x: 24, y: 1 }); });
  await click('补分析标记附近');
  const anchors = rehearsal.mock.lastCall?.[0].anchors;
  expect(anchors).toHaveLength(MAX_REFERENCE_FOOT_ANCHORS);
  expect(anchors).not.toEqual(expect.arrayContaining([expect.objectContaining({ frame: 0 })]));
  expect(anchors).toEqual(expect.arrayContaining([{ frame: 24, side: 'left', points: { heel: { x: 24, y: 1 } } }]));
});
