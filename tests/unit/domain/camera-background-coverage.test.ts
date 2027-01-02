import { randomUUID } from 'node:crypto';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluateExportShotAtTime } from '../../../src/domain/selectors/formalShotFrame';
import { prepareShotCamera } from '../../../src/domain/shot-camera';
import { describe, expect, it } from 'vitest';
import { inspectCameraBackgroundCoverage } from '../../../src/domain/camera-background-coverage';
import { buildProject, IDS } from './testProject';
import { applyDesktopCameraEdit } from '../../../src/renderer/shell/desktopAutomationCamera';

describe('formal Shot camera-background rectangle coverage (#2664)', () => {
  it('finds a concrete risk frame during rotation despite safe endpoints; inspection is read-only', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.durationMs = 1000;
    // At 0 and 180 degrees this centered background covers the frame,
    // but the intervening rotation exposes corners of the wide viewport.
    shot.camera = { mode: 'manual', keys: [
      { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 958, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 180, interpolationToNext: 'linear' },
    ] };
    const before = structuredClone(project);
    const receipt = inspectCameraBackgroundCoverage(project, shot);
    expect(receipt).toMatchObject({ status: 'geometric-gap', inspectedFrames: 24, complete: true,
      firstGap: { frameIndex: 1, timeMs: 41, authoringTimeMs: 42 }, pixelCoverage: 'not-inspected' });
    expect(receipt.gapFrames).toBeGreaterThan(0);
    expect(receipt.gapFrames).toBeLessThan(24);
    expect(project).toEqual(before);
    const command = applyDesktopCameraEdit(project, { name: 'camera.edit', shotId: shot.id, edit: { kind: 'coverage.inspect' } } as Parameters<typeof applyDesktopCameraEdit>[1]);
    expect(command.project).toBe(project);
    expect(command.value).toEqual(receipt);
  });

  it('distinguishes a one-pixel output-clock gap at 41ms from the safe nearby authoring pose at 42ms', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.durationMs = 1000;
    shot.camera = { mode: 'manual', keys: [
      { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
      { timeMs: 42, centerX: 1002, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
    ] };
    shot.timelineEvents.push({ id: randomUUID(), layerId: IDS.layerBg, type: 'move',
      startMs: 0, endMs: 42, from: { x: 960, y: 540 }, to: { x: 1002, y: 540 }, easing: 'linear' });
    const output = evaluateExportShotAtTime(project, shot, 41).layers.find(layer => layer.id === IDS.layerBg)!;
    const authoring = evaluateShotAtTime(shot, 42, project).layers.find(layer => layer.id === IDS.layerBg)!;
    const camera = prepareShotCamera(project, shot, 'static')(42)!;
    expect(output.x).toBe(1001);
    expect(authoring.x).toBe(camera.centerX);
    expect(inspectCameraBackgroundCoverage(project, shot)).toMatchObject({ gapFrames: 1,
      firstGap: { frameIndex: 1, timeMs: 41, authoringTimeMs: 42, corners: ['top-right', 'bottom-right'] } });
  });

  it('handles mirrored background and distinguishes rectangle geometry from transparent pixels', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.layers.find(layer => layer.id === IDS.layerBg)!.flipX = true;
    expect(inspectCameraBackgroundCoverage(project, shot)).toMatchObject({
      status: 'rectangle-covered', gapFrames: 0, inspectedFrames: 72, pixelCoverage: 'not-inspected',
      subjectProtection: 'not-inspected',
    });
    const translucent = structuredClone(project);
    translucent.shots[0]!.layers.find(layer => layer.id === IDS.layerBg)!.opacity = .5;
    expect(inspectCameraBackgroundCoverage(translucent, translucent.shots[0]!)).toMatchObject({
      status: 'rectangle-covered', partialOpacityFrames: 72, pixelCoverage: 'not-inspected',
    });
  });

  it('does not report pixel safety for hidden or absent backgrounds', () => {
    const project = buildProject();
    const shot = project.shots[0]!;
    shot.layers.find(layer => layer.id === IDS.layerBg)!.visible = false;
    expect(inspectCameraBackgroundCoverage(project, shot)).toMatchObject({
      status: 'unknown', unknownFrames: 72, firstUnknown: { frameIndex: 0, reason: 'hidden' },
    });
    shot.backgroundLayerId = null;
    expect(inspectCameraBackgroundCoverage(project, shot)).toMatchObject({ status: 'no-background', inspectedFrames: 0 });
  });
});

it('limits mid-pan edge evidence to the delivered crop and its clock', () => {
  const project = buildProject();
  const shot = project.shots[0]!;
  shot.durationMs = 1000;
  shot.camera = { mode: 'manual', keys: [0, 500, 958].map(timeMs => ({
    timeMs, centerX: timeMs === 500 ? 1200 : 960, centerY: 540, zoom: 1,
    rotationDeg: 0, interpolationToNext: 'linear' as const,
  })) };
  const output = { width: 720, height: 1280, fit: 'crop' as const, fps: 30 };
  expect(inspectCameraBackgroundCoverage(project, shot, 'static', output))
    .toMatchObject({ gapFrames: 0, gapRanges: [], inspectedFrames: 30 });
  const risk = inspectCameraBackgroundCoverage(project, shot, 'static', { ...output, cropPosition: 1 });
  expect(risk.gapFrames).toBeGreaterThan(0);
  expect(inspectCameraBackgroundCoverage(project, shot, 'static', { ...output, cropPosition: 1, fps: 60 }))
    .toMatchObject({ firstGap: { timeMs: 16, authoringTimeMs: 16 } });
  expect(risk).toMatchObject({ gapRanges: [{ startFrame: 1, endFrameExclusive: 29 }] });
});

it('checks the sampled pan against the actual QA crop and scopes director exceptions to its fingerprint', async () => {
  const { planStoryboardQa } = await import('../../../src/main/services/storyboard-qa');
  const project = buildProject(), shot = project.shots[0]!;
  shot.camera = { mode: 'manual', keys: [
    { timeMs: 0, centerX: 1200, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' },
  ] };
  const inspect = (width: number, inputFingerprint?: string, missing = false) => planStoryboardQa(project, {
    name: 'observe.frames', shotId: shot.id, samples: { kind: 'frames', frameIndexes: [0] },
    output: { width, height: 1080, fit: 'crop' },
    qa: inputFingerprint ? { exceptions: [{ id: randomUUID(), directorApproved: true, inputFingerprint,
      shotId: shot.id, reason: '刻意留边', issueCode: 'background-edge-gap' }] } : {},
  } as Parameters<typeof planStoryboardQa>[1], [0], String(width), undefined, missing);
  const wide = inspect(1920);
  const gaps = (plan: typeof wide) => plan.issues.filter(row => row.code === 'background-edge-gap');
  expect(gaps(wide)).toHaveLength(1);
  expect(gaps(inspect(1920, wide.inputFingerprint))[0]?.exceptionId).toBeTruthy();
  expect(gaps(inspect(2000, wide.inputFingerprint))[0]?.exceptionId).toBeUndefined();
  expect(gaps(inspect(1920, wide.inputFingerprint, true))[0]?.exceptionId).toBeUndefined();
  expect(gaps(inspect(720))).toHaveLength(0);
});
