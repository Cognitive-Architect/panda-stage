// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { ProjectSchema } from '../../src/domain/models/project';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { editorialReviewOccurrences, editorialReviewPosition, editorialReviewTargets, inspectEditorialRangeSupport, rehearsalEditorialObservation } from '../../src/shared/rehearsal-editorial-observation';
import { buildProject, IDS } from './domain/testProject';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { SilhouetteObservationControls } from '../../src/renderer/shell/SilhouetteObservationControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { readFollowMethodLibrary } from '../../src/domain/services/FollowMethodLibrary';
import { RehearsalObservationControls } from '../../src/renderer/shell/RehearsalObservationControls';

const preload = vi.hoisted(() => ({
  invoke: vi.fn(),
  api: undefined as Window['pandaStage'] | undefined,
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: WindowPort) => {
    if (name === 'pandaStagePort') preload.api = createWindowAPI(api);
  } },
  ipcRenderer: { invoke: preload.invoke, on: vi.fn() },
  webUtils: {},
}));
import { createWindowAPI } from '../../src/renderer/window-api';
import type { WindowPort } from '../../src/shared/ipc/window-port';
await import('../../src/preload/index');

it('watches the current beat with neighboring shots at project time, leaving the Shot comparison local', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn(async () => ({ ok: true as const, data: { status: 'completed', revision: 4, candidates: [],
    playbackAvailable: true } }));
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '睁眼' }],
      currentFrame: 11, frameCount: 77, projectWindow: { first: 2450, after: 2527, total: 3861, fps: 24 },
      output: { width: 640, height: 360 }, submit,
    })));
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '连看 5 秒');
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      candidateIds: [setId, candidateId], continuous: { projectTimeline: true, startFrame: 2428,
        endFrame: 2547, priorityFrames: [2461], previewInitialPlayback: true },
    }));
    const target = [...host.querySelectorAll('button')].find(row => row.textContent === '先看当前拍附近')!;
    await act(async () => target.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { projectTimeline: true, startFrame: 2428, endFrame: 2547,
        priorityFrames: [2461], previewInitialPlayback: 'target' },
    }));
    const [start, end] = host.querySelectorAll<HTMLInputElement>('input[type=number]');
    expect([start?.value, end?.value]).toEqual(['11', '29']);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('uses the Timeline F20–F38 range and the same missing F23 in the workbench and Agent request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID();
  const shotId = crypto.randomUUID();
  const candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn(async () => ({
    ok: true as const,
    data: { revision: 4, status: 'partial', playbackAvailable: true,
      candidates: [{ id: candidateId, label: '版本 A', completedFrames: 18, totalFrames: 19,
        missing: [{ startFrame: 23, endFrame: 23 }] }] },
  }));
  try {
    const render = (revision: number) => act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision, session, candidates: [{ id: candidateId, label: '版本 A' }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, submit,
    })));
    await render(4);
    const [start, end] = host.querySelectorAll<HTMLInputElement>('input[type=number]');
    expect([start?.value, end?.value, start?.min, end?.max]).toEqual(['20', '38', '0', '43']);
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '连续对照');
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      continuous: { startFrame: 20, endFrame: 38, priorityFrames: [20], previewInitialPlayback: true },
    }));
    expect(host.textContent).toContain('缺 F23');

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(start, '');
      start!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(start?.value).toBe('');
    expect(button?.disabled).toBe(true);
    await render(5);
    expect(host.textContent).not.toContain('缺 F23');
    expect(host.textContent).not.toContain('播放对照');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('shows a first retained audit hint and sends exact original and candidate identities for their separate jumps', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), layerId = crypto.randomUUID(), boneId = crypto.randomUUID();
  const candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  preload.invoke.mockResolvedValue({ ok: true, data: { status: 'previewed' } });
  const jumpToAudit = vi.fn<NonNullable<Parameters<typeof RehearsalObservationControls>[0]['jumpToAudit']>>();
  const location = { timeMs: 1333, layerIds: [layerId], clipId: crypto.randomUUID() };
  const audit = {
    shotId, requested: { startFrame: 20, endFrame: 38 }, outsideSelection: [{ startFrame: 39, endFrame: 70 }],
    retainedFrames: [{ startFrame: 20, endFrame: 38 }], missingFrames: [], geometryLayerIds: [layerId],
    geometryIncomplete: false, supportUnchecked: [], pictureReview: 'not-inspected', soundReview: 'not-captured',
    supportEvidence: { layerId, boneId, basis: 'stage-world-bone-origin', tolerance: 2,
      samples: [{ status: 'checked', frame: 32, timeMs: location.timeMs, x: 11, y: 90, distance: 12 },
        { status: 'intentional', frame: 33, timeMs: 1375, x: 30, y: 90 },
        { status: 'missing', frame: 34, intentional: true, reason: 'frame-missing' }],
      peakChecked: { frame: 32, timeMs: location.timeMs, x: 11, y: 90, distance: 12 } },
    soundClock: 'checked', contactClockEvidence: { cueId: crypto.randomUUID(), clipId: location.clipId,
      driver: { kind: 'marker', id: crypto.randomUUID() }, driverTimeMs: location.timeMs, clipStartMs: 1300, syncPointMs: 1453,
      actualOffsetMs: 120, expectedOffsetMs: 0, toleranceMs: 20, evidence: 'authored-clock-not-clip-audibility', lanePcm: 'unavailable' },
    findings: [{
      code: 'contact-sound-clock', evidence: 'authored-clock', actualOffsetMs: 120, expectedOffsetMs: 0, frame: 32, ...location, message: 'not necessarily a visible fault', firstCertainInRange: true,
    }], omittedFindings: 0, authoredNotes: [],
  };
  const submit = vi.fn(async () => ({
    ok: true as const, data: { revision: 5, status: 'completed', playbackAvailable: true,
      candidates: [{ id: setId, version: 1, label: '原版', completedFrames: 19, totalFrames: 19, missing: [], audit },
        { id: candidateId, version: 3, label: '候选', completedFrames: 19, totalFrames: 19, missing: [], audit: { ...audit,
          soundReview: 'available-not-listened', soundLevelEvidence: { basis: 'retained-pcm16-lane', startMs: 833, endMs: 1625, channels: 2, sampleRate: 48000, sampleFrames: 38016, peakMagnitude: 32768, railSamples: 2, firstRail: { sampleFrame: 24000, sampleTimeMs: 1333, frame: 32, timeMs: 1333 } },
          pictureEvidence: { referenceId: setId, candidateId, region: { x: 0, y: 0, width: 2, height: 2 }, compared: [], unexamined: [], changes: [], firstChangeCertainInRange: false },
          authoredNotes: [{ candidateId, category: 'seam', frame: 32, text: '人工露缝', retainedFrame: true, timeMs: location.timeMs, layerId, evidence: { candidateVersion: 3, picture: 'retained-not-inspected', sound: 'unavailable', reference: { candidateId: setId, candidateVersion: 1, picture: 'retained-not-inspected', timeMs: location.timeMs } } }] } }] },
  }));
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 5, session, candidates: [{ id: candidateId, label: '候选' }], currentFrame: 20,
      frameCount: 72, output: { width: 320, height: 240 }, followTargets: [{ layerId, boneId }, { layerId, boneId: candidateId }], submit, jumpToAudit,
    })));
    const select = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('本段审查骨点'))!.querySelector('select')!;
    await act(async () => {
      select.value = layerId + ':' + boneId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const slide = [...host.querySelectorAll('label')].find(label => label.textContent?.includes('本段有意滑行'))!.querySelector('input')!;
    await act(async () => slide.click());
    expect(slide.checked).toBe(true);
    await act(async () => {
      select.value = layerId + ':' + candidateId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(slide.checked).toBe(false);
    await act(async () => {
      select.value = layerId + ':' + boneId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => slide.click());
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '取帧并查疑点')!;
    await act(async () => button.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({ audit: { fixedSupport: { layerId, boneId, startFrame: 20, endFrame: 38 },
        intentionalSlide: { layerId, boneId, startFrame: 20, endFrame: 38 } } }),
    }));
    expect(host.textContent).toContain('成像、遮挡和听感未自动检查');
    expect(host.textContent).toContain('窗口以外未查：F39–F70');
    expect(host.textContent).toContain('标记响点 1453 ms');
    expect(host.textContent).toContain('音效起点 1300 ms');
    const jumps = [...host.querySelectorAll('button')].filter(row => row.textContent === '回跳');
    expect(jumps).toHaveLength(2);
    await act(async () => jumps[0]!.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(1, shotId, expect.objectContaining(location), 5, setId, 1);
    await act(async () => jumps[1]!.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(2, shotId, expect.objectContaining(location), 5, candidateId, 3);
    expect(host.textContent).toContain('留有成像，未自动检查');
    expect(host.textContent).toContain('无可核验同期声');
    const noteJump = [...host.querySelectorAll('button')].find(row => row.textContent === '回到记录')!;
    const referenceJump = [...host.querySelectorAll('button')].find(row => row.textContent === '回到记录原版同帧')!;
    await act(async () => noteJump.click());
    await act(async () => referenceJump.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(3, shotId, expect.objectContaining({ timeMs: location.timeMs, layerIds: [layerId] }), 5, candidateId, 3);
    expect(jumpToAudit).toHaveBeenNthCalledWith(4, shotId, { timeMs: location.timeMs, layerIds: [] }, 5, setId, 1);
    expect(host.textContent).toContain('舞台世界骨点（非脚底像素）');
    expect(host.textContent).toContain('帧有意滑行仍留测量');
    const peaks = [...host.querySelectorAll('button')].filter(row => row.textContent === '定位支撑峰值');
    expect(peaks).toHaveLength(2);
    await act(async () => peaks[1]!.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(5, shotId, { timeMs: location.timeMs, layerIds: [layerId], boneId }, 5, candidateId, 3);
    expect(host.textContent).toContain('满幅样本 2 个（削波疑点，非成因判断）');
    const railJump = [...host.querySelectorAll('button')].find(row => row.textContent === '定位满幅画格')!;
    await act(async () => railJump.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(6, shotId, { timeMs: 1333, layerIds: [] }, 5, candidateId, 3);
    const [, locator, observedRevision, selected] = jumpToAudit.mock.calls[1]!;
    await expect(preload.api!.desktopAutomation.rehearsal({ name: 'rehearsal', session,
      action: { kind: 'preview', setId, candidateId: selected, shotId,
        auditLocation: { ...locator, revision: observedRevision } },
    })).resolves.toMatchObject({ ok: true });
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL, {
      name: 'rehearsal', session, action: { kind: 'preview', setId, candidateId, shotId, auditLocation: { ...location, revision: 5 } },
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});


it('takes another observation while the first is running and cancels only the selected receipt', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const receipt = {
    revision: 4, status: 'running', playbackAvailable: false,
    candidates: [{ id: candidateId, label: '版本 A', completedFrames: 0, totalFrames: 19, missing: [] }],
  };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>()
    .mockResolvedValueOnce({ ok: true, data: receipt })
    .mockResolvedValueOnce({ ok: true, data: { ...receipt, queued: true } });
  preload.invoke.mockResolvedValue({ ok: true, data: { ...receipt, status: 'cancelled' } });
  vi.stubGlobal('pandaStage', preload.api);
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '版本 A' }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, submit,
    })));
    const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)!;
    await act(async () => button('连续对照').click());
    expect(button('连续对照').disabled).toBe(false);
    await act(async () => button('连续对照').click());
    expect(host.textContent).toContain('已受理，等待取帧');
    const [first, second] = submit.mock.calls;
    expect(first![0].jobId).not.toBe(second![0].jobId);
    const select = host.querySelector('select')!;
    await act(async () => {
      select.value = first![0].jobId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => button('停止取帧').click());
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL, expect.objectContaining({
      jobId: first![0].jobId, operation: 'cancel',
    }));
    await act(async () => {
      select.value = second![0].jobId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.textContent).toContain('已受理，等待取帧');
    expect(button('停止取帧')).toBeDefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});


