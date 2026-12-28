// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { beginTrialDrag, canOpenTrialSource, dropTrial, hasTrialDrag } from '../../src/renderer/features/assets/arsenalDrag';

const target = { projectId: '15710000-0000-4000-8000-000000000002', projectInstanceId: 2, projectRevision: 3,
  shotId: '15710000-0000-4000-8000-000000000003' };
const point = { x: 420, y: 510 };

it('accepts a live candidate exactly once and passes the canvas point to the audition', () => {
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
