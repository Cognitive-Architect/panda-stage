// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import * as compiler from '../../src/domain/scene/mixedEpisodeCompile';
import { planScriptPerformance } from '../../src/domain/scene/scriptPerformancePlanner';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { ShotService } from '../../src/domain/services/ShotService';
import { ProjectSchema } from '../../src/domain/models/project';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

const sessionId = crypto.randomUUID();
const location = 'D:/test/sheet.pandastage';
const sheet = {
  version: 2, source: { key: 'first', version: '初稿' }, operation: 'create', productionMode: 'strict',
  authorizationRefs: ['待核配乐'], deliveryChecks: ['对白响度'],
  shots: [
    { key: 'a', fidelity: 'script-cast', script: '镜头：抵达\n时长：3000ms\n背景：背景\n出场：熊猫',
      scene: { cast: { 0: { characterId: IDS.character } } } },
    { key: 'b', fidelity: 'director', script: '镜头：回头\n时长：1000ms',
      references: [{ key: 'prop', kind: 'asset', id: crypto.randomUUID(), sha256: '0'.repeat(64) }],
      requirements: [{ key: 'subtitle', kind: 'subtitle', detail: '保留手调字幕', required: true }] },
  ],
};
function plan(input: unknown = sheet) {
  const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const state = run({ name: 'state' });
  if (!state.ok) throw Error(state.message);
  return run({ name: 'episode.compile', session: state.data.session, expectedRevision: editor.getSnapshot()!.revision,
    mode: 'plan', sheet: input });
}