it('records one candidate and only borrows after refreshing proof for the same range, size and revision', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  preload.invoke.mockReset();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID();
  const a = { id: crypto.randomUUID(), label: '候选 A' }, b = { id: crypto.randomUUID(), label: '候选 B' };
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const sourceReceipt = { revision: 4, status: 'completed', playbackAvailable: true,
    candidates: [{ ...a, completedFrames: 19, totalFrames: 19, missing: [], verifiedMotionFrames: 19 }] };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>()
    .mockResolvedValueOnce({ ok: true, data: { ...sourceReceipt,
      candidates: [{ ...a, completedFrames: 19, totalFrames: 19, missing: [] }] } })
    .mockResolvedValueOnce({ ok: true, data: sourceReceipt })
    .mockResolvedValueOnce({ ok: true, data: { ...sourceReceipt, status: 'partial', flatMotionReuse: { status: 'verified' },
      candidates: [{ ...b, completedFrames: 18, totalFrames: 19, missing: [{ startFrame: 38, endFrame: 38 }], reusedFrames: 8 }] } });
  const render = (overrides: Partial<Parameters<typeof RehearsalObservationControls>[0]> = {}) => act(async () =>
    root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [a], currentFrame: 20, frameCount: 72,
      output: { width: 320, height: 240 }, submit, ...overrides,
    })));
  const button = (label: string) => [...host.querySelectorAll('button')].find(node => node.textContent === label);
  try {
    await render();
    await act(async () => button('留存此版画格依据')!.click());
    expect(button('沿用相同画格')).toBeUndefined();
    expect(host.textContent).toContain('不能留存动作复用依据');
    await act(async () => button('留存此版画格依据')!.click());
    const old = submit.mock.calls[1]![0];
    expect(old).toMatchObject({ candidateIds: [a.id], continuous: { startFrame: 20, endFrame: 38,
      flatMotionReuse: { candidateId: a.id } } });
    expect(old.continuous).not.toHaveProperty('reuseOf');
    expect(host.textContent).toContain('可核验画格依据 19 帧');

    await render({ candidates: [a, b] });
    expect(button('沿用相同画格')).toBeUndefined();
    const boxes = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    await act(async () => boxes[0]!.click());
    expect(button('沿用相同画格')).toBeDefined();
    await render({ candidates: [a, b], revision: 5 });
    expect(button('沿用相同画格')).toBeUndefined();
    await render({ candidates: [a, b], shotId: crypto.randomUUID() });
    expect(button('沿用相同画格')).toBeUndefined();
    await render({ candidates: [a, b], followTargets: [{ layerId: crypto.randomUUID() }] });
    expect(button('沿用相同画格')).toBeUndefined();
    expect(button('留存此版画格依据')).toBeUndefined();
    await render({ candidates: [a, b], output: { width: 640, height: 480 } });
    expect(button('沿用相同画格')).toBeUndefined();
    await render({ candidates: [a, b] });
    const end = host.querySelectorAll<HTMLInputElement>('input[type=number]')[1]!;
    async function setEnd(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(end, value);
        end.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await setEnd('39');
    expect(button('沿用相同画格')).toBeUndefined();
    await setEnd('38');

    // A prop/range changed while the scoped status check was pending.
    let returnStatus!: (result: { ok: true; data: typeof sourceReceipt & { jobId: string } }) => void;
    preload.invoke.mockReturnValueOnce(new Promise(resolve => { returnStatus = resolve; }));
    await act(async () => button('沿用相同画格')!.click());
    expect(preload.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL, {
      operation: 'status', jobId: old.jobId, session, expectedRevision: 4,
    });
    await render({ candidates: [a, b], output: { width: 640, height: 480 } });
    await act(async () => returnStatus({ ok: true, data: { ...sourceReceipt, jobId: old.jobId } }));
    expect(submit).toHaveBeenCalledTimes(2);

    await render({ candidates: [a, b] });
    preload.invoke.mockResolvedValueOnce({ ok: true, data: { ...sourceReceipt, jobId: old.jobId } });
    await act(async () => button('沿用相同画格')!.click());
    const reuse = submit.mock.calls[2]![0];
    expect(reuse).toMatchObject({ candidateIds: [b.id], continuous: { startFrame: 20, endFrame: 38, reuseOf: old.jobId,
      flatMotionReuse: { candidateId: b.id, sourceCandidateId: a.id } } });
    for (const action of [old, reuse]) {
      expect(DesktopAutomationCommandSchema.safeParse({ name: 'rehearsal', session, action }).success).toBe(true);
    }
    expect(host.textContent).toContain('已沿用 8 帧');
    expect(host.textContent).toContain('缺 F38 帧');
    expect(button('补取缺帧')).toBeDefined();
    submit.mockResolvedValueOnce({ ok: true, data: { ...sourceReceipt,
      flatMotionReuse: { status: 'fresh', reason: 'renderer-epoch-not-verified' },
      candidates: [{ ...b, completedFrames: 19, totalFrames: 19, missing: [] }] } });
    await act(async () => button('补取缺帧')!.click());
    const retry = submit.mock.calls[3]![0];
    expect(retry).toMatchObject({ candidateIds: [b.id], continuous: { retryOf: reuse.jobId,
      flatMotionReuse: { candidateId: b.id, sourceCandidateId: a.id } } });
    expect(retry.continuous?.reuseOf).toBeUndefined();
    expect(host.textContent).toContain('渲染器环境已变化或不可核验');
    expect(DesktopAutomationCommandSchema.safeParse({ name: 'rehearsal', session, action: retry }).success).toBe(true);
    expect(button('连续对照')).toBeDefined();

    // The trusted status loses proof (files/renderer changed) after the old
    // completed result was cached. Do not fall through to a fresh render.
    const history = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('观察任务'))!.querySelector('select')!;
    await act(async () => { history.value = old.jobId; history.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(button('沿用相同画格')).toBeDefined();
    preload.invoke.mockResolvedValueOnce({ ok: true, data: { ...sourceReceipt, jobId: old.jobId,
      candidates: [{ ...a, completedFrames: 19, totalFrames: 19, missing: [] }] } });
    await act(async () => button('沿用相同画格')!.click());
    expect(submit).toHaveBeenCalledTimes(4);
    expect(button('沿用相同画格')).toBeUndefined();
    expect(button('留存此版画格依据')).toBeDefined();
    expect(host.textContent).toContain('旧版画格依据已失效，没有开始取帧');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('revokes a target-local opening when the selected beat changes without cancelling the full context', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockImplementationOnce(async () => ({ ok: true as const, data: { revision: 4, status: 'running', playbackAvailable: false, priorityFrames: [89],
    priorityFramesReady: true, prefixPlaybackFrames: [83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94],
    candidates: [{ id: setId, version: 1, label: '原版', completedFrames: 12, totalFrames: 120, missing: [] },
      { id: candidateId, version: 1, label: '候选 A', completedFrames: 12, totalFrames: 120, missing: [] }] } }));
  // No new target is ready yet, including the return to F89. Its old
  // revoked viewer must not resurrect from the late open response.
  submit.mockImplementation(() => new Promise(() => {}));
  const render = async (currentFrame: number) => act(async () => root.render(createElement(RehearsalObservationControls, {
    setId, shotId, revision: 4, session, candidates: [{ id: candidateId, version: 1, label: '候选 A' }],
    currentFrame, frameCount: 120, projectWindow: { first: 0, after: 120, total: 120, fps: 24 },
    output: { width: 640, height: 360 }, submit,
  })));
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  try {
    await render(89);
    await act(async () => button('先看当前拍附近')!.click());
    let late!: (value: unknown) => void;
    preload.invoke.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
    preload.invoke.mockResolvedValue({ ok: true, data: {} });
    await act(async () => button('播放目标附近')!.click());
    const open = vi.mocked(preload.invoke).mock.calls.at(-1)![1];
    expect(open).toMatchObject({ operation: 'open-target-preview' });
    await render(95);
    expect(button('播放目标附近')).toBeUndefined();
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL,
      { operation: 'invalidate-target-preview', jobId: open.jobId, session, expectedRevision: 4 });
    await act(async () => late({ ok: true, data: { opened: true } }));
    expect(button('播放目标附近')).toBeUndefined();
    await render(89);
    expect(button('播放目标附近')).toBeUndefined();
  } finally {
    await act(async () => root.unmount());host.remove();vi.unstubAllGlobals();
  }
});

it('coalesces F89→90→92→95 target admission and replaces only the pending old context', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>();
  let release!: (value: Awaited<ReturnType<typeof submit>>) => void;
  submit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const receipt = (frame: number) => ({ ok: true as const, data: { revision: 4, status: 'running', queued: true,
    playbackAvailable: false, priorityFrames: [frame], priorityFramesReady: false, candidates: [] } });
  submit.mockResolvedValueOnce({ ok: false, code: 'INVALID_REQUEST', message: 'old queue started' });
  submit.mockResolvedValue(receipt(95));
  const frames = new Map<number, FrameRequestCallback>();
  let serial = 0;
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.set(++serial, cb); return serial; });
  const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const flush = () => act(async () => { const latest = [...frames.values()]; frames.clear(); latest.forEach(cb => cb(performance.now())); });
  const render = (currentFrame: number, targetFollowingDisabled = false) => act(async () => root.render(createElement(RehearsalObservationControls, {
    setId, shotId, revision: 4, session, candidates: [{ id: candidateId, version: 1, label: '候选 A' }],
    currentFrame, targetFollowingDisabled, frameCount: 120, projectWindow: { first: 0, after: 120, total: 120, fps: 24 },
    output: { width: 640, height: 360 }, submit,
  })));
  try {
    await render(89);
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '先看当前拍附近')!.click());
    await flush();
    expect(submit).toHaveBeenCalledTimes(1);
    const first = submit.mock.calls[0]![0];
    expect(first.continuous?.priorityFrames).toEqual([89]);
    await render(90); await render(92); await render(95); await flush();
    expect(submit).toHaveBeenCalledTimes(1);
    // A delayed queued receipt must not become the current F95 result.
    await act(async () => release(receipt(89))); await flush();
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit.mock.calls[1]![0].continuous).toMatchObject({ priorityFrames: [95], replaceQueuedJobId: first.jobId });
    expect(submit.mock.calls[2]![0].continuous).toMatchObject({ priorityFrames: [95] });
    expect(submit.mock.calls[2]![0].continuous?.replaceQueuedJobId).toBeUndefined();
    expect(host.textContent).not.toContain('查看 F89 对照');
    const selected = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('观察任务'))?.querySelector('select');
    expect(selected?.value).toBe(submit.mock.calls[2]![0].jobId);
    // Ordinary timeline playback is not a user scrub; it disarms this mode.
    await render(96, true); await render(97, true); await flush();
    await render(98); await flush();
    expect(submit).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount()); raf.mockRestore(); cancel.mockRestore();
    host.remove(); vi.unstubAllGlobals();
  }
});

it('keeps the existing editorial target input editable during delayed target-only admission and pins F95 in the selected occurrence', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID(), repeated = crypto.randomUUID(), original = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>();
  let release!: (value: Awaited<ReturnType<typeof submit>>) => void;
  submit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  submit.mockResolvedValue({ ok: true, data: { revision: 4, status: 'running', queued: true, playbackAvailable: false,
    priorityFrames: [95, 94, 96], candidates: [] } });
  const frames = new Map<number, FrameRequestCallback>(); let serial = 0;
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frames.set(++serial, cb); return serial; });
  const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
  const flush = () => act(async () => { const latest = [...frames.values()]; frames.clear(); latest.forEach(cb => cb(performance.now())); });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, { setId, shotId, revision: 4, session,
      candidates: [{ id: candidateId, version: 1, label: '二出场' }], currentFrame: 0, frameCount: 24,
      output: { width: 640, height: 360 }, submit, editorialObservation: { id: sequenceId, label: '作品序列', frameCount: 120, fps: 24,
        reviewOccurrences: [{ id: original, first: 0, last: 23, label: '首次' }, { id: repeated, first: 80, last: 103, label: '第二次' }] },
    })));
    const occurrence = host.querySelector<HTMLSelectElement>('select[aria-label="序列出镜"]')!;
    await act(async () => { occurrence.value = repeated; occurrence.dispatchEvent(new Event('change', { bubbles: true })); });
    const input = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith('目标序列帧'))!.querySelector('input')!;
    const setInput = (frame: number) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(frame));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await setInput(89);
    await act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === '先看目标附近')!.click());
    const first = submit.mock.calls[0]![0];
    expect(first.continuous).toMatchObject({ editorialSequenceId: sequenceId, editorialOccurrenceId: repeated, priorityFrames: [89, 88, 90] });
    expect(input.disabled).toBe(false);
    expect(occurrence.disabled).toBe(true);
    await setInput(90); await setInput(92); await setInput(95); await flush();
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => release({ ok: true, data: { revision: 4, status: 'running', queued: true, playbackAvailable: false,
      priorityFrames: [89, 88, 90], candidates: [] } })); await flush();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]![0].continuous).toMatchObject({ editorialSequenceId: sequenceId,
      editorialOccurrenceId: repeated, priorityFrames: [95, 94, 96], replaceQueuedJobId: first.jobId });
  } finally {
    await act(async () => root.unmount()); raf.mockRestore(); cancel.mockRestore();host.remove();vi.unstubAllGlobals();
  }
});

