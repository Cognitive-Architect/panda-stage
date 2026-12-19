// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RehearsalObservationControls } from '../../src/renderer/shell/RehearsalObservationControls';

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
      continuous: { startFrame: 20, endFrame: 38 },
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
  const jumpToAudit = vi.fn();
  const location = { timeMs: 1333, layerIds: [layerId] };
  const audit = {
    shotId, requested: { startFrame: 20, endFrame: 38 }, outsideSelection: [{ startFrame: 39, endFrame: 70 }],
    retainedFrames: [{ startFrame: 20, endFrame: 38 }], missingFrames: [], geometryLayerIds: [layerId],
    geometryIncomplete: false, supportUnchecked: [], pictureReview: 'not-inspected', soundReview: 'not-captured',
    soundClock: 'not-requested', findings: [{
      code: 'off-canvas', evidence: 'geometry', frame: 32, ...location, message: 'not necessarily a visible fault', firstCertainInRange: true,
    }], omittedFindings: 0, authoredNotes: [],
  };
  const submit = vi.fn(async () => ({
    ok: true as const, data: { revision: 5, status: 'completed', playbackAvailable: true,
      candidates: [{ id: setId, label: '原版', completedFrames: 19, totalFrames: 19, missing: [], audit },
        { id: candidateId, label: '候选', completedFrames: 19, totalFrames: 19, missing: [], audit }] },
  }));
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 5, session, candidates: [{ id: candidateId, label: '候选' }], currentFrame: 20,
      frameCount: 72, output: { width: 320, height: 240 }, followTargets: [{ layerId, boneId }], submit, jumpToAudit,
    })));
    const select = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('本段固定骨点'))!.querySelector('select')!;
    await act(async () => {
      select.value = layerId + ':' + boneId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '取帧并查疑点')!;
    await act(async () => button.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({ audit: { fixedSupport: { layerId, boneId, startFrame: 20, endFrame: 38 } } }),
    }));
    expect(host.textContent).toContain('成像、遮挡和听感未自动检查');
    expect(host.textContent).toContain('窗口以外未查：F39–F70');
    const jumps = [...host.querySelectorAll('button')].filter(row => row.textContent === '回跳');
    expect(jumps).toHaveLength(2);
    await act(async () => jumps[0]!.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(1, shotId, expect.objectContaining(location), 5, setId);
    await act(async () => jumps[1]!.click());
    expect(jumpToAudit).toHaveBeenNthCalledWith(2, shotId, expect.objectContaining(location), 5, candidateId);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