async function dock() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const render = () => root.render(createElement(ResourceActivityDock, { snapshot: editor.getSnapshot()! }));
  await act(async () => render());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-activity="shots"]')!.click());
  const unsubscribe = editor.subscribePresentation(render);
  return {
    panel: () => host.querySelector<HTMLDetailsElement>('[data-testid="shot-manager"] details[aria-label="制作单计划"]'),
    dispose: async () => { unsubscribe(); await act(async () => root.unmount()); host.remove(); },
  };
}
afterEach(() => { editor.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('discloses the same versioned plan and gaps in the shot dock with no second planning or project changes', async () => {
  editor.open(location, buildProject());
  const before = editor.getSnapshot();
  const history = editor.history.getSnapshot();
  const compile = vi.spyOn(compiler, 'planMixedEpisodeSheet');
  const { panel, dispose } = await dock();
  try {
    expect(panel()).toBeNull();
    await act(async () => {
      expect(plan()).toMatchObject({ ok: true, data: { complete: false, changed: false,
        shots: [{ title: '抵达' }, { title: '回头' }] } });
    });
    expect(panel()).not.toBeNull();
    expect(panel()!.open).toBe(false);
    await act(async () => panel()!.querySelector('summary')!.click());
    expect(panel()!.open).toBe(true);
    for (const expected of ['初稿', '严格', '抵达', '回头', '拟新增', '熊猫', '素材', '缺失', '保留手调字幕', '待核配乐', '对白响度'])
      expect(panel()!.textContent).toContain(expected);
    expect(panel()!.textContent).not.toContain(IDS.character);
    expect(compile).toHaveBeenCalledTimes(1);
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot()).toEqual(history);
  } finally { await dispose(); }
});

it('retains the latest plan before mounting, but never carries it across edits, undo, reopen or switch', async () => {
  const project = buildProject();
  editor.open(location, project);
  expect(plan().ok).toBe(true);
  const { panel, dispose } = await dock();
  try {
    expect(panel()).not.toBeNull();
    await act(async () => {
      expect(plan({ ...sheet, source: { key: 'second', version: '定稿' } }).ok).toBe(true);
    });
    await act(async () => panel()!.querySelector('summary')!.click());
    expect(panel()!.textContent).toContain('定稿');
    expect(panel()!.textContent).not.toContain('初稿');
    await act(async () => { editor.editProject(current => ({ ...current, name: '新名字' }), '改名'); });
    expect(panel()).toBeNull();
    await act(async () => { editor.undo(); });
    expect(panel()).toBeNull();
    for (const root of [location, location, 'D:/test/other.pandastage']) {
      await act(async () => { expect(plan().ok).toBe(true); });
      expect(panel()).not.toBeNull();
      await act(async () => { editor.open(root, project); });
      expect(panel()).toBeNull();
    }
  } finally { await dispose(); }
});

it('shows the preserved manual title even when a different change to the same shot can be proposed', async () => {
  const created = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：甲\n时长：2000ms'))!;
  const id = created.shots[0]!.id;
  editor.open(location, new ShotService().rename(created, id, '手改镜头'));
  const before = editor.getSnapshot();
  const result = plan({ ...sheet, operation: 'update', expectedSourceOperationId: null, productionMode: 'draft',
    update: { sourceId: created.genesisScriptSources![0]!.id }, authorizationRefs: [], deliveryChecks: [],
    shots: [{ key: 'a', fidelity: 'script-cast', targetShotId: id, script: '镜头：甲更新\n时长：3000ms' }] });
  expect(result).toMatchObject({ ok: true, data: { changed: false, shots: [{ proposed: 'update-candidate',
    nativeUpdateDetails: [expect.stringContaining('保留现名')] }] } });
  const { panel, dispose } = await dock();
  try {
    await act(async () => panel()!.querySelector('summary')!.click());
    for (const text of ['手改镜头', '拟更新', '保留现名']) expect(panel()!.textContent).toContain(text);
    expect(editor.getSnapshot()).toBe(before);
  } finally { await dispose(); }
});

it('distinguishes source reordering from moving one of several cuts and shows stale positions', async () => {
  const project = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] },
    '镜头：上场\n时长：2000ms\n---\n镜头：退场\n时长：2000ms'))!;
  const [a, b] = project.shots;
  const sequence = { id: crypto.randomUUID(), name: '正片', occurrences: [a!, b!, a!].map(shot => ({
    id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 })) };
  const order = sequence.occurrences.map(row => row.id);
  const request = { ...sheet, operation: 'update', expectedSourceOperationId: null, authorizationRefs: [], deliveryChecks: [],
    update: { sourceId: project.genesisScriptSources![0]!.id }, shotOrder: ['b', 'a'],
    shots: [{ key: 'a', fidelity: 'script-cast', targetShotId: a!.id, script: '镜头：上场\n时长：2000ms',
      references: [{ key: 'again', kind: 'occurrence', sequenceId: sequence.id, id: order[2], shotId: a!.id }] },
    { key: 'b', fidelity: 'script-cast', targetShotId: b!.id, script: '镜头：退场\n时长：2000ms' }],
    moveOccurrence: { shotKey: 'a', referenceKey: 'again', expectedOrder: order, beforeOccurrenceId: order[1] } };
  editor.open(location, { ...project, editorialSequences: [sequence] });
  const before = editor.getSnapshot();
  expect(plan(request)).toMatchObject({ ok: true, data: { order: { status: 'move' },
    occurrenceMove: { status: 'move', fromIndex: 2, toIndex: 1 } } });
  const { panel, dispose } = await dock();
  try {
    await act(async () => panel()!.querySelector('summary')!.click());
    expect(panel()!.textContent).toContain('原镜调序 · 退场、上场');
    expect(panel()!.textContent).toContain('正片 · 第 3 处移到第 2 处');
    expect(panel()!.textContent).not.toContain(sequence.id);
    await act(async () => {
      plan({ ...request, moveOccurrence: { ...request.moveOccurrence, expectedOrder: [...order].reverse() } });
    });
    expect(panel()!.textContent).toContain('剪辑顺序已变化');
    expect(panel()!.textContent).not.toContain('移到第 2 处');
    expect(editor.getSnapshot()).toBe(before);
  } finally { await dispose(); }
});

it('surfaces the blocked preview without exposing asset paths or internal IDs', async () => {
  const base = buildProjectWithAnimation();
  const image = base.assets.find(asset => asset.id === IDS.assetChar)!;
  editor.open(location, recordPartSourceEvidence(base, image.id, image.sha256!,
    { use: 'project-use', decision: 'restricted', basis: '未获准' }));
  const before = editor.getSnapshot();
  expect(plan({ ...sheet, previewShotKey: 'a', shots: [sheet.shots[0]] }))
    .toMatchObject({ ok: true, data: { previewed: false, previewBlockedReason: 'restricted-material' } });
  const { panel, dispose } = await dock();
  try {
    await act(async () => panel()!.querySelector('summary')!.click());
    expect(panel()!.textContent).toContain('未打开预览');
    expect(panel()!.textContent).toContain('使用受限');
    expect(panel()!.textContent).not.toContain(image.id);
    expect(panel()!.textContent).not.toContain(image.relativePath);
    expect(editor.getSnapshot()).toBe(before);
  } finally { await dispose(); }
});