it('opens the playable prefix and scoped priority stills without advertising complete playback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockResolvedValue({
    ok: true, data: { revision: 4, status: 'running', playbackAvailable: false, priorityFrames: [20],
      priorityFramesReady: true, prefixPlaybackFrames: [20, 21],
      candidates: [{ id: setId, version: 1, label: '原版', completedFrames: 2, totalFrames: 19, missing: [] },
        { id: candidateId, version: 1, label: '候选 A', completedFrames: 2, totalFrames: 19, missing: [] }] },
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '候选 A' }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, followTargets: [{ layerId: setId }], submit,
    })));
    const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)!;
    await act(async () => button('连续对照').click());
    const action = submit.mock.calls[0]![0];
    preload.invoke.mockResolvedValue({ ok: true, data: { jobId: action.jobId, frameIndex: 20, rows: [
      { id: setId, version: 1, width: 320, height: 240, label: '原版', pngBase64: 'aGVsbG8=' },
      { id: candidateId, version: 1, width: 320, height: 240, label: '候选 A', pngBase64: 'aGVsbG8=' },
    ] } });
    expect(button('播放对照')).toBeUndefined();
    expect(action.continuous?.previewInitialPlayback).toBe(true);
    expect(action.continuous?.follow).toMatchObject({ width: 122, height: 101 });
    expect(action.output).toEqual({ width: 320, height: 240 });
    await act(async () => button('先看开头').click());
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL, {
      operation: 'open', jobId: action.jobId, session, expectedRevision: 4,
    });
    await act(async () => button('查看 F20 对照').click());
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL, {
      operation: 'read-priority', jobId: action.jobId, session, expectedRevision: 4, frameIndex: 20,
    });
    expect([...host.querySelectorAll('img')].map(img => [img.alt, img.src])).toEqual([
      ['原版 · F20', 'data:image/png;base64,aGVsbG8='], ['候选 A · F20', 'data:image/png;base64,aGVsbG8='],
    ]);
    const roi = host.querySelector('[data-observation-job]')!;
    expect(roi.getAttribute('data-observation-job')).toBe(action.jobId);
    expect(roi.getAttribute('data-observation-frame')).toBe('20');
    expect(roi.getAttribute('data-observation-viewport-opportunity')).toBe('unknown');
    expect([...roi.querySelectorAll('[data-observation-lane]')].map(row => [
      row.getAttribute('data-observation-lane'), row.getAttribute('data-observation-version'), row.getAttribute('data-observation-decode'),
    ])).toEqual([[setId, '1', 'unknown'], [candidateId, '1', 'unknown']]);
    expect(host.textContent).toContain('客户端呈现未证实');
    expect(host.textContent).not.toContain('视口相交并经过绘制机会');
    await act(async () => button('收起优先画格').click());
    preload.invoke.mockResolvedValueOnce({ ok: true, data: { jobId: action.jobId, frameIndex: 20, rows: [
      { id: setId, version: 1, width: 320, height: 240, label: '原版', pngBase64: 'aGVsbG8=' },
    ], missingRows: [{ id: candidateId, version: 1, label: '候选 A', reason: 'missing' }] } });
    await act(async () => button('查看 F20 对照').click());
    expect([...host.querySelectorAll('img')].map(img => img.alt)).toEqual(['原版 · F20']);
    expect(host.textContent).toContain('缺失画格 · F20');
    expect(host.querySelector('[data-observation-lane="' + candidateId + '"]')?.getAttribute('data-observation-availability')).toBe('missing');
    expect(host.querySelector('[data-observation-job]')?.getAttribute('data-observation-viewport-opportunity')).toBe('unknown');
    await act(async () => button('收起优先画格').click());
    expect(host.querySelector('img')).toBeNull();
    // A late read from the earlier drag must not replace the latest selection.
    let resolveOld!: (value: unknown) => void;
    preload.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    await act(async () => button('查看 F20 对照').click());
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '候选 A' }],
      currentFrame: 21, frameCount: 72, output: { width: 320, height: 240 }, followTargets: [{ layerId: setId }], submit,
    })));
    await act(async () => resolveOld({ ok: true, data: { jobId: action.jobId, frameIndex: 20, rows: [
      { id: setId, version: 1, width: 320, height: 240, label: '原版', pngBase64: 'aGVsbG8=' },
      { id: candidateId, version: 1, width: 320, height: 240, label: '候选 A', pngBase64: 'aGVsbG8=' },
    ] } }));
    expect(host.querySelector('img')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});


