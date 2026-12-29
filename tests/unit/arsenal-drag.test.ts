// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { beginTrialDrag, canOpenTrialSource, dropTrial, hasTrialDrag, timelineTrialTime, captureTrialPartSelection } from '../../src/renderer/features/assets/arsenalDrag';

const target = { projectId: '15710000-0000-4000-8000-000000000002', projectInstanceId: 2, projectRevision: 3,
  shotId: '15710000-0000-4000-8000-000000000003' };
const point = { kind: 'canvas' as const, point: { x: 420, y: 510 } };

it('accepts a live candidate exactly once and passes the canvas destination to the audition', () => {
  const transfer = new DataTransfer();
  const audition = vi.fn();
  const stop = beginTrialDrag(transfer, target, audition);
  expect(hasTrialDrag(transfer)).toBe(true);
  expect(dropTrial(transfer, target, point)).toBe(true);
  expect(audition).toHaveBeenCalledWith(point);
  expect(dropTrial(transfer, target, point)).toBe(false);
  expect(audition).toHaveBeenCalledOnce();
  stop();
});

it('forgets cancelled or superseded drags and refuses a different shot or project revision', () => {
  const first = new DataTransfer();
  const second = new DataTransfer();
  const audition = vi.fn();
  const endFirst = beginTrialDrag(first, target, audition);
  const endSecond = beginTrialDrag(second, target, audition);
  endFirst();
  expect(dropTrial(first, target, point)).toBe(false);
  expect(hasTrialDrag(second)).toBe(true);
  expect(dropTrial(second, { ...target, shotId: target.projectId }, point)).toBe(false);
  expect(dropTrial(second, { ...target, projectRevision: 4 }, point)).toBe(false);
  endSecond();
  expect(dropTrial(second, target, point)).toBe(false);
  expect(audition).not.toHaveBeenCalled();
});

it('rejects a reused source row after its candidate, selected frame or availability changes', () => {
  const button = document.body.appendChild(document.createElement('button'));
  button.draggable = true;
  button.dataset.trialCandidate = 'selected-version';
  button.dataset.trialFrame = '5';
  expect(canOpenTrialSource(button, 'selected-version', '5')).toBe(true);
  button.dataset.trialCandidate = 'other-version';
  expect(canOpenTrialSource(button, 'selected-version', '5')).toBe(false);
  button.dataset.trialCandidate = 'selected-version';
  button.dataset.trialFrame = '6';
  expect(canOpenTrialSource(button, 'selected-version', '5')).toBe(false);
  button.dataset.trialFrame = '5';
  button.disabled = true;
  expect(canOpenTrialSource(button, 'selected-version', '5')).toBe(false);
  button.disabled = false;
  button.remove();
  expect(canOpenTrialSource(button, 'selected-version', '5')).toBe(false);
});

it('keeps actor and timeline destinations distinct and rejects a changed shot before opening either', () => {
  const audition = vi.fn(), first = new DataTransfer();
  beginTrialDrag(first, target, audition);
  const part = { kind: 'part' as const, point: { x: 12, y: 34 }, layerId: 'actor', partId: 'hand',
    label: '手', timeMs: 500, autoKey: true, selection: captureTrialPartSelection() };
  expect(dropTrial(first, { ...target, shotId: 'different' }, part)).toBe(false);
  expect(dropTrial(first, target, part)).toBe(true);
  const second = new DataTransfer();
  beginTrialDrag(second, target, audition);
  const timeline = { kind: 'timeline' as const, timeMs: 1250 };
  expect(dropTrial(second, target, timeline)).toBe(true);
  expect(audition.mock.calls).toEqual([[part], [timeline]]);
});

it('never sends a recording into a hand or a visual into the sound lane', () => {
  const sound = new DataTransfer(), visual = new DataTransfer(), play = vi.fn();
  const marker = { kind: 'timeline' as const, timeMs: 3000, sound: [{ kind: 'marker' as const, id: crypto.randomUUID() }] };
  beginTrialDrag(sound, target, play, 'sound');
  expect(dropTrial(sound, target, point)).toBe(false);
  expect(dropTrial(sound, target, { kind: 'timeline', timeMs: 3000 })).toBe(false);
  expect(dropTrial(sound, target, marker)).toBe(true);
  beginTrialDrag(visual, target, play);
  expect(dropTrial(visual, target, marker)).toBe(false);
  const action = { kind: 'timeline' as const, timeMs: 3000, label: '掌柜 · 接碗', layerId: 'actor' };
  expect(dropTrial(visual, target, action)).toBe(true);
  expect(play.mock.calls).toEqual([[marker], [action]]);
});

it('snaps the timeline destination against the real scrolled track and refuses the labels or end boundary', () => {
  const track = { trackLeft: -100, labelWidth: 200, pixelsPerMs: .5, durationMs: 1000, fps: 24 };
  expect(timelineTrialTime({ ...track, clientX: 99 })).toBeNull();
  expect(timelineTrialTime({ ...track, clientX: 150, visibleTrackLeft: 0 })).toBeNull();
  expect(timelineTrialTime({ ...track, clientX: 350 })).toBe(500);
  expect(timelineTrialTime({ ...track, clientX: 599 })).toBe(1000 - 42);
  expect(timelineTrialTime({ ...track, clientX: 600 })).toBeNull();
});