it('counts the nested image example and omitted images separately for each permission decision', async () => {
  const base = buildProjectWithAnimation(), animation = base.animations[0]!;
  const frame = animation.frames[0]!, image = base.assets.find(asset => asset.id === frame.assetId)!;
  const images = Array.from({ length: 131 }, (_, index) => ({
    ...image, id: crypto.randomUUID(), name: '画面' + index, relativePath: 'frame-' + index + '.png',
  }));
  const frames = images.map((item, ordinal) => ({
    ...frame, ordinal, sourceFrameIndex: ordinal, assetId: item.id, startMs: ordinal * frame.durationMs,
  }));
  let project = ProjectSchema.parse({ ...base, assets: [...base.assets, ...images], animations: [{
    ...animation, frames, durationMs: frames.length * frame.durationMs,
    source: { ...animation.source, endFrameIndex: frames.length - 1 },
  }] });
  for (const item of images.slice(-2)) project = recordPartSourceEvidence(project, item.id, image.sha256!,
    { use: 'project-use', decision: 'restricted', basis: '未获准' });
  editor.open(location, project);
  const before = editor.getSnapshot();
  expect(plan({ ...sheet, shots: [{ key: 'a', fidelity: 'script-cast', script: '镜头：画面\n时长：6000ms\n道具：动画',
    scene: { props: { 0: { kind: 'animation', animationId: animation.id } } } }] }))
    .toMatchObject({ ok: true, data: { shots: [{ materialAuthorization: expect.arrayContaining([
      expect.objectContaining({ role: 'nested-image', authorization: 'unknown', omittedCount: 128 }),
      expect.objectContaining({ role: 'nested-image', authorization: 'restricted', omittedCount: 1 }),
    ]) }] } });
  const { panel, dispose } = await dock();
  try {
    await act(async () => panel()!.querySelector('summary')!.click());
    expect(panel()!.textContent).toContain('间接用图 129 张 · 授权未核实');
    expect(panel()!.textContent).toContain('间接用图 2 张 · 使用受限');
    expect(editor.getSnapshot()).toBe(before);
  } finally { await dispose(); }
});

it('shows a mapped line change under its own shot even when the shot settings stay the same', async () => {
  const raw = '镜头：原镜\n时长：3000ms\n对白：\n旁白：原句。';
  const created = captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] }, raw))!;
  const shot = created.shots[0]!;
  const sequence = { id: crypto.randomUUID(), name: '剪辑甲', occurrences: [1, 2].map(() => ({
    id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1000 })) };
  editor.open(location, { ...created, editorialSequences: [sequence] });
  const before = editor.getSnapshot();
  const result = plan({ ...sheet, operation: 'update', expectedSourceOperationId: null,
    update: { sourceId: created.genesisScriptSources![0]!.id, dialogues: { 1: shot.dialogues[0]!.id } },
    authorizationRefs: [], deliveryChecks: [],
    shots: [{ key: 'a', fidelity: 'script-cast', targetShotId: shot.id, script: raw.replace('原句。', '改句。') }] });
  expect(result).toMatchObject({ ok: true, data: { changed: false, updateRows: expect.arrayContaining([
    expect.objectContaining({ kind: 'dialogue', status: 'update' }),
  ]) } });
  const { panel, dispose } = await dock();
  try {
    await act(async () => panel()!.querySelector('summary')!.click());
    expect(panel()!.querySelector('li')!.textContent).toContain('拟更新对白 · 改句。');
    expect(panel()!.textContent).toContain('剪辑甲 · 影响第 1、2 处');
    expect(panel()!.textContent).not.toContain(sequence.id);
    expect(editor.getSnapshot()).toBe(before);
  } finally { await dispose(); }
});