it('offers explicit reuse when candidates change or the ranges overlap', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID();
  const [a, b, c] = ['A', 'B', 'C'].map(label => ({ id: crypto.randomUUID(), label }));
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockResolvedValue({
    ok: true, data: { revision: 4, status: 'completed', playbackAvailable: true,
      candidates: [a!, b!].map(row => ({ ...row, completedFrames: 19, totalFrames: 19, missing: [] })) },
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [a!, b!, c!], currentFrame: 20, frameCount: 72,
      output: { width: 320, height: 240 }, submit,
    })));
    const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label)!;
    await act(async () => button('连续对照').click());
    const previous = submit.mock.calls[0]![0];
    expect(button('复用原组画格')).toBeUndefined();
    const boxes = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    await act(async () => boxes[1]!.click());
    await act(async () => boxes[2]!.click());
    await act(async () => button('复用原组画格').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      candidateIds: [setId, a!.id, c!.id],
      continuous: expect.objectContaining({ reuseOf: previous.jobId, startFrame: 20, endFrame: 38 }),
    }));
    const second = submit.mock.calls[1]![0];
    async function setFrame(input: HTMLInputElement, value: number) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    const [start, end] = host.querySelectorAll<HTMLInputElement>('input[type=number]');
    await setFrame(end!, 48);
    await setFrame(start!, 45);
    expect(button('复用原组画格')).toBeUndefined();
    await setFrame(start!, 34);
    await setFrame(end!, 42);
    await act(async () => button('复用原组画格').click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      candidateIds: [setId, a!.id, c!.id],
      continuous: expect.objectContaining({ reuseOf: second.jobId, startFrame: 34, endFrame: 42 }),
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps a failed second submission visible after the first task polls successfully', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const receipt = { revision: 4, status: 'running', playbackAvailable: false, candidates: [] };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>()
    .mockResolvedValueOnce({ ok: true, data: receipt })
    .mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE', message: '第二组未能受理' });
  preload.invoke.mockClear()
    .mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE', message: '第一组状态暂时不可读' })
    .mockResolvedValueOnce({ ok: true, data: { ...receipt, status: 'completed', playbackAvailable: true } });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '候选 A' }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, submit,
    })));
    const start = [...host.querySelectorAll('button')].find(item => item.textContent === '连续对照')!;
    await act(async () => start.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(host.textContent).toContain('第一组状态暂时不可读');
    await act(async () => start.click());
    expect(host.textContent).toContain('第二组未能受理');
    expect(host.textContent).toContain('第一组状态暂时不可读');
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(host.textContent).toContain('播放对照');
    expect(host.textContent).not.toContain('第一组状态暂时不可读');
    expect(host.textContent).toContain('第二组未能受理');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('expires a missing observation without advertising stale frames or blocking a fresh partial result', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID();
  const candidates = ['候选 A', '候选 B'].map(label => ({ id: crypto.randomUUID(), label }));
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const receipt = { revision: 4, status: 'running', playbackAvailable: false,
    priorityFrames: [20], priorityFramesReady: true, prefixPlaybackFrames: [20, 21],
    candidates: [{ id: setId, label: '原版' }, ...candidates].map(row => ({ ...row, version: 1, completedFrames: 2, totalFrames: 19, missing: [{ startFrame: 22, endFrame: 38 }] })),
  };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>()
    .mockResolvedValueOnce({ ok: true, data: receipt })
    .mockResolvedValueOnce({ ok: true, data: { ...receipt, status: 'partial', playbackAvailable: true } })
    .mockResolvedValueOnce({ ok: true, data: { ...receipt, status: 'running' } });
  preload.invoke.mockImplementation(async (_channel, request) =>
    request.operation === 'read-priority'
      ? { ok: true, data: { jobId: request.jobId, frameIndex: 20, rows: [setId, ...candidates.map(row => row.id)].map(id => ({ id, version: 1, width: 320, height: 240, label: '预览', pngBase64: 'aGVsbG8=' })) } }
      : { ok: false, code: 'NOT_FOUND', message: '此排练观察不属于当前工程与版本。' });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates, currentFrame: 20,
      frameCount: 72, output: { width: 320, height: 240 }, submit,
    })));
    const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
    await act(async () => button('连续对照')!.click());
    const old = submit.mock.calls[0]![0];
    expect(button('先看开头')).toBeDefined();
    await act(async () => button('查看 F20 对照')!.click());
    expect(host.querySelector('img')).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(host.textContent).toContain('此观察已过期，请重新观察。');
    expect(host.querySelector('img')).toBeNull();
    expect(button('停止取帧')).toBeUndefined();
    expect(button('补取缺帧')).toBeUndefined();
    expect(button('先看开头')).toBeUndefined();
    expect(button('查看 F20 对照')).toBeUndefined();
    await act(async () => host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[1]!.click());
    expect(button('复用原组画格')).toBeUndefined();
    await act(async () => button('连续对照')!.click());
    const next = submit.mock.calls[1]![0];
    expect(next.jobId).not.toBe(old.jobId);
    expect(next.continuous?.reuseOf).toBeUndefined();
    expect(next.continuous?.retryOf).toBeUndefined();
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.querySelector('select')?.value).toBe(next.jobId);
    expect(host.textContent).toContain('缺 F22–F38 帧');
    expect(button('播放对照')).toBeDefined();
    await act(async () => button('补取缺帧')!.click());
    expect(submit.mock.calls[2]![0].continuous?.retryOf).toBe(next.jobId);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(['completed', 'running'])('refreshes a missing priority still after a %s observation without expiring it', async initialStatus => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const receipt = { revision: 4, status: 'completed', playbackAvailable: true,
    priorityFrames: [20], priorityFramesReady: true,
    candidates: [{ id: candidateId, label: '候选 A', completedFrames: 19, totalFrames: 19, missing: [] }],
  };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>()
    .mockResolvedValueOnce({ ok: true, data: { ...receipt, status: initialStatus } });
  let finishRead!: () => void;
  const reading = new Promise<void>(resolve => { finishRead = resolve; });
  preload.invoke.mockReset().mockImplementationOnce(async () => {
    await reading;
    return { ok: false, code: 'NOT_FOUND', message: '优先画格已不可读，请补取缺帧。' };
  });
  if (initialStatus === 'running') preload.invoke.mockResolvedValueOnce({ ok: true, data: receipt });
  preload.invoke
    .mockResolvedValueOnce({ ok: true, data: { ...receipt, priorityFramesReady: false,
      candidates: [{ ...receipt.candidates[0], completedFrames: 18, missing: [{ startFrame: 20, endFrame: 20 }] }] } })
    .mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND', message: '对照播放已不可用，请重新观察。' })
    .mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND', message: '此排练观察不属于当前工程与版本。' });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '候选 A' }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, submit,
    })));
    const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
    await act(async () => button('连续对照')!.click());
    expect(button('补取缺帧')).toBeUndefined();
    await act(async () => button('查看 F20 对照')!.click());
    if (initialStatus === 'running') {
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(button('停止取帧')).toBeUndefined();
    }
    await act(async () => { finishRead(); });
    expect(button('查看 F20 对照')).toBeUndefined();
    expect(host.textContent).toContain('优先画格已不可读');
    expect(host.textContent).not.toContain('已过期');
    expect(button('补取缺帧')).toBeDefined();
    await act(async () => button('播放对照')!.click());
    expect(host.textContent).toContain('此观察已过期，请重新观察。');
    expect(host.textContent).not.toContain('优先画格已不可读');
    expect(button('补取缺帧')).toBeUndefined();
    expect(button('播放对照')).toBeUndefined();
    expect(button('连续对照')?.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('lets the director request a 720p observation with the exact 440×520 follow window', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), layerId = crypto.randomUUID(), boneId = crypto.randomUUID();
  const candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn(async () => ({
    ok: true as const, data: { revision: 4, status: 'completed', playbackAvailable: false, candidates: [] },
  }));
  const field = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label));
  const button = () => [...host.querySelectorAll('button')].find(row => row.textContent === '连续对照')!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  const setNumber = (label: string, value: string) => act(async () => {
    const input = field(label)!.querySelector('input')!;
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '收腕' }], currentFrame: 121,
      frameCount: 160, output: { width: 960, height: 540 }, followTargets: [{ layerId, boneId }], submit,
    })));
    const format = field('原景分辨率')!.querySelector('select')!;
    await act(async () => { format.value = '720p'; format.dispatchEvent(new Event('change', { bubbles: true })); });
    await setNumber('跟拍框宽', '440');
    await setNumber('跟拍框高', '721');
    expect(button().disabled).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    await setNumber('跟拍框高', '520');
    await act(async () => button().click());
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      output: { width: 1280, height: 720 },
      continuous: expect.objectContaining({ priorityFrames: [121], follow: { width: 440, height: 520, targets: [{ layerId, boneId }] } }),
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('submits a named overlap exception for only the two chosen layers and current audit range', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID();
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockResolvedValue({
    ok: true, data: { revision: 4, status: 'completed', playbackAvailable: false, candidates: [] },
  });
  const field = (name: string) => [...host.querySelectorAll('label')].find(node => node.textContent?.startsWith(name))!;
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [], currentFrame: 20, frameCount: 72,
      auditLayers: ids.map((id, i) => ({ id, label: '层' + i })), output: { width: 320, height: 240 }, submit,
    })));
    const button = [...host.querySelectorAll('button')].find(node => node.textContent === '取帧并查疑点')!;
    const set = (index: number, id: string) => act(async () => {
      const select = field('第 ' + (index + 1) + ' 层').querySelector('select')!;
      select.value = id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await set(0, ids[0]!);
    await set(1, ids[0]!);
    expect(button.disabled).toBe(true);
    await set(1, ids[1]!);
    expect(button.disabled).toBe(true);
    await act(async () => {
      const input = field('相叠理由').querySelector('input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '刻意挡脸');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ continuous: expect.objectContaining({
      audit: { stagedOverlap: { layerIds: ids, startFrame: 20, endFrame: 38, reason: '刻意挡脸' } },
    }) }));
    const [, end] = host.querySelectorAll<HTMLInputElement>('input[type=number]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(end, '39');
      end!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button.click());
    expect(submit).toHaveBeenNthCalledWith(2, expect.objectContaining({ continuous: expect.objectContaining({
      startFrame: 20, endFrame: 39, audit: {},
    }) }));
    expect(submit.mock.lastCall?.[0]).not.toMatchObject({ continuous: { audit: { stagedOverlap: expect.anything() } } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('sends only the marked candidate and obscured frame through the borrowed follow method', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), layerId = crypto.randomUUID(), boneId = crypto.randomUUID();
  const candidates = ['近景', '远景'].map(label => ({ id: crypto.randomUUID(), label }));
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn(async () => ({ ok: true as const, data: {
    revision: 4, status: 'completed', playbackAvailable: false, candidates: [],
  } }));
  const button = (label: string) => [...host.querySelectorAll('button')].find(node => node.textContent === label)!;
  const control = (label: string) => [...host.querySelectorAll('label')].find(node => node.textContent?.startsWith(label))!;
  const enter = (label: string, value: string) => act(async () => {
    const node = control(label).querySelector('textarea, input')!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates, currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 },
      followTargets: [{ layerId, boneId }], contactLayers: [{ id: layerId, label: '新演员' }], submit,
    })));
    const method = { version: 1, kind: 'three-view-foot-follow', widthRatio: 0.5, heightRatio: 0.5 };
    await enter('方法文本', JSON.stringify(method));
    await enter('我已确认遮挡的帧', '21');
    await act(async () => {
      const select = control('落脚对齐').querySelector('select')!;
      select.value = layerId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await enter('近景 手标', '21 320 100');
    expect(button('按新演员试用').disabled).toBe(true);
    await enter('近景 手标', '21 160 100\n21 150 100');
    expect(button('按新演员试用').disabled).toBe(true);
    await enter('近景 手标', '21 160 100');
    await enter('我已确认遮挡的帧', '22');
    expect(button('按新演员试用').disabled).toBe(true);
    await enter('我已确认遮挡的帧', '21,22');
    await act(async () => button('按新演员试用').click());
    expect(submit).toHaveBeenNthCalledWith(1, expect.objectContaining({
      candidateIds: [setId, ...candidates.map(candidate => candidate.id)],
      continuous: { startFrame: 20, endFrame: 38, methodTrial: {
        method, target: { layerId, boneId }, occludedFrames: [21, 22],
        tracks: [{ candidateId: candidates[0]!.id, frames: [{ frameIndex: 21, points: [{ x: 160, y: 100 }] }] }],
      } },
    }));
    await act(async () => button('跳过跟拍，试原景三版').click());
    expect(submit).toHaveBeenNthCalledWith(2, expect.objectContaining({
      continuous: { startFrame: 20, endFrame: 38, methodTrial: { method, occludedFrames: [21, 22] } },
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('submits the selected sequence frames independently of Shot-local playback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const editorialSequenceId = crypto.randomUUID(), firstAppearance = crypto.randomUUID(), nextAppearance = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const jumpToEditorialClue = vi.fn();
  const firstTake = crypto.randomUUID(), newerTake = crypto.randomUUID();
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockImplementation(async action => ({
    ok: true, data: { revision: 4, status: 'partial', playbackAvailable: true, editorialReview: action.continuous?.editorialReview,
      candidates: [{ id: candidateId, label: '后镜闪躲', completedFrames: 2, totalFrames: 3,
        missing: [{ startFrame: 22, endFrame: 22 }], audioError: '本版画格不齐，完整同期声不可试听。' }] },
  }));
  try {
    const render = (revision: number, sequenceId = editorialSequenceId, takeId = firstTake) => act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision, session, candidates: [{ id: candidateId, label: '后镜闪躲' }],
      editorialObservation: { id: sequenceId, label: '处于当前活动序列', frameCount: 120, reviewOccurrences: [
        { id: firstAppearance, label: '较早出镜', first: 20, last: 25 },
        { id: nextAppearance, label: '第二次出镜', first: 40, last: 55, takeId },
      ] },
      currentFrame: 3, frameCount: 8, output: { width: 320, height: 240 }, submit, jumpToEditorialClue,
    })));
    await render(4);
    const details = [...host.querySelectorAll('details')].find(section => section.textContent?.includes('跨切对照'))!;
    const [start, end] = details.querySelectorAll('input');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(start, '20');
      start!.dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(end, '22');
      end!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => details.querySelector('button')!.click());
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      candidateIds: [setId, candidateId], shotId, expectedRevision: 4,
      continuous: { editorialSequenceId, startFrame: 20, endFrame: 22 },
    }));
    const command = { name: 'rehearsal', session, action: submit.mock.calls[0]![0] };
    expect(DesktopAutomationCommandSchema.parse(command)).toEqual(command);
    expect(host.textContent).toContain('完整同期声不可试听');
    expect(host.textContent).not.toContain('补取缺帧');
    expect(host.textContent).toContain('播放对照');
    const options = [...details.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '指定出镜疑点')!;
    const appearance = options.querySelector('select')!, [frame, expectation, note] = options.querySelectorAll('input');
    const submitClue = options.querySelector('button')!;
    const editInput = (control: HTMLInputElement, text: string) => {
      setValue.call(control, text);
      control.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => {
      appearance.value = nextAppearance;
      appearance.dispatchEvent(new Event('change', { bubbles: true }));
      editInput(expectation!, '应在画内');
      editInput(note!, '可能被遮挡');
    });
    expect(frame!.value).toBe('40');
    await act(async () => editInput(frame!, '23'));
    expect(submitClue.disabled).toBe(true);
    const jump = [...options.querySelectorAll('button')].find(row => row.textContent === '在当前序列定位疑点')!;
    expect(jump.disabled).toBe(true);
    await act(async () => editInput(frame!, '41'));
    await act(async () => jump.click());
    const clue = { occurrenceId: nextAppearance, frame: 41, category: 'composition', expectation: '应在画内', note: '可能被遮挡' };
    expect(jumpToEditorialClue).toHaveBeenCalledWith(editorialSequenceId, clue, 4, firstTake);
    expect(submit).toHaveBeenCalledTimes(1);
    await act(async () => submitClue.click());
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      shotId, expectedRevision: 4, candidateIds: [setId, candidateId],
      continuous: { editorialSequenceId, startFrame: 40, endFrame: 42,
        editorialReview: clue },
    }));
    const receiptJump = () => [...host.querySelectorAll('button')].find(row => row.textContent === '在当前序列定位本次疑点');
    await act(async () => editInput(frame!, '42'));
    await act(async () => receiptJump()!.click());
    expect(jumpToEditorialClue).toHaveBeenCalledTimes(2);
    expect(jumpToEditorialClue).toHaveBeenLastCalledWith(editorialSequenceId, clue, 4);
    await render(4, crypto.randomUUID());
    expect(jump.disabled).toBe(true); // even if both sequences contain the same occurrence IDs
    expect(receiptJump()).toBeUndefined();
    await render(5, editorialSequenceId, newerTake);
    expect(receiptJump()).toBeUndefined();
    expect(jump.disabled).toBe(true);
    expect(submitClue.disabled).toBe(true);
    expect(host.textContent).toContain('作品版本已变，请重新选择实际出镜');
    await act(async () => {
      appearance.value = nextAppearance;
      appearance.dispatchEvent(new Event('change', { bubbles: true }));
      editInput(frame!, '41');
    });
    await act(async () => jump.click());
    expect(jumpToEditorialClue).toHaveBeenLastCalledWith(editorialSequenceId, clue, 5, newerTake);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('offers the selected take’s exact event at the output sample beyond the first page', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const source = buildProject(), shot = source.shots[0]!, layerId = shot.layers[0]!.id;
  const id = () => crypto.randomUUID();
  const event = (startMs: number) => ({ id: id(), layerId, type: 'visibility' as const, startMs, endMs: startMs, visible: true });
  const original = event(125), alternate = Array.from({ length: 51 }, () => event(167));
  const activeId = id(), takeId = id(), sequenceId = id(), firstId = id(), secondId = id();
  const baseline = { ...shot, timelineEvents: [original] };
  // Last occurrence begins at 500 ms and is sampled at 541 ms. Its 1.5×
  // advance from 105 ms places that sample at authored source 167 ms.
  const project = ProjectSchema.parse({ ...source, shots: [baseline], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '备选对照', occurrences: [
      { id: firstId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 500 },
      { id: secondId, shotId: shot.id, sourceInMs: 105, sourceOutMs: 605, rate: 1.5, takeId },
    ] }],
    shotTakes: [{ shotId: shot.id, activeId, takes: [
      { id: activeId, name: '原版', overrides: [] },
      { id: takeId, name: '备选', overrides: shotTakeOverrides(baseline, { ...baseline, timelineEvents: alternate }) },
    ] }],
  });
  const setId = id(), candidateId = id();
  const jump = vi.fn();
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockResolvedValue({
    ok: true, data: { revision: 1, status: 'partial', playbackAvailable: false, candidates: [] },
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId: shot.id, revision: 1, session: { sessionId: id(), projectId: project.id, instanceId: 1 },
      candidates: [{ id: candidateId, label: '冻结候选' }], currentFrame: 0, frameCount: 12, output: { width: 320, height: 240 },
      auditSources: [{ kind: 'timeline-event', id: original.id, label: '原镜事件' }],
      editorialObservation: { id: sequenceId, label: '备选对照', frameCount: 20,
        reviewOccurrences: editorialReviewOccurrences(project, shot.id),
        reviewTargets: (occurrenceId, frame, take, layer) => editorialReviewTargets(project, shot.id, occurrenceId, frame, take, layer) },
      submit, jumpToEditorialClue: jump,
    })));
    const panel = [...host.querySelectorAll('details')].find(row => row.querySelector('summary')?.textContent === '指定出镜疑点')!;
    const field = <T extends Element>(name: string, tag: string) => [...panel.querySelectorAll('label')]
      .find(row => row.textContent?.startsWith(name))?.querySelector<T>(tag);
    const choose = (name: string, value: string) => {
      const select = field<HTMLSelectElement>(name, 'select')!;
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const type = (name: string, value: string) => {
      const input = field<HTMLInputElement>(name, 'input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const button = (label: string) => [...panel.querySelectorAll('button')].find(row => row.textContent === label)!;
    const options = () => [...(field<HTMLSelectElement>('疑点原生事件', 'select')?.options ?? [])].map(row => row.value);
    await act(async () => choose('疑点出镜', firstId));
    await act(async () => type('疑点序列帧', '3'));
    expect(options()).toEqual(['', 'timeline-event:' + original.id]);
    expect(field<HTMLSelectElement>('疑点原生事件', 'select')?.options[1]?.textContent).toMatch(/^显示 · /u);
    await act(async () => choose('疑点出镜', secondId));
    await act(async () => type('疑点序列帧', '13'));
    expect(panel.textContent).toContain('167 ms');
    expect(options()).toHaveLength(51); // Empty choice + 50 native events.
    expect(options()).not.toContain('timeline-event:' + original.id);
    await act(async () => button('下一页事件').click());
    expect(options()).toEqual(['', 'timeline-event:' + alternate[50]!.id]);
    await act(async () => {
      choose('疑点原生事件', 'timeline-event:' + alternate[50]!.id);
      type('预期', '找到备选原生事件');
      type('疑点记录', '第二次出镜');
    });
    await act(async () => button('在当前序列定位疑点').click());
    const clue = jump.mock.calls[0]![1];
    expect(clue.source).toEqual({ kind: 'timeline-event', id: alternate[50]!.id });
    expect(jump).toHaveBeenCalledWith(sequenceId, clue, 1, takeId);
    expect(editorialReviewPosition(project, shot.id, clue)).toMatchObject({ authored: 'matched',
      position: { takeId, occurrenceId: secondId, sourceTimeMs: 167 } });
    await act(async () => button('定位疑点并比较邻帧').click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, startFrame: 12, endFrame: 14, editorialReview: clue },
    }));
    await act(async () => choose('疑点出镜', firstId));
    expect(options()).not.toContain('timeline-event:' + alternate[50]!.id);
    expect(editorialReviewTargets({ ...project, shotTakes: [] }, shot.id, secondId, 13, takeId)).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('lets the creator rehearse 3s and 5s around a chosen repeated occurrence, clamps short tails, and offers usable ranges when a video transition blocks', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID(), firstOcc = crypto.randomUUID(), secondOcc = crypto.randomUUID();
  const cueId = crypto.randomUUID(), clipId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>()
    .mockResolvedValueOnce({
      ok: true, data: {
        revision: 4, status: 'failed', playbackAvailable: false,
        editorialSupport: {
          blockedRanges: [{ startFrame: 120, endFrame: 125, reason: 'video-transition', shotId: crypto.randomUUID(), shotName: '视频镜', message: 'F120–F125 过渡叠加了视频源' }],
          usableRanges: [{ startFrame: 72, endFrame: 119, containsTargetShot: true }],
        },
        candidates: [{ id: candidateId, label: '二出场微调', completedFrames: 0, totalFrames: 72, missing: [], error: '本版未能取全，请查看缺帧范围。' }],
      },
    })
    .mockResolvedValue({
      ok: true, data: {
        revision: 4, status: 'completed', playbackAvailable: true,
        candidates: [{ id: candidateId, label: '二出场微调', completedFrames: 48, totalFrames: 48, missing: [] }],
      },
    });
  try {
    const render = (frameCount: number) => act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '二出场微调' }],
      currentFrame: 2, frameCount, output: { width: 320, height: 240 }, submit,
      soundChecks: [{ cueId, clipId, label: '接点拟音' }],
      editorialObservation: {
        id: sequenceId, label: '双次出镜', frameCount, fps: 24,
        reviewOccurrences: [
          { id: firstOcc, label: '出镜 1 · 0–1000 ms', first: 0, last: 23 },
          { id: secondOcc, label: '出镜 2 · 4000–5000 ms', first: 96, last: 119 },
        ],
      },
    })));
    await render(200);
    const details = [...host.querySelectorAll('details')].find(section => section.textContent?.includes('跨切对照'))!;
    const occSelect = details.querySelector<HTMLSelectElement>('select[aria-label="序列出镜"]')!;
    expect(occSelect).toBeDefined();
    await act(async () => {
      occSelect.value = secondOcc;
      occSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const btn3 = [...details.querySelectorAll('button')].find(b => b.textContent === '连看 3 秒')!;
    await act(async () => btn3.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: secondOcc, startFrame: 72, endFrame: 143, priorityFrames: [96, 95, 97], previewInitialPlayback: true },
    }));
    const usableBtn = [...host.querySelectorAll('button')].find(b => b.textContent === '查看可用片段 F72–F119')!;
    expect(host.textContent).toContain('F120–F125 过渡叠加了视频源');
    expect(usableBtn).toBeDefined();
    await act(async () => usableBtn.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: secondOcc, startFrame: 72, endFrame: 119, previewInitialPlayback: true },
    }));
    // Retrying the recommended usable segment keeps the transition location & reason hint visible.
    expect(host.textContent).toContain('原选段暂不支持：F120–F125 过渡叠加了视频源');
    const local = [...details.querySelectorAll('button')].find(b => b.textContent === '先看目标附近')!;
    await act(async () => local.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: secondOcc, startFrame: 48, endFrame: 167, priorityFrames: [96, 95, 97], previewInitialPlayback: 'target' },
    }));
    const beat = host.querySelector<HTMLSelectElement>('select[aria-label="关联拟音"]')!;
    await act(async () => { beat.value = cueId + ':' + clipId; beat.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => local.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ continuous: expect.objectContaining({
      editorialOccurrenceId: secondOcc, beatAnchor: { cueId, clipId }, previewInitialPlayback: 'target',
    }) }));
    const btn5 = [...details.querySelectorAll('button')].find(b => b.textContent === '连看 5 秒')!;
    await act(async () => btn5.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: secondOcc, startFrame: 48, endFrame: 167, priorityFrames: [96, 95, 97], previewInitialPlayback: true },
    }));
    const target = [...details.querySelectorAll('label')].find(label => label.textContent?.startsWith('目标序列帧'))!.querySelector('input')!;
    const updateTarget = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      updateTarget.call(target, '110'); target.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => btn5.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({ priorityFrames: [110, 109, 111], editorialOccurrenceId: secondOcc }),
    }));
    await act(async () => {
      updateTarget.call(target, '96'); target.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const manual = [...details.querySelectorAll('button')].find(b => b.textContent === '跨切连续对照')!;
    await act(async () => manual.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({ editorialOccurrenceId: secondOcc, startFrame: 96, endFrame: 119 }),
    }));
    // Manual sequence range accepts 120 frames (0..119).
    const [start, end] = details.querySelectorAll<HTMLInputElement>('input[type=number]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(start, '0'); start!.dispatchEvent(new Event('input', { bubbles: true }));
      setValue.call(end, '119'); end!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const manualBtn = [...details.querySelectorAll('button')].find(b => b.textContent === '跨切连续对照')!;
    expect(manualBtn.disabled).toBe(false);
    await act(async () => manualBtn.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: secondOcc, startFrame: 0, endFrame: 119, previewInitialPlayback: true },
    }));
    await act(async () => {
      setValue.call(end, '23'); end!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(manual.disabled).toBe(true);
    expect(host.textContent).toContain('选段需包含所选出镜');
    // Sequence shorter than 5s plays available duration cleanly.
    await render(100);
    const tailBtn = [...details.querySelectorAll('button')].find(b => b.textContent === '连看余段')!;
    expect(tailBtn).toBeDefined();
    await act(async () => tailBtn.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: { editorialSequenceId: sequenceId, editorialOccurrenceId: secondOcc, startFrame: 0, endFrame: 99, priorityFrames: [96, 95, 97], previewInitialPlayback: true },
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('pinpoints video-transition overlaps separately from usable frames in editorial range inspection', () => {
  const source = buildProject();
  const base = source.shots[0]!, layer = base.layers[0]!;
  const videoId = crypto.randomUUID(), videoShotId = crypto.randomUUID(), sequenceId = crypto.randomUUID();
  const project = ProjectSchema.parse({
    ...source, characters: [], voiceProfiles: [], activeEditorialSequenceId: sequenceId,
    shots: [
      { ...base, durationMs: 1000, backgroundLayerId: null, layers: [layer], dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [] },
      { ...base, id: videoShotId, name: '过渡视频镜', durationMs: 1000, backgroundLayerId: null, dialogues: [], audioClips: [], timelineEvents: [], timelineMarkers: [],
        layers: [{ ...layer, source: { kind: 'video', assetId: videoId } }] },
    ],
    assets: [...source.assets, {
      id: videoId, kind: 'video', name: '视频', relativePath: 'assets/v.mp4', mimeType: 'video/mp4',
      width: 2, height: 2, sha256: 'a'.repeat(64),
      videoTiming: { codec: 'h264', timeBase: { numerator: 1, denominator: 24 }, startTick: 0, endTick: 24,
        presentationTicks: Array.from({ length: 24 }, (_, i) => i), hasAudio: false },
    }],
    editorialSequences: [{ id: sequenceId, name: '过渡检查', occurrences: [
      { id: crypto.randomUUID(), shotId: base.id, sourceInMs: 0, sourceOutMs: 250 },
      { id: crypto.randomUUID(), shotId: videoShotId, sourceInMs: 0, sourceOutMs: 250,
        transitionIn: { kind: 'dissolve', durationMs: 100 } },
    ] }],
  });
  const support = inspectEditorialRangeSupport(project, 0, 9, base.id);
  expect(support.blockedRanges).toEqual([
    expect.objectContaining({ startFrame: 3, endFrame: 5, reason: 'video-transition', transitionKind: 'dissolve', message: expect.stringContaining('叠化') }),
    expect.objectContaining({ startFrame: 6, endFrame: 9, reason: 'embedded-video', shotId: videoShotId }),
  ]);
  expect(support.usableRanges).toEqual([{ startFrame: 0, endFrame: 2, containsTargetShot: true }]);
  const rangeHasVideo = (endFrame: number) => {
    const { audition, range } = rehearsalEditorialObservation(project, sequenceId, 0, endFrame);
    return collectExportPreparationMedia({ ...audition, shots: range.shots }).some(media => media.asset.id === videoId);
  };
  expect(rangeHasVideo(3)).toBe(true);
  expect(rangeHasVideo(2)).toBe(false);
});

it('does not pull a long-sequence tail occurrence back to frame 120 when watching 5s', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID(), occ1 = crypto.randomUUID(), occLast = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockResolvedValue({
    ok: true, data: { revision: 4, status: 'completed', playbackAvailable: true, candidates: [] },
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '片尾微调' }],
      currentFrame: 0, frameCount: 24, output: { width: 320, height: 240 }, submit,
      editorialObservation: {
        id: sequenceId, label: '240帧长序列', frameCount: 240, fps: 24,
        reviewOccurrences: [
          { id: occ1, label: '出镜 1 · 0–1000 ms', first: 0, last: 23 },
          { id: occLast, label: '出镜 2 · 9000–10000 ms', first: 216, last: 239 },
        ],
      },
    })));
    const details = [...host.querySelectorAll('details')].find(section => section.textContent?.includes('跨切对照'))!;
    const occSelect = details.querySelector<HTMLSelectElement>('select[aria-label="序列出镜"]')!;
    await act(async () => {
      occSelect.value = occLast;
      occSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const btn5 = [...details.querySelectorAll('button')].find(b => b.textContent === '连看 5 秒')!;
    await act(async () => btn5.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({
        editorialSequenceId: sequenceId, editorialOccurrenceId: occLast, startFrame: 168, endFrame: 239,
      }),
    }));
    const btn3 = [...details.querySelectorAll('button')].find(b => b.textContent === '连看 3 秒')!;
    await act(async () => btn3.click());
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({
        editorialSequenceId: sequenceId, editorialOccurrenceId: occLast, startFrame: 192, endFrame: 239,
      }),
    }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('submits a bounded calibrated reach window and jumps to the measured candidate peak without requesting image evidence', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID(), layerId = crypto.randomUUID();
  const tipId = crypto.randomUUID(), torsoId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const probe = { tip: { layerId, boneId: tipId, x: 1, y: 2 }, torsoBox: { layerId, boneId: torsoId, x: 0, y: 0, width: 20, height: 30 } };
  const jumpToAudit = vi.fn();
  const submit = vi.fn(async () => ({ ok: true as const, data: { status: 'completed', revision: 4, playbackAvailable: false,
    candidates: [{ id: candidateId, label: '弯腕', version: 1, completedFrames: 14, totalFrames: 14, missing: [],
      geometry: { reach: { basis: 'authored-torso-box', visibility: 'unknown-not-measured', probe,
        coverageWindow: { startFrame: 114, endFrame: 128, expectedFrames: 15, measuredFrames: 14, missingFrames: [{ startFrame: 120, endFrame: 120 }] },
        outsideIntervals: [{ startFrame: 114, endFrame: 119, startMs: 4750, endMs: 5000, durationMs: 250 }],
        peakOutsideSample: { frameIndex: 121, shotTimeMs: 5042, protrusionPx: 12 } } },
    }] } }));
  const field = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!;
  async function edit(label: string, value: string) {
    const input = field(label).querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  async function choose(label: string, value: string) {
    const select = field(label).querySelector('select')!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
  }
  try {
    const render = (version: number) => act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '弯腕', version }],
      currentFrame: 114, frameCount: 160, output: { width: 640, height: 360 }, submit, jumpToAudit,
      reachBones: [{ key: tipId, label: '指尖', layerId, boneId: tipId }, { key: torsoId, label: '躯干', layerId, boneId: torsoId }],
    })));
    await render(1);
    await edit('结束帧', '128'); await choose('指尖骨点', tipId); await choose('躯干骨点', torsoId);
    await edit('指尖局部坐标', '1,2'); await edit('躯干局部框', '0,0,20,30'); await edit('暂不测的帧', '120');
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '只测几何外伸')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ delivery: 'geometry', reachProbe: probe,
      samples: { kind: 'reach-window', startFrame: 114, endFrame: 128, omitFrames: [120] } }));
    expect(host.textContent).toContain('已测 14/15 帧');
    expect(host.textContent).toContain('未覆盖：F120–F120');
    expect(host.textContent).toContain('可见比例未知');
    await act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === '定位峰值')!.click());
    expect(jumpToAudit).toHaveBeenCalledWith(shotId, { timeMs: 5042, layerIds: [layerId], boneId: tipId }, 4, candidateId, 1);
    await render(2);
    expect([...host.querySelectorAll('button')].find(row => row.textContent === '定位峰值')).toBeUndefined();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it('keeps a method guess, trial approval and explicit activation distinct in the actual workbench', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const project = buildProject(), setId = crypto.randomUUID();
  editorProjectStore.open('method-test.pandastage', project);
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const candidates = ['A', 'B'].map(label => ({ id: crypto.randomUUID(), label }));
  const walking = { layerId: crypto.randomUUID(), boneId: crypto.randomUUID() };
  const seated = { layerId: crypto.randomUUID(), boneId: crypto.randomUUID() };
  const selectActor = (id: string) => act(async () => {
    const control = [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith('落脚对齐'))!.querySelector('select')!;
    control.value = id;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const submit = vi.fn(async () => ({ ok: true as const, data: { revision: 0, status: 'completed', playbackAvailable: false, candidates: [] } }));
  const button = (label: string) => [...host.querySelectorAll('button')].find(node => node.textContent === label)!;
  const enter = (label: string, value: string) => act(async () => {
    const node = [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(label))!.querySelector('input,textarea')!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  function Workspace() {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
    return createElement(RehearsalObservationControls, { setId, shotId: project.shots[0]!.id, revision: snapshot.revision, session, candidates,
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 },
      followTargets: [walking, seated], contactLayers: [{ id: walking.layerId, label: '走路演员' }, { id: seated.layerId, label: '坐姿演员' }], submit });
  }
  try {
    await act(async () => root.render(createElement(Workspace)));
    const method = { version: 1, kind: 'three-view-foot-follow', widthRatio: 0.4, heightRatio: 0.5 };
    await enter('方法文本', JSON.stringify(method));
    await enter('适用条件', '走路且侧身遮挡');
    await enter('遇到遮挡时的提醒', '先手标');
    await act(async () => button('仅保留方法猜想').click());
    expect(button('明确启用此方法')).toBeUndefined();
    expect(readFollowMethodLibrary(editorProjectStore.getSnapshot()!.project)?.active).toBeUndefined();
    await act(async () => button('批准试用（不启用）').click());
    expect(readFollowMethodLibrary(editorProjectStore.getSnapshot()!.project)?.active).toBeUndefined();
    expect(host.textContent).toContain('已获准试用');
    expect(host.textContent).not.toContain('此轮已标遮挡：先手标');
    await act(async () => button('明确启用此方法').click());
    expect(readFollowMethodLibrary(editorProjectStore.getSnapshot()!.project)?.active?.method).toEqual(method);
    await act(async () => button('载入启用方法').click());
    await enter('我已确认遮挡的帧', '21');
    await selectActor(walking.layerId);
    expect(host.textContent).not.toContain('此轮已标遮挡：先手标');
    expect(host.textContent).toContain('走路且侧身遮挡');
    const confirmation = () => [...host.querySelectorAll('label')].find(item =>
      item.textContent?.startsWith('确认本轮符合条件'))!.querySelector<HTMLInputElement>('input')!;
    const beforeConsent = editorProjectStore.getSnapshot();
    await act(async () => confirmation().click());
    expect(host.textContent).toContain('此轮已标遮挡：先手标');
    expect(editorProjectStore.getSnapshot()).toBe(beforeConsent);
    await selectActor(seated.layerId);
    expect(host.textContent).not.toContain('此轮已标遮挡：先手标');
    expect(confirmation().checked).toBe(false);
    await selectActor(walking.layerId);
    expect(confirmation().checked).toBe(false);
    await act(async () => confirmation().click());
    expect(host.textContent).toContain('此轮已标遮挡：先手标');
    await enter('我已确认遮挡的帧', '22');
    expect(host.textContent).not.toContain('此轮已标遮挡：先手标');
    expect(confirmation().checked).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
    await act(async () => button('停用并保留回退').click());
    expect(readFollowMethodLibrary(editorProjectStore.getSnapshot()!.project)?.active).toBeUndefined();
    await act(async () => button('恢复停用方法').click());
    expect(readFollowMethodLibrary(editorProjectStore.getSnapshot()!.project)?.active?.method).toEqual(method);
  } finally { act(() => root.unmount()); editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals(); }
});

it.each([false, true])('submits eye and grip audit scope and retains exact peak version locators, drawn grips %s', async drawn => {
  const palm = { id: crypto.randomUUID(), name: '手心' }, rim = { id: crypto.randomUUID(), name: '袋口' };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID(), adjacentId = crypto.randomUUID();
  const hand = crypto.randomUUID(), prop = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const locate = vi.fn();
  const read = vi.fn(async (request: { jobId: string; frameIndex: number }) => ({ ok: true as const, data: {
    jobId: request.jobId, frameIndex: request.frameIndex,
    rows: [{ id: setId, version: 1, label: '原版', width: 320, height: 240, pngBase64: 'AA==' }],
    missingRows: [{ id: candidateId, version: 3, label: '候选', reason: 'missing' }],
  } }));
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsalObservationControl: read } });
  const audit = { shotId, requested: { startFrame: 10, endFrame: 28 }, retainedFrames: [{ startFrame: 11, endFrame: 28 }],
    outsideSelection: [], missingFrames: [{ startFrame: 10, endFrame: 10 }], geometryLayerIds: [hand, prop], geometryIncomplete: false,
    supportUnchecked: [], pictureReview: 'not-inspected', soundReview: 'not-captured', soundClock: 'not-requested',
    findings: [], omittedFindings: 0, authoredNotes: [] };
  const submit = vi.fn(async (action: Parameters<Parameters<typeof RehearsalObservationControls>[0]['submit']>[0]) => {
    const requested = action.kind === 'observe' ? action.continuous?.audit : undefined;
    if (action.kind === 'observe' && action.shotId === adjacentId) return { ok: true as const, data: {
      revision: 4, status: 'completed', playbackAvailable: true, priorityFrames: [10],
      candidates: [{ id: setId, version: 1, label: '前镜原版', completedFrames: 12, totalFrames: 12, missing: [] }],
    } };
    return { ok: true as const, data: { revision: 4, status: 'completed', playbackAvailable: true, priorityFrames: [10],
      candidates: [{ id: setId, version: 1, label: '原版', completedFrames: 19, totalFrames: 19, missing: [], audit },
        { id: candidateId, version: 3, label: '候选', completedFrames: 19, totalFrames: 19, missing: [], audit: { ...audit,
          performanceReview: {
            eye: { input: requested?.eyeOcclusion, firstFrame: 10, lastFrame: 28, status: 'occluded', evidence: 'geometric-suspicion',
              checkDigest: 'a'.repeat(64), suspiciousRanges: [{ firstFrame: 11, lastFrame: 11, peakFrame: 11, peakTimeMs: 458, peakOverlapRatio: 0.5 }],
              peak: { frame: 11, timeMs: 458, overlapRatio: 0.5, adjacentFrames: [10, 12] },
              peakPictureFrames: [{ frame: 11, timeMs: 458 }, { frame: 10, timeMs: 417 }, { frame: 12, timeMs: 500 }], ignoredFrames: [10],
              checkedRanges: [{ firstFrame: 10, lastFrame: 27 }], unverifiedRanges: [{ firstFrame: 28, lastFrame: 28, reason: '复杂素材' }] },
            grip: { input: requested?.gripSlip, referenceVersion: 1, status: 'slip-detected', evidence: 'stage-world-grip-offset',
              checkDigest: 'b'.repeat(64), peak: { frame: 12, timeMs: 500, addedSlipPx: 20 }, peakNeighborFrames: [11, 12],
              verifiableRanges: [{ firstFrame: 12, lastFrame: 12 }],
              unverifiableRanges: [{ firstFrame: 10, lastFrame: 10, reason: '点不可用' }, { firstFrame: 11, lastFrame: 11, reason: '手不可用' }], slipFrames: [{ frame: 12, timeMs: 500, addedSlipPx: 20 }] },
          } } }] } };
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, { setId, shotId, revision: 4, session,
      candidates: [{ id: candidateId, version: 3, label: '候选' }], currentFrame: 10, frameCount: 60, output: { width: 320, height: 240 }, stageSize: { width: 640, height: 480 },
      adjacentShots: { previous: { id: adjacentId, label: '前镜', frameCount: 60 } },
      auditLayers: [{ id: hand, label: '手', grips: [palm] }, { id: prop, label: '袋', grips: [rim, { ...rim, id: crypto.randomUUID() }] }], submit, jumpToAudit: locate })));
    const labelControl = <T extends HTMLInputElement | HTMLSelectElement>(text: string, selector: string): T =>
      [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith(text))!.querySelector(selector)!;
    const select = async (text: string, value: string) => {
      const node = labelControl<HTMLSelectElement>(text, 'select');
      await act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
    };
    const fill = async (text: string, value: string) => {
      const node = labelControl<HTMLInputElement>(text, 'input');
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => { setValue.call(node, value); node.dispatchEvent(new Event('input', { bubbles: true })); });
    };
    await select('遮挡物', prop); await select('眼部角色', hand);
    await fill('眼框舞台', '100,200,40,20'); await fill('故意遮眼帧', '10');
    await select('手所在图层', hand); await select('道具图层', prop);
    if (drawn) {
      await select('手上标记', palm.id); await select('道具标记', rim.id);
      expect(host.textContent).not.toContain('手部件 ID');
      const labels = Array.from(labelControl<HTMLSelectElement>('道具标记', 'select').options).map(row => row.textContent);
      expect(labels).toEqual(['手动标点', '袋口 1', '袋口 2']);
      await select('道具图层', hand);
      expect(labelControl<HTMLSelectElement>('道具标记', 'select').value).toBe('');
      await select('道具图层', prop); await select('道具标记', rim.id);
    } else {
      await fill('手部件 ID', hand + ':whole-image'); await fill('道具部件 ID', prop + ':whole-image');
      await fill('手握点', '0.5,0.5'); await fill('道具握点', '0.5,0.5');
    }
    await fill('松手帧', '13'); await fill('故意偏移帧', '12');
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '取帧并查疑点')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    const action = submit.mock.calls[0]![0];
    expect(DesktopAutomationCommandSchema.safeParse({ name: 'rehearsal', session, action }).success).toBe(true);
    expect(action).toMatchObject({ continuous: { audit: { eyeOcclusion: { occluderLayerId: prop, subjectLayerId: hand,
      ignoredFrames: [10], eyeRegion: { x: 100, y: 200, width: 40, height: 20 } },
      gripSlip: { referenceId: setId, gripStartFrame: 10, releaseFrame: 13, intentionalOffsetFrames: [12],
        ...(drawn && { handPoint: { layerId: hand, markId: palm.id }, propPoint: { layerId: prop, markId: rim.id } }) } } } });
    expect(host.textContent).toContain('未查 F28–F28：复杂素材');
    const press = async (text: string) => act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === text)!.click());
    expect(host.textContent).not.toContain('查看未核握点 F10');
    await press('查看未核握点 F11');
    await press('查看 F11 对照');
    expect(host.querySelector('img[alt="原版 · F11"]')).not.toBeNull();
    await press('返回优先画格');
    await press('定位遮挡峰帧'); await press('回原版同帧'); await press('定位握持峰帧'); await press('回参考版同帧');
    expect([...host.querySelectorAll('button')].some(row => row.textContent === '选择 F10 留档对照')).toBe(false);
    expect(host.textContent).toContain('无可读取的对照画格');
    await press('定位 F12 邻帧');
    expect(host.textContent).toContain('像素是否挡眼仍未知');
    await press('选择 F12 留档对照');
    await press('查看 F12 对照');
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ operation: 'read-priority', frameIndex: 12, expectedRevision: 4 }));
    expect(host.querySelector('img[alt="原版 · F12"]')).not.toBeNull();
    expect(host.querySelector('img[alt="候选 · F12"]')).toBeNull();
    const image = host.querySelector<HTMLImageElement>('img[alt="原版 · F12"]')!;
    Object.defineProperties(image, { naturalWidth: { value: 320 }, naturalHeight: { value: 240 } });
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 320, height: 240,
      right: 320, bottom: 240, toJSON: () => ({}) });
    await act(async () => image.dispatchEvent(new Event('load', { bubbles: true })));
    await press('在 原版 图上标注眼框');
    await act(async () => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 20 })));
    await act(async () => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 40, clientY: 60 })));
    expect(labelControl<HTMLInputElement>('眼框舞台', 'input').value).toBe('20,40,60,80');
    expect(submit).toHaveBeenCalledTimes(1);
    await press('在 原版 图上标注手框');
    await act(async () => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 20 })));
    await act(async () => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 40, clientY: 60 })));
    expect(labelControl<HTMLInputElement>('眼框舞台', 'input').value).toBe('20,40,60,80');
    await press('返回优先画格');
    expect(host.querySelector('img')).toBeNull();
    expect([...host.querySelectorAll('button')].some(row => row.textContent === '返回优先画格')).toBe(false);
    await press('取帧并查疑点');
    expect(submit.mock.calls.at(-1)?.[0]).toMatchObject({ continuous: { audit: {
      eyeOcclusion: { regionKind: 'hand', eyeRegion: { x: 20, y: 40, width: 60, height: 80 } },
    } } });
    await press('查看前镜原版');
    expect(submit.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'observe', shotId: adjacentId });
    expect(host.querySelector('img')).toBeNull();
    expect([...host.querySelectorAll('button')].some(row => row.textContent?.includes('图上标注眼框'))).toBe(false);
    expect(labelControl<HTMLInputElement>('眼框舞台', 'input').value).toBe('20,40,60,80');
    expect(locate.mock.calls.map(call => [call[1].timeMs, call[3], call[4]])).toEqual([
      [458, candidateId, 3], [458, setId, 1], [500, candidateId, 3], [500, setId, 1], [500, candidateId, 3],
    ]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});


