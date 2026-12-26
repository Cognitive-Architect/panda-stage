// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RehearsalObservationControls } from '../../src/renderer/shell/RehearsalObservationControls';
import { RehearsalAuditReportSchema } from '../../src/shared/rehearsal-observation-audit';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';

it('submits explicit independent selected bones and locates both retained peak endpoints using the candidate version', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID(), shotId = crypto.randomUUID(), layerId = crypto.randomUUID(), boneId = crypto.randomUUID();
  const secondBone = crypto.randomUUID(), candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const jumpToAudit = vi.fn<NonNullable<Parameters<typeof RehearsalObservationControls>[0]['jumpToAudit']>>();
  const peak = { before: { frame: 20, timeMs: 833, x: 0, y: 0 },
    after: { frame: 21, timeMs: 875, x: 20, y: 0 }, distance: 20 };
  const audit = RehearsalAuditReportSchema.parse({
    shotId, requested: { startFrame: 20, endFrame: 38 }, outsideSelection: [], retainedFrames: [{ startFrame: 20, endFrame: 38 }],
    missingFrames: [], geometryLayerIds: [layerId], geometryIncomplete: false, supportUnchecked: [],
    pictureReview: 'not-inspected', soundReview: 'not-captured', soundClock: 'not-requested', findings: [], omittedFindings: 0, authoredNotes: [],
    jointContinuityEvidence: [{ ruleId: 'test', layerId, boneId, startFrame: 20, endFrame: 38,
      maxStepPx: 8, basis: 'adjacent-stage-world-bone-origin', checked: [peak], unchecked: [], peak }],
  });
  const submit = vi.fn(async (action: unknown) => {
    // Real input schema remains the shared GUI and automation contract.
    DesktopAutomationCommandSchema.parse({ name: 'rehearsal', session, action });
    return { ok: true as const, data: { revision: 5, status: 'completed', playbackAvailable: true,
      candidates: [{ id: candidateId, version: 3, label: '候选', completedFrames: 19, totalFrames: 19, missing: [], audit }] } };
  });
  try {
    await act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision: 5, session, candidates: [{ id: candidateId, label: '候选' }], currentFrame: 20,
      frameCount: 72, output: { width: 320, height: 240 }, followTargets: [{ layerId, boneId }, { layerId, boneId: secondBone }], submit, jumpToAudit,
    })));
    const select = [...host.querySelectorAll('label')].find(label => label.textContent?.startsWith('本段审查骨点'))!.querySelector('select')!;
    await act(async () => {
      select.value = layerId + ':' + boneId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const checkbox = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.includes(label))!.querySelector('input')!;
    await act(async () => checkbox('按相邻帧查骨点位移').click());
    await act(async () => checkbox('同时检查另一跟拍骨点').click());
    await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '取帧并查疑点')!.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      continuous: expect.objectContaining({ audit: { jointContinuity: [boneId, secondBone].map(boneId =>
        ({ layerId, boneId, startFrame: 20, endFrame: 38, maxStepPx: 8 })) } }),
    }));
    expect(host.textContent).toContain('非像素／动作意图判定');
    for (const point of [peak.before, peak.after]) {
      const endpoint = [...host.querySelectorAll('button')].find(button => button.textContent === '定位 F' + point.frame + ' 骨点')!;
      await act(async () => endpoint.click());
      expect(jumpToAudit).toHaveBeenLastCalledWith(shotId, { timeMs: point.timeMs, layerIds: [layerId], boneId }, 5, candidateId, 3);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
