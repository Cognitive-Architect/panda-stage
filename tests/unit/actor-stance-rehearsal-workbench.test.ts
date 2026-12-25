// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime, LayerService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { RehearsalWorkbench, type ActorStanceDraft } from '../../src/renderer/shell/RehearsalWorkbench';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

// The real workbench opens, observes, cancels, and reopens two-actor previews.
// Windows parallel-runner overhead is not a product latency acceptance gate.
it.each([false, true])('stages a separate real two-actor candidate in the workbench, with explicit controlled reuse (%s)', async reuse => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fixture = buildBoneFixture();
  const sourceActor = fixture.project.characters.find(row => row.id === fixture.characterId)!;
  if (sourceActor.mode !== 'adaptive-parts') throw new Error('Expected native adaptive actor fixture.');
  const actionId = randomUUID(), sequenceId = randomUUID();
  const eventId = randomUUID(), leftHandId = randomUUID();
  const authored = ProjectSchema.parse({ ...fixture.project, shots: fixture.project.shots.map(shot => shot.id !== fixture.shotId
    ? shot : { ...shot, timelineEvents: [...shot.timelineEvents, {
      id: eventId, type: 'visibility', layerId: fixture.layerId, startMs: 0, endMs: 0, visible: true,
    }] }), activeEditorialSequenceId: sequenceId, editorialSequences: [{
    id: sequenceId, name: '试排作品', occurrences: [{ id: randomUUID(), shotId: fixture.shotId, sourceInMs: 0, sourceOutMs: 1000 }],
  }], characters: fixture.project.characters.map(row => row.id === sourceActor.id ? { ...row, actions: [{
    id: actionId, name: '已保存的摆臂', kind: 'layered', tracks: [{ partId: sourceActor.parts[0]!.partId, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 18, interpolationToNext: 'linear' }] }],
  }], bones: [
    { id: leftHandId, name: '左手', partId: sourceActor.parts[0]!.partId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
    { id: randomUUID(), name: '右手', partId: sourceActor.parts[1]!.partId, parentBoneId: leftHandId, restLocal: { x: 120, y: 0, rotationDeg: 0 } },
  ] } : row) });
  const existing = reuse ? new LayerService().createControllerAndBindLayers(authored, fixture.shotId, [IDS.layerChar], 0) : undefined;
  const project = new ShotService().duplicate(existing?.project ?? authored, fixture.shotId);
  editor.open('workbench-stance.pandastage', project);
  const initial = editor.getSnapshot()!;
  const instanceId = editor.getProjectInstanceId()!;
  const sessionId = randomUUID();
  const previews: Project[] = [];
  const previewBases: Array<Project | undefined> = [];
  let holdPreview: Promise<void> | undefined;
  const requests: Record<string, unknown>[] = [];
  let observationRunning = true;
  const observationControls: Record<string, unknown>[] = [];
  let statusPolled!: () => void;
  const observationPolled = new Promise<void>(resolve => { statusPolled = resolve; });
  let directorReceipt: unknown;
  vi.stubGlobal('pandaStage', { desktopAutomation: {
    // The normal workbench polls this bridge for Main's observation receipts.
    rehearsalObservationControl: async (control: Record<string, unknown>) => {
      observationControls.push(control);
      if (control.operation === 'cancel') {
        observationRunning = false;
        return { ok: true, data: { revision: initial.revision, status: 'cancelled', playbackAvailable: false, candidates: [] } };
      }
      if (observationRunning) return { ok: true, data: { revision: initial.revision, status: 'running', playbackAvailable: false, candidates: [] } };
      statusPolled();
      const request = requests.filter(row => row.kind === 'observe').at(-1)!;
      const [, candidateId] = request.candidateIds as string[];
      return { ok: true, data: { revision: initial.revision, status: 'completed', playbackAvailable: false,
        candidates: [{ id: candidateId, label: '双人候选', completedFrames: 1, totalFrames: 1, missing: [] }],
        reviewGroups: [{ id: 'stance-actor', shotId: fixture.shotId, kind: 'layer', entries: [{
          candidateId, label: '双人候选', frame: 0, timeMs: 0, layerIds: [fixture.layerId], message: '检查初始站位',
          retained: true, outsideSelection: [], missingFrames: [], supportUnchecked: [],
        }] }] } };
    },
    rehearsal: async (command: { name: string; action?: Record<string, unknown> }) => {
      if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
      if (command.action) requests.push(command.action);
      if (command.action?.kind === 'preview' && holdPreview) await holdPreview;
      const request = { sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command };
      let rehearsalConfirmationId: unknown;
      if (command.action?.kind === 'confirm') {
        const prepared = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
          ...request, prepareRehearsalConfirmation: true,
        }), () => false);
        expect(prepared).toMatchObject({ ok: true, data: { status: 'confirmation-draft-ready',
          retainedDraft: expect.objectContaining({ retainedForConfirmation: true }) } });
        if (prepared.ok) rehearsalConfirmationId = prepared.data.confirmationId;
      }
      const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        ...request, ...(typeof rehearsalConfirmationId === 'string' && { rehearsalConfirmationId }),
      }), (preview, _shot, _range, geometry) => {
        previews.push(preview); previewBases.push(geometry?.readOnlySource); return true;
      });
      if (command.action?.kind === 'confirm' && result.ok) {
        directorReceipt = result.data.directorReceipt;
        if (result.data.changed === true) return { ok: true, data: {
          ...result.data, directorReviewStatus: 'unavailable', directorReceipt: undefined,
        } };
      }
      return result;
    },
  } });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const receiptChecks = createDirectorReceiptChecks(instanceId);
  let selectShot!: (index: number) => void;
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    const { project } = snapshot;
    const [open, setOpen] = useState(true);
    const [shotIndex, setShotIndex] = useState(0);
    selectShot = setShotIndex;
    const [stanceDrafts, setStanceDrafts] = useState<ActorStanceDraft[]>([]);
    return open ? createElement(RehearsalWorkbench, { projectId: project.id, characters: project.characters, shots: project.shots,
      assets: project.assets, key: project.shots[shotIndex]!.id, shot: project.shots[shotIndex]!, revision: snapshot.revision, visible: true, onClose: () => setOpen(false),
      receiptChecks, stanceDrafts, setStanceDrafts })
      : createElement('button', { onClick: () => setOpen(true) }, '重开排练');
  };
  const stanceSection = () => node.querySelector('[aria-label="已保留的双人候选"]');
  const button = (name: string) => [...((['预览', '采纳'].includes(name) ? stanceSection() : node) ?? node).querySelectorAll('button')]
    .find(row => !row.closest('[hidden]') && row.textContent?.trim() === name)!;
  const click = (name: string) => act(async () => button(name).click());
  const field = (label: string) => [...node.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!;
  const select = (label: string, value: string) => act(async () => {
    // Selectors with the same actor number also have longer motion/action labels.
    const input = [...node.querySelectorAll('label')].find(row => [...row.childNodes].filter(child => child.nodeType === Node.TEXT_NODE).map(child => child.textContent).join('') === label)!.querySelector('select')!;
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const number = (label: string, value: string) => act(async () => {
    const input = field(label).querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const xAt = (current: Project, layerId: string) => {
    const layer = evaluateShotAtTime(current.shots[0]!, 500, current).layers.find(row => row.id === layerId)!;
    const matrix = layer.parentSpace;
    return matrix ? matrix.a * layer.x + matrix.c * layer.y + matrix.tx : layer.x;
  };
  try {
    await act(async () => root.render(createElement(Harness)));
    const disclosure = [...node.querySelectorAll('summary')].find(row => row.textContent === '双人站位试排')!.parentElement as HTMLDetailsElement;
    await act(async () => { disclosure.open = true; disclosure.dispatchEvent(new Event('toggle', { bubbles: true })); });
    await select('演员 1', fixture.layerId);
    await select('演员 2', IDS.layerChar);
    await select('演员 1 动作', actionId);
    await number('起始帧', '0');
    await number('结束帧', '12');
    await number('演员 1 横移（像素）', '40');
    await number('演员 2 横移（像素）', '-30');
    expect(disclosure.textContent).toContain(reuse ? '沿用已绑定控制层' : '在候选中创建并绑定控制层');

    await click('生成双人候选');
    expect(button('采纳').disabled).toBe(true);
    await click('预览');
    const staged = previews[0]!;
    expect(previewBases).toHaveLength(1);
    expect(previewBases[0]).toBe(initial.project);
    const [firstActor, secondActor] = [fixture.layerId, IDS.layerChar].map(id => staged.shots[0]!.layers.find(row => row.id === id)!);
    expect(firstActor!.parentLayerId).toBeTruthy();
    const secondPivot = staged.shots[0]!.layers.find(row => row.id === secondActor!.parentLayerId)!;
    if (!reuse) expect(secondPivot).toMatchObject({ x: secondActor!.x, y: secondActor!.y });
    expect(firstActor!.parentLayerId).not.toBe(secondActor!.parentLayerId);
    if (reuse) expect(secondActor!.parentLayerId).toBe(existing!.layer.id);
    expect(staged.shots[0]!.layers.filter(row => row.source.kind === 'control')).toHaveLength(2);
    expect(staged.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ type: 'character-action',
      layerId: firstActor!.id, actionId, startMs: 0, endMs: 500 }));
    expect(xAt(staged, fixture.layerId) - xAt(project, fixture.layerId)).toBeCloseTo(40);
    expect(xAt(staged, IDS.layerChar) - xAt(project, IDS.layerChar)).toBeCloseTo(-30);
    expect(editor.getSnapshot()).toBe(initial);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    const firstStanceSet = requests.find(row => row.kind === 'preview')?.setId;
    await click('试演新版本');
    expect(node.querySelector('[aria-label="当前候选"]')).toBeTruthy();
    expect(stanceSection()).toBeTruthy();
    expect(button('采纳').disabled).toBe(false);
    const observationButton = button('观察双人候选');
    const observeGroup = () => node.querySelector('[aria-label="观察的候选"]');
    expect(observationButton.getAttribute('aria-pressed')).toBe('false');
    await click('观察双人候选');
    expect(observationButton.getAttribute('aria-pressed')).toBe('true');
    const nativeTarget = [...node.querySelectorAll('option')].find(option =>
      !option.closest('[hidden]') && option.value === 'timeline-event:' + eventId);
    expect(nativeTarget?.textContent).toMatch(/^显示 · /u);
    const selectFollowBone = async (index: number) => {
      const picker = [...node.querySelectorAll<HTMLSelectElement>('select[aria-label="跟拍骨点（最多选四个）"]')]
        .find(control => !control.closest('[hidden]'))!;
      const bone = picker.options[index]!.value;
      await act(async () => {
        for (const option of picker.options) option.selected = option.value === bone;
        picker.dispatchEvent(new Event('change', { bubbles: true }));
      });
      return bone;
    };
    const stanceBone = await selectFollowBone(0);
    await click('连续对照');
    const firstCandidateId = requests.find(row => row.kind === 'preview')?.candidateId;
    expect(requests.at(-1)).toMatchObject({ kind: 'observe', setId: firstStanceSet,
      candidateIds: [firstStanceSet, firstCandidateId] });
    const firstJobId = requests.at(-1)?.jobId;
    await click('观察当前候选');
    expect(await selectFollowBone(1)).not.toBe(stanceBone);
    expect(button('停止取帧')).toBeUndefined();
    await click('观察双人候选');
    await click('停止取帧');
    expect(observationControls).toContainEqual(expect.objectContaining({ operation: 'cancel', jobId: firstJobId }));
    await click('连续对照');
    const [followLayer, followBone] = stanceBone.split(':');
    expect(requests.at(-1)).toMatchObject({ continuous: { follow: { targets: [{ layerId: followLayer, boneId: followBone }] } } });
    await act(async () => { await observationPolled; });
    await click('回跳');
    expect(requests.at(-1)).toMatchObject({ kind: 'preview', setId: firstStanceSet, candidateId: firstCandidateId,
      shotId: fixture.shotId, auditLocation: { timeMs: 0, layerIds: [fixture.layerId], revision: initial.revision },
      currentCandidate: { revision: initial.revision, version: 1 } });
    expect(previews[1]?.shots).toEqual(staged.shots);
    expect(previewBases[1]).toBe(initial.project);
    await click('观察当前候选');
    expect(observationButton.getAttribute('aria-pressed')).toBe('false');
    expect(observeGroup()).toBeTruthy();
    await click('取消双人试排');
    expect(requests.at(-1)).toMatchObject({ kind: 'release', setId: firstStanceSet });
    expect(stanceSection()).toBeNull();
    expect(node.querySelector('[aria-label="当前候选"]')).toBeTruthy();
    expect(editor.getSnapshot()).toBe(initial);

    await click('生成双人候选');
    await click('关闭');
    expect(stanceSection()).toBeNull();
    await click('重开排练');
    expect(stanceSection()).toBeTruthy();
    expect(button('采纳').disabled).toBe(true);
    await act(async () => selectShot(1));
    expect(stanceSection()?.textContent).toContain('切回原镜头可预览双人候选');
    expect(button('预览').disabled).toBe(true);
    expect(button('采纳').disabled).toBe(true);
    await act(async () => selectShot(0));
    expect(button('预览').disabled).toBe(false);
    if (reuse) {
      // Hold the authorized exact candidate preview between the workbench
      // and synchronous native renderer dispatch; it must not reach the player.
      let releasePreview!: () => void;
      holdPreview = new Promise<void>(resolve => { releasePreview = resolve; });
      await click('预览');
      expect(requests.at(-1)).toMatchObject({ kind: 'preview', currentCandidate: { revision: initial.revision, version: 1 } });
      await act(async () => { editor.editProject(model => ({ ...model, name: '后来手改' }), '手动编辑'); });
      await act(async () => releasePreview());
      expect(previews).toHaveLength(2);
      expect(node.querySelector('[role="alert"]')?.textContent).toContain('候选或工程版本已变化');
      expect(button('采纳').disabled).toBe(true);
      expect(node.textContent).toContain('工程或剪法已变化');
      expect(editor.getSnapshot()!.project.shots[0]!.layers.filter(row => row.source.kind === 'control')).toHaveLength(1);
      expect(editor.history.getSnapshot().undoCount).toBe(1);
    } else {
      await click('预览');
      await click('采纳');
      expect(editor.getSnapshot()!.revision).toBe(initial.revision + 1);
      expect(directorReceipt).toMatchObject({ title: expect.stringContaining('排练采纳'), shotIds: [fixture.shotId] });
      expect([...node.querySelectorAll('[role="status"]')].map(item => item.textContent))
        .toContain('已采纳，但未生成可单独撤回的记录。请勿重复采纳。');
      expect(editor.history.getSnapshot().undoCount).toBe(1);
      expect(editor.getSnapshot()!.project.shots[0]!.layers.filter(row => row.source.kind === 'control')).toHaveLength(2);
      await act(async () => { expect(editor.undo()).toBe(true); });
      expect(editor.getSnapshot()!.project).toEqual(initial.project);
    }
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    node.remove();
    vi.unstubAllGlobals();
  }
}, 10_000);