it('checks a director box on the chosen layer and ignores one peak only in the current readout', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const base = buildProject();
  const sequenceId = crypto.randomUUID(), second = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [crypto.randomUUID(), second].map(id =>
      ({ id, shotId: base.shots[0]!.id, sourceInMs: 0, sourceOutMs: 1000 })) }] });
  const mark = { id: crypto.randomUUID(), tool: 'box' as const, timeMs: 0, text: '右眼', camera: true,
    occurrence: { sequenceId, occurrenceId: second },
    points: [{ x: 79, y: 59 }, { x: 30, y: 24 }] };
  const shot = { ...project.shots[0]!, layers: [project.shots[0]!.layers[2]!], reviewMarks: [
    mark, { ...mark, id: crypto.randomUUID(), tool: 'arrow' as const },
    { ...mark, id: crypto.randomUUID(), occurrence: { sequenceId: crypto.randomUUID(), occurrenceId: crypto.randomUUID() } },
  ] };
  const original = structuredClone(shot);
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: 1 };
  const focusRegion = { x: 30, y: 24, width: 49, height: 35 };
  const frameSamples = Array.from({ length: 16 }, (_, i) => {
    const loss = i === 2 ? 1 : i === 1 ? 0.5 : 0;
    return { shotTimeMs: frameTimeMs(i), status: 'measured',
      visibilityBreakdown: { scope: 'in-stage-alpha-only', fullContourVisibleFraction: null,
        maskLossFraction: 0, foregroundLossFraction: 0.04 },
      focusVisibility: i === 0 ? { targetAlpha: 0, foregroundLossFraction: null, maskLossFraction: null, visibleFraction: null }
        : { targetAlpha: 510, foregroundLossFraction: loss, maskLossFraction: 0, visibleFraction: 1 - loss } };
  });
  let wrongRegion = false;
  preload.invoke.mockReset();
  preload.invoke.mockImplementation(async (_channel, request) => ({ ok: true, data: {
    jobId: request.jobId, revision: 4, kind: 'silhouette-observation', status: 'completed',
    mediaFreshness: 'verified-current', tipLayerId: IDS.layerChar, measuredSamples: 16, frameSamples,
    focusRegion: wrongRegion ? { ...focusRegion, x: 0 } : focusRegion,
  } }));
  try {
    const seek = vi.fn();
    await act(async () => root.render(createElement(SilhouetteObservationControls, {
      project, shot, revision: 4, session, currentTimeMs: 0, blocked: false, onSeek: seek,
    })));
    const choose = (field: HTMLSelectElement, value: string) => act(() => {
      field.value = value; field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label);
    const press = (label: string) => act(async () => button(label)!.click());
    await choose(host.querySelector('select')!, IDS.layerChar);
    const box = host.querySelector<HTMLSelectElement>('select[aria-label="关注范围"]')!;
    expect(box.options).toHaveLength(2);
    expect(box.options[1]?.textContent).toContain('右眼');
    expect(box.options[1]?.textContent).toContain('出场 2');
    await choose(box, mark.id);
    await press('测量图层遮挡');
    expect(preload.invoke.mock.calls.at(-1)?.[1].silhouetteProbe).toEqual({
      tipLayerId: IDS.layerChar, includeVisibilityBreakdown: true, focusRegion,
    });
    expect(host.textContent).toContain('框内没有目标');
    expect(host.textContent).toContain('框内前景最多 F2 · 100.0%');
    await press('对照整层');
    expect(host.textContent).toContain('前景合计 4.0%');
    await press('本次忽略 F2');
    expect(host.textContent).toContain('框内前景最多 F1 · 50.0%');
    expect(preload.invoke).toHaveBeenCalledTimes(1);
    await press('恢复 F2');
    await press('F2');
    expect(seek).toHaveBeenCalledWith(frameTimeMs(2));
    await press('本次忽略 F2');
    await press('测量图层遮挡');
    expect(button('本次忽略 F2')).toBeDefined();
    wrongRegion = true;
    await press('F2');
    expect(seek).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('框内前景最多');
    expect(shot).toEqual(original);
  } finally {
    await act(() => root.unmount());
    host.remove(); vi.unstubAllGlobals();
  }
});

