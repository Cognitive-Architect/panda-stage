// Browser-only test harness around the actual production observation panel.
// Synthetic read-priority bytes substitute the native capture receipt; actual
// React, decode, layout and browser compositor are not substituted.
import { createRoot } from 'react-dom/client';
import { RehearsalObservationControls } from '../../src/renderer/shell/RehearsalObservationControls';
import type { ObserveRehearsalAction, RehearsalObservationControl } from '../../src/shared/desktop-automation-rehearsal-api';
import type { DesktopAutomationResult } from '../../src/shared/desktop-automation-api';

const setId = '01000000-0000-4000-8000-000000000001', candidateId = '01000000-0000-4000-8000-000000000002';
const shotId = '01000000-0000-4000-8000-000000000003';
const session = { sessionId: '01000000-0000-4000-8000-000000000004', projectId: '01000000-0000-4000-8000-000000000005', instanceId: 1 };
const width = 64, height = 48;
const lanes = [{ id: setId, version: 1, label: '原版' }, { id: candidateId, version: 7, label: '候选 A' }];
const colors = [
  ['#dd3311', '#3377dd'], // F89
  ['#11bb55', '#ddbb22'], // F95
];
function samplePng(frame: number, lane: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = colors[frame === 89 ? 0 : 1]![lane]!;
  ctx.fillRect(0, 0, width, height);
  // Two exact independently visible corner sentinels prevent a swapped ROI,
  // even when the main fill happens to be sampled from a different source.
  ctx.fillStyle = lane === 0 ? '#101010' : '#eeeeee';
  ctx.fillRect(0, 0, width / 4, height / 4);
  return canvas.toDataURL('image/png').split(',')[1]!;
}
const calls = new Map<string, ObserveRehearsalAction>();
const submit = async (action: ObserveRehearsalAction): Promise<DesktopAutomationResult> => {
  calls.set(action.jobId, action);
  return { ok: true, data: { jobId: action.jobId, revision: 4, status: 'completed', playbackAvailable: true,
    priorityFrames: action.continuous?.priorityFrames, priorityFramesReady: true,
    candidates: lanes.map(lane => ({ ...lane, completedFrames: 120, totalFrames: 120, missing: [] })) } };
};
let delayOld = false, missing = false;
let resolveOld: (() => void) | undefined;
let oldResolved = false;
const control = async (req: RehearsalObservationControl): Promise<DesktopAutomationResult> => {
  if (req.operation !== 'read-priority') return { ok: false, code: 'UNAVAILABLE', message: 'fixture only reads priority' };
  const action = calls.get(req.jobId);
  if (!action || !action.continuous?.priorityFrames?.includes(req.frameIndex)) return { ok: false, code: 'NOT_FOUND', message: 'wrong target' };
  const answer: DesktopAutomationResult = { ok: true, data: {
    jobId: req.jobId, frameIndex: req.frameIndex,
    rows: lanes.slice(0, missing ? 1 : 2).map((lane, index) => ({ ...lane, width, height, pngBase64: samplePng(req.frameIndex, index) })),
    ...(missing && { missingRows: [{ ...lanes[1], reason: 'missing' }] }),
  } };
  if (delayOld && req.frameIndex === 89) {
    delayOld = false;
    return new Promise(resolve => { resolveOld = () => { oldResolved = true; resolve(answer); }; });
  }
  return answer;
};
Object.defineProperty(window, 'pandaStage', { value: { desktopAutomation: { rehearsalObservationControl: control } } });
const root = createRoot(document.getElementById('mount')!);
function render(frame: number) {
  root.render(<RehearsalObservationControls {...{ setId, shotId, session, revision: 4, candidates: [lanes[1]!],
    currentFrame: frame - 72, frameCount: 48, projectWindow: { first: 72, after: 120, total: 144, fps: 24 },
    output: { width, height }, submit }} />);
}
Object.assign(globalThis, { roiHarness: {
  render, delayed: () => { delayOld = true; }, hasPending: () => Boolean(resolveOld),
  resolveOld: () => { resolveOld?.(); }, oldResolved: () => oldResolved,
  missing: () => { missing = true; }, jobForFrame: (frame: number) => [...calls.values()].reverse().find(
    action => action.continuous?.priorityFrames?.[0] === frame)?.jobId,
} });
render(89);
