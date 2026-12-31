// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ExportQueueDialog } from '../../src/renderer/shell/ExportQueueDialog';
import { selectDeliveryImpactOccurrence, type ImpactReworkEntry } from '../../src/renderer/shell/ImpactReworkControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { impactShotDigest, resolveImpactOccurrence } from '../../src/domain/services/ImpactReworkService';
import { ProjectSchema } from '../../src/domain/models/project';
import { impactReworkFixture, SECOND } from '../helpers/impactReworkFixture';

it('uses the review playhead to query frozen delivery evidence and opens the specific retained rehearsal', async () => {
  const ids = { projectId: crypto.randomUUID(), jobId: crypto.randomUUID(), shotId: crypto.randomUUID(), draftId: crypto.randomUUID() };
  const openDraft = vi.fn();
  const openImpact = vi.fn<(entry: ImpactReworkEntry) => boolean>(() => true);
  const occurrenceId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID();
  const capturedAt = '2026-12-25T00:00:00.000Z';
  const outgoingId = crypto.randomUUID();
  let transition = false, missingSelected = false;
  const send = vi.fn(async (action: { kind: string }) => action.kind === 'list' ? {
    ok: true, data: { offset: 0, total: 1, items: [{
      jobId: ids.jobId, projectId: ids.projectId, projectName: '试片', state: 'completed', canReview: true, revision: 8, capturedAt,
      outputPath: '/render/a.mp4', format: 'mp4', media: { video: 'h264', audio: 'aac', durationMs: 1200, fps: 24, width: 640, height: 360, warnings: [] },
      stats: { elapsedMs: 100, renderedFrames: 3, encoderInputFrames: 3, encodedReuseFrames: 21, route: 'segments',
        shotDrawCounts: [{ shotId: ids.shotId, shotName: '冻结片尾', paintedFrames: 3 }, { shotId: outgoingId, shotName: '冻结开场', paintedFrames: 0 }] },
    }] },
  } : {
    ok: true, data: { status: 'frozen', jobId: ids.jobId, sequenceName: '旧剪辑', revision: 8, capturedAt, projectId: ids.projectId, frameIndex: 12, sequenceId, sequenceTimeMs: 4500, outputTimeMs: 500,
      picture: [...(transition ? [{ shotId: ids.shotId, occurrenceId: outgoingId, contentSha256: '7'.repeat(64), startMs: 3000, endMs: 4600,
        sourceInMs: 0, sourceOutMs: 1600, reverse: false, shotName: '前次出镜', sourceTimeMs: 1500, index: 0, role: 'outgoing', rate: 1 }] : []),
        ...(!missingSelected ? [{ shotId: ids.shotId, occurrenceId, contentSha256: '6'.repeat(64), startMs: 4000, endMs: 5000, sourceInMs: 0, sourceOutMs: 2000, reverse: false, shotName: '片尾', sourceTimeMs: 500, index: 1,
          role: transition ? 'incoming' : 'single', rate: 2, selectionReason: '晚 1 拍', rehearsalDraftId: ids.draftId,
          librarySources: [{ kind: 'still', layerId: crypto.randomUUID(), layerName: '灯笼', assetId: crypto.randomUUID(), sourceBasename: 'night.fla',
            symbolName: '夜市/灯', sourceSha256: 'e'.repeat(64), selectedFrameIndex: 4 }], omittedLibrarySources: 1 }] : [])],
      reviewRangeCoverage: { wholeFilm: 'not-certified', evidence: 'director-declared-with-media-probe', expectedFrames: 24, recordedFrames: 24,
        recordVersion: 0, rangeTotal: 0, rangeOffset: 0, fps: 24, ranges: [], occurrences: [{ occurrenceId, shotId: ids.shotId, shotName: '片尾', index: 1,
          expected: [{ startFrame: 12, endFrame: 13 }], media: { picture: 'probed', sound: 'probed', pictureUnavailable: [], soundUnavailable: [] },
          unchecked: { picture: [{ startFrame: 12, endFrame: 13 }], sound: [], subtitles: [], cuts: [] } }] },
      audioEvidence: 'stream-present', sound: [{ id: crypto.randomUUID(), assetId: crypto.randomUUID(), assetSha256: 'a'.repeat(64),
        name: '前镜配音', role: 'dialogue', startMs: 4400, endMs: 4700, offsetMs: 150, sourceTimeMs: 250, rate: 1, reverse: false,
        volume: 1, gain: 1, origin: { kind: 'occurrence', shotId: ids.shotId, occurrenceId: crypto.randomUUID(),
          clipId: crypto.randomUUID(), index: 0, shotName: '冻结前镜', selectionReason: '只保留前镜尾音', reasonScope: 'occurrence' } }], omittedSounds: 0 },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { exportPreparation: { queue: send } });
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(row => row.getAttribute('aria-label') === label || row.textContent === label)!;
    expect(button).toBeDefined();
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(createElement(ExportQueueDialog, {
      onClose: () => undefined, currentProjectId: ids.projectId, openDraft, openImpact,
    })));
    expect(host.textContent).toContain('冻结片尾 · 绘制 3 次');
    expect(host.textContent).toContain('冻结开场 · 绘制 0 次');
    expect(host.textContent).toContain('零次绘制不单独证明编码片段复用');
    await click('检查与交付');
    const time = host.querySelector<HTMLInputElement>('[aria-label="画格秒数"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(time, '0.5');
      time.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('查这一刻的来源');
    expect(send).toHaveBeenLastCalledWith({ kind: 'provenance', jobId: ids.jobId, timeMs: 500 });
    expect(host.querySelector('[aria-label="交付来源"]')?.textContent).toContain('出镜 2 · 片尾');
    expect(host.querySelector('[aria-label="交付来源"]')?.textContent).toContain('晚 1 拍');
    expect(host.querySelector('[aria-label="交付来源"]')?.textContent).toContain('出镜 1 · 冻结前镜 · 选用说明：只保留前镜尾音');
    expect(host.textContent).toContain('night.fla / 夜市/灯');
    expect(host.textContent).toContain('不代表这帧像素一定可见');
    expect(host.textContent).toContain('原件第 5 帧');
    expect(host.textContent).toContain('另有 1 条记录未留档');
    await click('打开关联排练');
    expect(openDraft).toHaveBeenCalledWith({ projectId: ids.projectId, shotId: ids.shotId, draftId: ids.draftId });
    await click('返工这次出镜');
    expect(openImpact).toHaveBeenCalledWith({ locator: { projectId: ids.projectId, sequenceId, occurrenceId, shotId: ids.shotId,
      takeId: undefined, contentSha256: '6'.repeat(64), sequenceTimeMs: 4500, sourceTimeMs: 500, startMs: 4000, endMs: 5000, sourceInMs: 0,
      sourceOutMs: 2000, rate: 2, reverse: false }, jobId: ids.jobId, outputTimeMs: 500, sounds: [] });
    // A review interval in an overlap identifies the repeated incoming
    // occurrence, not the first picture in the returned transition trace.
    transition = true;
    await click('查看未核范围');
    await click('第 13–13 帧');
    await click('返工选中出镜');
    expect(send).toHaveBeenLastCalledWith({ kind: 'provenance', jobId: ids.jobId, timeMs: 500 });
    expect(openImpact).toHaveBeenCalledTimes(2);
    expect(openImpact.mock.lastCall?.[0].locator).toMatchObject({ occurrenceId, sourceTimeMs: 500, contentSha256: '6'.repeat(64) });
    missingSelected = true;
    await click('返工选中出镜');
    expect(openImpact).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('该出镜的返工定位已变化');
    // A fresh frozen lookup is insufficient if the live editor rejects the
    // selected occurrence (e.g. its current trim changed while reviewing).
    missingSelected = false;
    openImpact.mockReturnValueOnce(false);
    await click('返工选中出镜');
    expect(openImpact).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain('该出镜的返工定位已变化');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});


it('validates the live occurrence before selecting its Shot, even when the old Shot still exists', () => {
  const { project, locator } = impactReworkFixture();
  const frozen = { ...locator, contentSha256: impactShotDigest(resolveImpactOccurrence(project, locator).span.shot) };
  const opening = project.shots.find(shot => shot.id !== locator.shotId)!;
  try {
    editorProjectStore.open('D:/delivery-impact-review.pandastage', project);
    const instance = editorProjectStore.getProjectInstanceId()!;
    shotStore.select(opening.id);
    expect(selectDeliveryImpactOccurrence(frozen, instance)).toBe(instance);
    expect(shotStore.getCurrentShotId()).toBe(locator.shotId);
    // Same session, same Shot, same occurrence ID: retimed span refuses.
    const retimed = ProjectSchema.parse({ ...project, editorialSequences: project.editorialSequences!.map(sequence => ({ ...sequence,
      occurrences: sequence.occurrences.map(row => row.id === SECOND ? { ...row, sourceOutMs: 7600 } : row),
    })) });
    editorProjectStore.updateProject(retimed, '改时');
    shotStore.select(opening.id);
    const afterRetime = editorProjectStore.getSnapshot();
    expect(selectDeliveryImpactOccurrence(frozen, instance)).toBeUndefined();
    expect(shotStore.getCurrentShotId()).toBe(opening.id);
    expect(editorProjectStore.getSnapshot()).toBe(afterRetime);
    const removed = ProjectSchema.parse({ ...project, editorialSequences: project.editorialSequences!.map(sequence => ({ ...sequence,
      occurrences: sequence.occurrences.filter(row => row.id !== SECOND),
    })) });
    editorProjectStore.updateProject(removed, '移除重复出镜');
    expect(selectDeliveryImpactOccurrence(frozen, instance)).toBeUndefined();
    expect(shotStore.getCurrentShotId()).toBe(opening.id);
    // Same project reopened under a new instance cannot accept old callbacks.
    editorProjectStore.open('D:/delivery-impact-review.pandastage', project);
    shotStore.select(opening.id);
    expect(selectDeliveryImpactOccurrence(frozen, instance)).toBeUndefined();
    expect(shotStore.getCurrentShotId()).toBe(opening.id);
  } finally { editorProjectStore.clear(); }
});