it('measures external foreground for a whole character and seeks only verified native frames', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const project = buildProject(), shot = { ...project.shots[0]!, layers: [project.shots[0]!.layers[2]!] };
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: 1 };
  const seek = vi.fn();
  const frameSamples = Array.from({ length: 16 }, (_, i) => ({ shotTimeMs: frameTimeMs(i),
    ...(i === 3 ? { status: 'unknown' } : { status: 'measured', visibleAlphaFraction: 0.75,
      visibilityBreakdown: { scope: i === 5 ? 'in-stage-alpha-only' : 'full-contour-alpha',
        fullContourVisibleFraction: i === 5 ? null : 0.6, outOfStageLossFraction: i === 5 ? undefined : 0.2,
        maskLossFraction: 0, foregroundLossFraction: i === 5 ? 0.25 : 0.2 } }) }));
  let changed = false, visibilityEpoch = 0;
  preload.invoke.mockReset();
  preload.invoke.mockImplementation(async (_channel, request) => ({ ok: true, data: {
    jobId: request.jobId, revision: 4, kind: 'silhouette-observation', status: 'partial',
    contourScope: 'composited-character-layer',
    mediaFreshness: changed ? 'unverified-current' : request.operation === 'status-silhouette' ? 'verified-current' : 'frozen-only',
    measuredSamples: 15, frameSamples, peakForegroundAmongMeasuredSamples: { shotTimeMs: 0, foregroundLossFraction: 0.2 },
  } }));
  try {
    await act(async () => root.render(createElement(SilhouetteObservationControls, {
      project, shot, revision: 4, session, currentTimeMs: 0, blocked: false, onSeek: seek,
      getVisibilityEpoch: () => visibilityEpoch,
    })));
    const [target] = host.querySelectorAll('select');
    expect(host.textContent).toContain('图层遮挡');
    await act(async () => {
      target!.value = IDS.layerChar; target!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.querySelectorAll('select')).toHaveLength(1);
    const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label);
    await act(async () => button('测量图层遮挡')!.click());
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL,
      expect.objectContaining({ operation: 'start-silhouette', session, expectedRevision: 4, shotId: shot.id,
        samples: { kind: 'silhouette-window', startFrame: 0, endFrame: 15 },
        silhouetteProbe: { tipLayerId: IDS.layerChar, includeVisibilityBreakdown: true } }));
    expect(host.textContent).not.toContain('前景遮挡峰值');
    expect(button('F1')).toBeUndefined();
    await act(async () => button('核对当前轮廓证据')!.click());
    expect(host.textContent).toContain('前景遮挡峰值：F0 · 20.0%');
    expect(host.textContent).toContain('合成后整层可见 60.0%');
    expect(host.textContent).toContain('画内可见 75.0%');
    expect(button('F3')).toBeUndefined();
    await act(async () => button('F1')!.click());
    expect(seek).toHaveBeenCalledWith(frameTimeMs(1));
    await act(async () => { button('F2')!.click(); visibilityEpoch += 2; });
    expect(seek).toHaveBeenCalledTimes(1);
    changed = true;
    await act(async () => button('F2')!.click());
    expect(seek).toHaveBeenCalledTimes(1);
    expect(button('F1')).toBeUndefined();
    expect(host.textContent).not.toContain('前景遮挡峰值');
    await act(async () => root.render(createElement(SilhouetteObservationControls, {
      key: 'short', project, shot: { ...shot, durationMs: 542 }, revision: 5, session, currentTimeMs: 0, blocked: false,
    })));
    expect(host.querySelectorAll<HTMLInputElement>('input[type=number]')[1]?.value).toBe('12');
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it('asks Main for the native silhouette window by exact Parts and shows the missing F120 without inferring contribution', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const base = buildProject(), ids = [crypto.randomUUID(), crypto.randomUUID()];
  const actor = base.shots[0]!.layers[2]!;
  const project = ProjectSchema.parse({ ...base, characters: [{
    id: IDS.character, name: '角色', mode: 'adaptive-parts', defaultVoiceProfileId: IDS.voiceProfile,
    defaultScale: 1, defaultFlipX: false,
    parts: ids.map((partId, index) => ({ partId, displayName: index ? '指尖' : '躯干',
      source: { kind: 'source-instance', sourceId: partId, sourcePoseFrame: 0, effectiveFrame: 0 },
      assetId: IDS.assetChar, imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 300, ty: 0 },
      staticAdjustment: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 }, drawOrder: index, visible: true })),
  }], shots: [{ ...base.shots[0], durationMs: 6000, backgroundLayerId: null, timelineEvents: [],
    layers: [{ ...actor, source: { kind: 'character', characterId: IDS.character } }] }] });
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: 1 };
  const frameSamples = Array.from({ length: 15 }, (_, i) => ({ shotTimeMs: frameTimeMs(114 + i),
    ...(i === 6 ? { status: 'unknown' } : { status: 'measured', protrusionPx: 2, visibleAlphaFraction: null }) }));
  preload.invoke.mockReset();
  preload.invoke.mockImplementation(async (_channel, request) => ({ ok: true, data: {
    jobId: request.jobId, revision: 4, kind: 'silhouette-observation', status: 'partial',
    mediaFreshness: request.operation === 'status-silhouette' ? 'verified-current' : 'frozen-only',
    measuredSamples: 14, frameSamples, peakAmongMeasuredSamples: { shotTimeMs: frameTimeMs(114), protrusionPx: 2 },
  } }));
  try {
    await act(async () => root.render(createElement(SilhouetteObservationControls, {
      project, shot: project.shots[0]!, revision: 4, session, currentTimeMs: frameTimeMs(114), blocked: false,
    })));
    const [instance, tip, torso] = host.querySelectorAll('select');
    const choose = (select: HTMLSelectElement, value: string) => act(async () => {
      select.value = value; select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(host.textContent).toContain('原生部件轮廓');
    const measure = [...host.querySelectorAll('button')].find(button => button.textContent === '测量原生轮廓')!;
    expect(measure.disabled).toBe(true);
    await choose(instance!, actor.id);
    await choose(tip!, ids[1]!);
    expect([...torso!.options].map(option => option.value)).toEqual([ids[0]]);
    await choose(torso!, ids[0]!);
    const fields = host.querySelectorAll<HTMLInputElement>('input[type=number]');
    expect([fields[0]?.value, fields[1]?.value]).toEqual(['114', '129']);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(fields[1], '128');
      fields[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => measure.click());
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL,
      expect.objectContaining({ operation: 'start-silhouette', session, expectedRevision: 4, shotId: project.shots[0]!.id,
        samples: { kind: 'silhouette-window', startFrame: 114, endFrame: 128 },
        silhouetteProbe: { tipLayerId: actor.id, torsoLayerId: actor.id, tipPartId: ids[1], torsoPartIds: [ids[0]],
          includeProtrusion: true, includeVisibilityBreakdown: true } }));
    expect(host.textContent).not.toContain('已测帧峰值');
    const verify = [...host.querySelectorAll('button')].find(button => button.textContent === '核对当前轮廓证据')!;
    await act(async () => verify.click());
    expect(host.textContent).toContain('14/15 帧');
    expect(host.textContent).toContain('F120：未知／未查');
    expect(host.textContent).toContain('F114 · 2.00 px');
    expect(host.textContent).toContain('部件可见贡献未知');
    expect(host.textContent).toContain('未知帧不桥接');
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it('does not offer a fresh read of an old target or obsolete comparison lanes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockImplementation(async action => ({
    ok: true, data: { revision: 4, status: 'completed', playbackAvailable: false,
      priorityFrames: action.continuous?.priorityFrames, priorityFramesReady: true,
      candidates: action.candidateIds.map(id => ({ id, label: id === setId ? '原版' : '候选 A', version: 1,
        completedFrames: 120, totalFrames: 120, missing: [] })) },
  }));
  const click = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, label: '候选 A', version: 1 }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, submit,
      editorialObservation: { id: sequenceId, label: '出镜', frameCount: 120, fps: 24,
        reviewOccurrences: [{ id: occurrenceId, label: '第二次出镜', first: 72, last: 119 }] },
    })));
    const target = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('目标序列帧'))!.querySelector('input')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const setTarget = (value: string) => act(async () => { setter.call(target, value); target.dispatchEvent(new Event('input', { bubbles: true })); });
    await setTarget('89');
    await act(async () => click('连看 5 秒')!.click());
    expect(click('查看 F89 对照')).toBeDefined();
    preload.invoke.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE', message: '旧目标读失败' });
    await act(async () => click('查看 F89 对照')!.click());
    expect(host.textContent).toContain('旧目标读失败');
    await setTarget('100');
    expect(click('查看 F89 对照')).toBeUndefined();
    expect(host.textContent).not.toContain('旧目标读失败');
    await setTarget('89');
    expect(host.textContent).not.toContain('旧目标读失败');
    expect(click('查看 F89 对照')).toBeDefined();
    const candidate = [...host.querySelectorAll('label')].find(label => label.textContent === '候选 A' && label.querySelector('input[type=checkbox]'))!.querySelector('input')!;
    await act(async () => candidate.click());
    expect(click('查看 F89 对照')).toBeUndefined();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it('pins a direct editorial hand or eye marker to its clicked lane, frame and current observation job', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const [setId, shotId, a, b, actor, prop, sequence, occurrence] = Array.from({ length: 8 }, () => crypto.randomUUID()) as string[];
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  let bVersion = 7;
  const lanes = () => [{ id: setId!, label: '原版', version: 1 }, { id: a!, label: '候选 A', version: 3 }, { id: b!, label: '候选 B', version: bVersion }];
  const submit = vi.fn<Parameters<typeof RehearsalObservationControls>[0]['submit']>().mockImplementation(async action => ({
    ok: true, data: { jobId: action.jobId, revision: 4, status: 'completed', playbackAvailable: false,
      priorityFrames: action.continuous?.priorityFrames, priorityFramesReady: true,
      candidates: lanes().filter(row => action.candidateIds.includes(row.id)).map(row => ({ ...row, completedFrames: 120, totalFrames: 120, missing: [] })) },
  }));
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsalObservationControl: vi.fn(async (request: { jobId: string; frameIndex: number }) => ({
    ok: true, data: { jobId: request.jobId, frameIndex: request.frameIndex,
      rows: lanes().map(row => ({ ...row, width: 320, height: 240, pngBase64: 'AA==' })) },
  })) } });
  const render = () => act(async () => root.render(createElement(RehearsalObservationControls, {
    setId: setId!, shotId: shotId!, revision: 4, session, candidates: lanes().slice(1),
    currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, stageSize: { width: 640, height: 480 },
    editorialObservation: { id: sequence!, label: '作品', frameCount: 120, fps: 24,
      reviewOccurrences: [{ id: occurrence!, label: '第二次出镜', first: 72, last: 119 }] },
    auditLayers: [{ id: actor!, label: '角色' }, { id: prop!, label: '道具' }], submit,
  })));
  const button = (text: string) => [...host.querySelectorAll('button')].find(row => row.textContent === text)!;
  const press = (text: string) => act(async () => button(text).click());
  const control = (text: string, selector: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!.querySelector(selector)!;
  const select = (text: string, value: string) => act(async () => {
    const node = control(text, 'select') as HTMLSelectElement;
    node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const fill = (text: string, value: string) => act(async () => {
    const node = control(text, 'input') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
  async function mark(lane: string, kind: '手' | '眼') {
    await press('查看 F89 对照');
    const image = host.querySelector<HTMLImageElement>('img[alt="' + lane + ' · F89"]')!;
    Object.defineProperties(image, { naturalWidth: { value: 320 }, naturalHeight: { value: 240 } });
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 320, height: 240,
      right: 320, bottom: 240, toJSON: () => ({}) });
    await act(async () => image.dispatchEvent(new Event('load', { bubbles: true })));
    await press('在 ' + lane + ' 图上标注' + kind + '框');
    await act(async () => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 20 })));
    await act(async () => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 40, clientY: 60 })));
  }
  try {
    await render();
    await fill('目标序列帧', '89');
    await select('遮挡物', prop!); await select('眼部角色', actor!);
    await press('连看 5 秒');
    await mark('候选 B', '手');
    const check = '查所选出镜眼框与真实画格';
    expect(button(check).disabled).toBe(false);
    await press(check);
    const action = submit.mock.calls.at(-1)![0];
    expect(DesktopAutomationCommandSchema.safeParse({ name: 'rehearsal', session, action }).success).toBe(true);
    expect(action).toMatchObject({ candidateVersions: lanes().map(({ id, version }) => ({ id, version })),
      continuous: { priorityFrames: [89], audit: { eyeOcclusion: { regionKind: 'hand' },
        pictureComparison: { referenceId: setId, candidateId: b, region: { x: 10, y: 20, width: 30, height: 40 } } } } });
    expect(button(check).disabled).toBe(true); // new job, same frame
    await mark('候选 B', '眼');
    expect(button(check).disabled).toBe(false);
    bVersion++;
    await render();
    expect(button(check).disabled).toBe(true);
    bVersion--;
    await render();
    expect(button(check).disabled).toBe(true); // A→B→A does not resurrect
    await press('连看 5 秒'); await mark('原版', '眼');
    expect(button(check).disabled).toBe(true); // original is not candidate A
    await select('与原版逐帧比像素', a!);
    expect(button(check).disabled).toBe(false);
    await fill('目标序列帧', '90'); await fill('目标序列帧', '89');
    expect(button(check).disabled).toBe(true);
    await fill('眼框舞台', '20,40,60,82'); // manually enter an explicit shared ROI
    expect(button(check).disabled).toBe(false);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it('retains independent short and full replay after completion and revokes an opened short viewer when the sound choice changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', preload.api);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const cueId = crypto.randomUUID(), clipId = crypto.randomUUID(), otherClipId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn(async () => ({ ok: true as const, data: { revision: 4, status: 'completed', playbackAvailable: true, priorityFrames: [89],
    priorityFramesReady: true, prefixPlaybackFrames: Array.from({ length: 12 }, (_, i) => i + 86),
    beatPreview: { status: 'available', startFrame: 86, endFrame: 97 },
    progress: { basis: 'main-admission-to-verified-artifacts', clientPresentation: 'not-observed-by-main',
      targetReadableMs: 900, openingPicturesReadableMs: 1500, openingSoundReadyMs: 2000, fullReadyMs: 6000,
      queuedMs: 50, pictureFreezeMs: 120, pictureCaptureMs: 300, pictureVerifyMs: 30, publicationMs: 10,
      sourceSelectionMs: 8, pictureStages: [
        { candidateId: setId, stage: 'target', requestedFrames: 1, keyFramesChecked: 1, proofMs: 3, freezeMs: 30, captureMs: 40, verifyMs: 5 },
        { candidateId, stage: 'prefix', requestedFrames: 11, keyFramesChecked: 11, proofMs: 16 },
      ],
      soundtrackStages: [{ candidateId: setId, stage: 'opening', outcome: 'reused', sourceVerifyMs: 15 },
        { candidateId: setId, stage: 'full', outcome: 'mixed', preparationMs: 25, sourcePreparationMs: 27, mixMs: 200, pcmVerifyMs: 3, filePublishMs: 1 }],
      lanes: [{ candidateId: setId, targetPngReadableMs: 500, openingSoundReadyMs: 1700, openingSound: 'verified-waveform' },
        { candidateId, targetPngReadableMs: 900, openingSoundReadyMs: 2000, openingSound: 'explicit-silent' }] },
    candidates: [{ id: setId, version: 1, label: '原版', completedFrames: 120, totalFrames: 120, missing: [] },
      { id: candidateId, version: 1, label: '候选 A', completedFrames: 120, totalFrames: 120, missing: [] }] } }));
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent === label);
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 4, session, candidates: [{ id: candidateId, version: 1, label: '候选 A' }],
      soundChecks: [{ cueId, clipId, label: '甲' }, { cueId, clipId: otherClipId, label: '乙' }],
      currentFrame: 89, frameCount: 120, projectWindow: { first: 0, after: 120, total: 120, fps: 24 },
      output: { width: 640, height: 360 }, submit,
    })));
    const choice = host.querySelector<HTMLSelectElement>('select[aria-label="关联拟音"]')!;
    await act(async () => { choice.value = cueId + ':' + clipId; choice.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('先看当前拍附近')!.click());
    expect(host.textContent).toContain('目标 PNG 齐 900 ms · 节拍画格齐 1500 ms · 各版节拍同期声准备 2000 ms');
    expect(host.textContent).toContain('候选 A · 目标 PNG 900 ms · 明确静音 2000 ms');
    expect(host.textContent).toContain('排队 50 ms');
    expect(host.textContent).toContain('受理前候选匹配：8 ms');
    expect(host.textContent).toContain('原版 · 目标画格 · 请求 1 格、检查 1 格画面键');
    expect(host.textContent).toContain('候选 A · 邻帧与短窗 · 请求 11 格、检查 11 格画面键');
    expect(host.textContent).toContain('复用证明 3 ms · 冻结 30 ms · 捕获/写盘 40 ms · 画格核验 5 ms');
    expect(host.textContent).toContain('原版 · 短片 · 复用同期声');
    expect(host.textContent).toContain('源字节核验 15 ms');
    expect(host.textContent).toContain('原版 · 整段 · 重新混音');
    expect(host.textContent).toContain('混音 200 ms');
    expect(host.textContent).toContain('不等于实际显示或导演听感');
    expect(button('播放对照')).toBeDefined();
    preload.invoke.mockResolvedValue({ ok: true, data: {} });
    await act(async () => button('重看节拍短片')!.click());
    const opened = vi.mocked(preload.invoke).mock.calls.at(-1)![1];
    expect(opened).toMatchObject({ operation: 'open-target-preview' });
    await act(async () => { choice.value = cueId + ':' + otherClipId; choice.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(button('重看节拍短片')).toBeUndefined();
    expect(button('播放对照')).toBeDefined();
    expect(preload.invoke).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_OBSERVATION_CONTROL,
      { operation: 'invalidate-target-preview', jobId: opened.jobId, session, expectedRevision: 4 });
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
