// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { CharacterMotionTemplateControl } from '../../../src/renderer/features/properties/CharacterMotionTemplateControl';
import { CharacterService, LayerService, evaluateShotAtTime, type CharacterPart } from '../../../src/domain';
import { ProjectSchema } from '../../../src/domain/models/project';
import { planCharacterGait, planCharacterSteps } from '../../../src/domain/services/CharacterGaitService';
import { duplicateCharacterActionForInstance } from '../../../src/domain/services/CharacterActionCopyService';
import { footContactObservation } from '../../../src/domain/services/FootContactAlignment';
import { graphicFaceProject } from '../../helpers/graphicFaceProject';
import { IDS } from './testProject';

function fixture() {
  const base = graphicFaceProject();
  const image = base.assets.find(({ id }) => id === IDS.assetChar);
  if (image?.kind !== 'image') throw new Error('Missing fixture image');
  const assets = [70, 20].map((height, index) => ({
    ...image, id: `98000000-0000-4000-8100-00000000000${index + 1}`,
    name: 'Gait segment ' + height, relativePath: 'assets/gait-' + height + '.png', width: 24, height,
  }));
  const parts: CharacterPart[] = Array.from({ length: 6 }, (_, index) => {
    const segment = index % 3;
    return {
      partId: `98000000-0000-4000-8000-00000000000${index + 1}`,
      assetId: assets[segment === 2 ? 1 : 0]!.id,
      source: { kind: 'manual', sourceId: `leg:${index}` },
      drawOrder: index,
      visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640,
        crop: { x: 0, y: 0, width: 24, height: segment === 2 ? 20 : 70 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index < 3 ? -22 : 23, ty: [0, 59, 119][segment]! },
    };
  });
  const project = new CharacterService().createAdaptiveParts({ ...base, assets: [...base.assets, ...assets] }, {
    name: 'Gait fixture', parts, sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
  });
  const character = project.characters.at(-1)!;
  const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, character.id, { x: 960, y: 540 });
  const [left, right] = [parts.slice(0, 3), parts.slice(3)].map(([thigh, shin, foot]) =>
    ({ thigh: thigh!.partId, shin: shin!.partId, foot: foot!.partId }));
  return { ...placed, character, parts: { left: left!, right: right! } };
}

describe('character gait templates', () => {
  it('measures each full-stage FLA leg by its verified ink and holds the requested stop', () => {
    const { project, layer, parts, character } = fixture();
    const source = project.assets.find(asset => asset.id === IDS.assetChar);
    if (source?.kind !== 'image' || character.mode !== 'adaptive-parts') throw Error('Missing images');
    const images = character.parts.map((_, i) => ({
      ...source, id: randomUUID(), sha256: String(i + 1).repeat(64),
      relativePath: `assets/leg-${i}.png`, width: 400, height: 800,
    }));
    const padded = ProjectSchema.parse({ ...project, assets: [...project.assets, ...images],
      characters: project.characters.map(row => row.id !== character.id ? row : { ...character,
        parts: character.parts.map((part, i) => ({ ...part, assetId: images[i]!.id,
          restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
          imageMapping: { sourceWidth: 400, sourceHeight: 800, crop: { x: 0, y: 0, width: 400, height: 800 }, exportScale: 1 },
          source: { kind: 'source-instance', sourceId: `part-${i}`, sourcePoseFrame: 0, effectiveFrame: 0,
            semanticBounds: { x: i < 3 ? 110 : 190, y: [405, 550, 725][i % 3], width: 70,
              height: [184, 195, 60][i % 3], imageSha256: images[i]!.sha256 } },
        })),
      }),
    });
    const input = { shotId: IDS.shot, layerId: layer.id, gait: 'walk' as const, startMs: 250, endMs: 1750,
      steps: 3, firstSide: 'left' as const, direction: -1 as const, distance: 180, parts };
    const result = planCharacterSteps(padded, input);
    const steps = result.characters.find(row => row.id === character.id)!.actions!;
    for (const index of [0, 2]) {
      const step = steps[index]!;
      if (!('kind' in step)) throw Error('Expected generated part tracks');
      const support = step.tracks.filter(track => track.partId === parts.right.foot);
      const x = support.find(track => track.property === 'transform.offsetX')!.keys;
      const y = support.find(track => track.property === 'transform.offsetY')!.keys;
      for (const [frame, key] of x.entries()) {
        const at = input.startMs + index * 500 + key.timeMs;
        const pose = evaluateShotAtTime(result.shots[0]!, at, result).layers.find(item => item.id === layer.id)!;
        expect(Math.abs(pose.x + key.value - (layer.x - (index ? 180 : 0)))).toBeLessThan(0.2);
        expect(Math.abs(y[frame]!.value)).toBeLessThan(0.1);
      }
    }
    for (const time of [1750, 2500]) {
      const pose = evaluateShotAtTime(result.shots[0]!, time, result).layers.find(item => item.id === layer.id)!;
      expect(pose.x).toBeCloseTo(layer.x - 180);
    }
    // With two longer steps the initial support foot has to reach farther
    // behind the hip than a repeating, already moving walk cycle.
    const longer = planCharacterSteps(padded, { ...input, steps: 2, distance: 230, direction: 1, firstSide: 'right' });
    expect(evaluateShotAtTime(longer.shots[0]!, 2000, longer).layers.find(item => item.id === layer.id)?.x)
      .toBeCloseTo(layer.x + 230);
    const changed = new Set<string>(images.map(image => image.id));
    const stale = { ...padded, assets: padded.assets.map(asset => changed.has(asset.id) ? { ...asset, sha256: 'a'.repeat(64) } : asset) };
    expect(() => planCharacterSteps(stale, input)).toThrow('站立姿势');
  });

  it('keeps travel feet planted on native frame keys and emits different walk and run cycles', () => {
    const { project, layer, character, parts } = fixture();
    const input = { shotId: IDS.shot, layerId: layer.id, startMs: 0, endMs: 1000, cycles: 1,
      direction: 1 as const, parts };
    const walk = planCharacterGait(project, { ...input, travel: false, gait: 'walk' });
    const run = planCharacterGait(project, { ...input, travel: true, gait: 'run' });
    const runShot = run.shots[0]!;
    expect(runShot.layers).toEqual(project.shots[0]!.layers);
    const poseAt = (time: number) => evaluateShotAtTime(runShot, time, run).layers.find(({ id }) => id === layer.id)!;
    expect(poseAt(1000).x).toBeGreaterThan(layer.x + 45);
    expect(poseAt(1000).layeredCharacterAction).toBeUndefined();
    expect(walk.shots[0]!.timelineEvents.some(({ type }) => type === 'move')).toBe(false);
    const action = run.characters.find(({ id }) => id === character.id)!.actions!.at(-1)!;
    const walkAction = walk.characters.find(({ id }) => id === character.id)!.actions!.at(-1)!;
    if (!('kind' in action) || !('kind' in walkAction)) throw new Error('Expected layered action');
    for (const track of action.tracks) {
      expect(track.keys[0]?.value).toBe(0);
      expect(track.keys.at(-1)?.value).toBe(0);
    }
    const xKeys = action.tracks.find(({ partId, property }) => partId === parts.left.foot && property === 'transform.offsetX')!.keys;
    const contact = xKeys.slice(4, 10).map((key) => key.value + poseAt(key.timeMs).x);
    expect(Math.max(...contact) - Math.min(...contact)).toBeLessThan(0.2);
    const altitude = (tracks: typeof action.tracks) => tracks.find(({ partId, property }) =>
      partId === parts.left.foot && property === 'transform.offsetY')!.keys.map(({ value }) => value);
    expect(Math.min(...altitude(action.tracks))).toBeLessThan(Math.min(...altitude(walkAction.tracks)));
    expect(() => planCharacterGait(run, { ...input, travel: false, gait: 'walk' })).toThrow();
  });
});

it('retimes five independently editable steps to borrowed timing and holds the requested stop', () => {
  const { project, layer, character, parts } = fixture();
  const input = { shotId: IDS.shot, layerId: layer.id, gait: 'walk' as const, startMs: 0, endMs: 2000,
    parts, steps: 5, firstSide: 'left' as const, direction: 1 as const, distance: 100, rhythm: [2, 1, 1, 1, 1] };
  const next = planCharacterSteps(project, input);
  const shot = next.shots[0]!;
  const events = shot.timelineEvents.filter(event => event.type === 'character-action');
  expect(events).toHaveLength(5);
  expect(events.map(event => event.startMs)).toEqual([0, 667, 1000, 1333, 1667]);
  expect(new Set(events.map(event => event.actionId)).size).toBe(5);
  expect(shot.timelineMarkers?.map(marker => [marker.timeMs, marker.footContact?.side, marker.footContact?.occurrence,
    marker.footContact?.origin, marker.footContact?.source.version])).toEqual(
    events.map((event, index) => [event.endMs, index % 2 ? 'right' : 'left', Math.floor(index / 2) + 1, 'inferred', event.actionId]));
  const actor = next.characters.find(row => row.id === character.id)!;
  expect(actor.actions?.map(action => action.name)).toEqual([
    '第 1 步 · 左脚', '第 2 步 · 右脚', '第 3 步 · 左脚', '第 4 步 · 右脚', '第 5 步 · 左脚',
  ]);
  expect(shot.layers).toEqual(project.shots[0]!.layers);
  const pose = (time: number, data = next) =>
    evaluateShotAtTime(data.shots[0]!, time, data).layers.find(row => row.id === layer.id)!;
  expect(pose(2000).x).toBeCloseTo(layer.x + 100);
  expect(pose(2500).x).toBeCloseTo(pose(2000).x);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(next)));
  const revised = ProjectSchema.parse({ ...reopened, characters: reopened.characters.map(row => row.id === actor.id
    ? { ...row, actions: row.actions?.map(action => 'kind' in action && action.id === events[4]!.actionId
      ? { ...action, tracks: action.tracks.map(track => ({ ...track, keys: track.keys.map((key, index) =>
        index === 1 ? { ...key, value: key.value + 3 } : key) })) } : action) }
    : row) });
  expect(pose(167, revised).layeredCharacterAction?.action).toEqual(pose(167).layeredCharacterAction?.action);
  expect(pose(1750, revised).layeredCharacterAction?.action).not.toEqual(pose(1750).layeredCharacterAction?.action);
  expect(() => planCharacterSteps(next, input)).toThrow('冲突');
  const occupiedStop = ProjectSchema.parse({ ...project, shots: project.shots.map(row => ({ ...row,
    timelineEvents: [...row.timelineEvents, { id: crypto.randomUUID(), layerId: layer.id, type: 'move',
      startMs: 2000, endMs: 2500, from: { x: 800, y: 400 }, to: { x: 900, y: 400 }, easing: 'linear' }],
  })) });
  expect(() => planCharacterSteps(occupiedStop, input)).toThrow('停点');
  expect(() => planCharacterSteps(project, { ...input, distance: 9000 })).toThrow('超出');
  const mirrored = planCharacterSteps(project, { ...input, direction: -1, firstSide: 'right' });
  expect(pose(2500, mirrored).x).toBeCloseTo(layer.x - 100);
});

it('locates each generated landing at its own action endpoint, including the reopened private fifth step', () => {
  const { project, layer, parts } = fixture();
  const planned = planCharacterSteps(project, { shotId: IDS.shot, layerId: layer.id, gait: 'walk',
    startMs: 0, endMs: 2000, parts, steps: 5, firstSide: 'left', direction: 1, distance: 100,
    rhythm: [2, 1, 1, 1, 1] });
  const shot = planned.shots[0]!;
  const events = shot.timelineEvents.filter(event => event.type === 'character-action');
  const fifth = events[4]!;
  const readings = footContactObservation(planned, shot, layer.id, 0, 2000);
  expect(readings.map(({ timeMs, source, placements }) => [
    timeMs, source.frame, placements.map(({ eventId, actionId, sourceFrameIndex, atLandingEndpoint }) =>
      [eventId, actionId, sourceFrameIndex, atLandingEndpoint]),
  ])).toEqual([16, 8, 8, 8, 8].map((frame, index) => {
    const event = events[index]!;
    return [event.endMs, frame, [[event.id, event.actionId, frame, true]]];
  }));
  const copied = duplicateCharacterActionForInstance(planned, { shotId: shot.id, layerId: layer.id, eventId: fifth.id });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(copied.project)));
  const reopenedShot = reopened.shots[0]!;
  expect(footContactObservation(reopened, reopenedShot, layer.id, 0, 2000).slice(0, 4)).toEqual(readings.slice(0, 4));
  expect(footContactObservation(reopened, reopenedShot, layer.id, 2000, 2000)).toMatchObject([{
    markerId: readings[4]!.markerId, source: { kind: 'gait-action', version: fifth.actionId, frame: 8 },
    placements: [{ eventId: fifth.id, actionId: copied.actionId, sourceFrameIndex: 8,
      sourceFrameTimeMs: 333, instanceEditable: true, atLandingEndpoint: true }],
  }]);
  expect(evaluateShotAtTime(shot, 667, planned).layers.find(row => row.id === layer.id)?.layeredCharacterAction?.action.id)
    .toBe(events[1]!.actionId); // The next action still plays on the half-open boundary.
  expect(evaluateShotAtTime(reopenedShot, 2000, reopened).layers.find(row => row.id === layer.id)?.layeredCharacterAction)
    .toBeUndefined();

  const legacy = { ...reopenedShot, timelineMarkers: reopenedShot.timelineMarkers?.map(marker =>
    marker.footContact ? { ...marker, footContact: { ...marker.footContact, source: {
      ...marker.footContact.source, kind: undefined,
    } } } : marker) };
  expect(footContactObservation(reopened, legacy, layer.id, 2000, 2000)[0]?.placements).toMatchObject([
    { eventId: fifth.id, actionId: copied.actionId, atLandingEndpoint: true },
  ]);

  const movedMarker = { ...legacy, timelineMarkers: legacy.timelineMarkers?.map(marker =>
    marker.id === readings[0]!.markerId ? { ...marker, timeMs: 700 } : marker) };
  expect(footContactObservation(reopened, movedMarker, layer.id, 700, 700)[0]?.placements).toEqual([]);
  const first = events[0]!;
  const removed = ProjectSchema.parse({ ...reopened,
    characters: reopened.characters.map(actor => ({ ...actor, actions: actor.actions?.filter(action => action.id !== first.actionId) })),
    shots: [{ ...reopenedShot, timelineEvents: reopenedShot.timelineEvents.filter(event => event.id !== first.id) }],
  });
  expect(footContactObservation(removed, removed.shots[0]!, layer.id, 667, 667)[0]?.placements).toEqual([]);

  const copiedEvent = reopenedShot.timelineEvents.find(event => event.id === fifth.id)!;
  const ambiguous = { ...reopenedShot, timelineEvents: [...reopenedShot.timelineEvents, {
    ...copiedEvent, id: randomUUID(),
  }] };
  expect(footContactObservation(reopened, ambiguous, layer.id, 2000, 2000)[0]?.placements).toEqual([]);
});

it('uses the shared numeric editing gestures for step count and returns a cleared distance to automatic', async () => {
  const { project, layer } = fixture();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(CharacterMotionTemplateControl, {
      snapshot: { projectRoot: '/gait', revision: 0, dirty: false, project },
      shot: project.shots.find(shot => shot.id === IDS.shot)!, layer, embedded: true,
    })));
    const select = host.querySelector('select')!;
    await act(async () => {
      select.value = 'walk';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const enableSteps = [...host.querySelectorAll('label')].find(node => node.textContent?.includes('按单步编排并停住'))!;
    await act(async () => enableSteps.querySelector<HTMLInputElement>('input')!.click());
    const steps = host.querySelector<HTMLInputElement>('input[aria-label="步数"]')!;
    const distance = host.querySelector<HTMLInputElement>('input[aria-label="到停点的距离"]')!;
    const key = (input: HTMLInputElement, key: string, mods: KeyboardEventInit = {}) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key, ...mods, bubbles: true, cancelable: true }));
    const type = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    expect(steps.value).toBe('5');
    expect(distance.placeholder).toBe('按腿长推演');
    await act(async () => { steps.focus(); key(steps, 'ArrowUp', { shiftKey: true }); });
    expect(steps.value).toBe('15');
    await act(async () => { distance.focus(); type(distance, '100'); key(distance, 'Enter'); });
    await act(async () => { key(distance, 'ArrowUp', { altKey: true }); });
    expect(distance.value).toBe('100.1');
    const scrub = host.querySelector<HTMLButtonElement>('button[aria-label="到停点的距离拖动调值"]')!;
    vi.spyOn(scrub, 'getClientRects').mockReturnValue([scrub.getBoundingClientRect()] as unknown as DOMRectList);
    vi.spyOn(scrub, 'setPointerCapture').mockImplementation(() => {});
    const pointer = (name: string, x: number) => scrub.dispatchEvent(new PointerEvent(name, {
      pointerId: 5, isPrimary: true, button: 0, clientX: x, bubbles: true,
    }));
    await act(async () => { pointer('pointerdown', 5); pointer('pointermove', 15); pointer('pointerup', 15); });
    expect(distance.value).toBe('105.1');
    await act(async () => { type(distance, ''); key(distance, 'Enter'); });
    expect(distance.value).toBe('');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('observes compatible explicitly mapped walking geometry in a read-only actor calibration, not foot contact', async () => {
  const { project, layer, character, parts } = fixture();
  if (character.mode !== 'adaptive-parts') throw Error('fixture actor missing');
  const roles = { [parts.left.thigh]: 'upperLeg.L', [parts.left.shin]: 'lowerLeg.L', [parts.left.foot]: 'foot.L',
    [parts.right.thigh]: 'upperLeg.R', [parts.right.shin]: 'lowerLeg.R', [parts.right.foot]: 'foot.R' } as const;
  const mapped = ProjectSchema.parse({ ...project, characters: project.characters.map(row =>
    row.id === character.id ? { ...character, semanticSlotRoles: roles } : row) });
  const { planActorCalibration } = await import('../../../src/domain/services/ActorCalibrationService');
  const original = JSON.stringify(mapped);
  const plan = planActorCalibration(mapped, mapped.shots[0]!, mapped.shots[0]!.layers.find(row => row.id === layer.id)!,
    0, { kind: 'walk' });
  expect(plan).toMatchObject({ basis: { status: 'sampled-geometry', contactVerified: false },
    trial: { receipt: { status: 'native-preview-required', bodyTravel: false, coordinateSpace: 'character-local', sampling: 'five-native-frames', parts } } });
  expect(plan.trial?.candidate?.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({
    layerId: layer.id, type: 'character-action',
  }));
  expect(JSON.stringify(mapped)).toBe(original);
  expect(planActorCalibration(project, project.shots[0]!, layer, 0, { kind: 'walk' })).toMatchObject({
    trial: { receipt: { status: 'unavailable', reason: expect.stringContaining('明确绑定') } },
  });
});

it('uses the existing preview owner for a sampled calibration candidate and cancels without writing', async () => {
  const { project, character, parts, layer } = fixture();
  if (character.mode !== 'adaptive-parts') throw Error('fixture actor missing');
  const roles = { [parts.left.thigh]: 'upperLeg.L', [parts.left.shin]: 'lowerLeg.L', [parts.left.foot]: 'foot.L',
    [parts.right.thigh]: 'upperLeg.R', [parts.right.shin]: 'lowerLeg.R', [parts.right.foot]: 'foot.R' } as const;
  const mapped = ProjectSchema.parse({ ...project, characters: project.characters.map(row =>
    row.id === character.id ? { ...character, semanticSlotRoles: roles } : row) });
  const { ActorPerformanceOptions } = await import('../../../src/renderer/features/properties/ActorPerformanceOptions');
  const { editorProjectStore: editor } = await import('../../../src/renderer/stores/EditorProjectStore');
  const { shotStore } = await import('../../../src/renderer/stores/shotStore');
  const { selectionStore } = await import('../../../src/renderer/stores/selectionStore');
  const { timelineUiStore } = await import('../../../src/renderer/features/timeline/timelineUiStore');
  editor.open('/calibration-test', mapped); shotStore.select(IDS.shot); selectionStore.select(layer.id);
  timelineUiStore.returnToStart(mapped.shots[0]!.durationMs);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), preview = vi.fn();
  const before = editor.getSnapshot()!;
  try {
    await act(async () => root.render(createElement(ActorPerformanceOptions, { snapshot: before, shot: mapped.shots[0]!,
      layer: mapped.shots[0]!.layers.find(row => row.id === layer.id)!, suspended: false, onPreview: preview })));
    const details = host.querySelector('details')!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
    const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find(row => row.textContent === label)!.click());
    await click('核对当前装配');
    expect(host.textContent).toContain('实际遮挡与接触尚未验证');
    await click('走路核对');
    // Walking is bilateral, so the side selector doesn't invalidate this candidate.
    const select = [...host.querySelectorAll('label')].find(row => row.textContent?.includes('试演侧'))!.querySelector('select')!;
    await act(async () => { select.value = 'R'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await click('试看当前装配候选');
    expect(preview).toHaveBeenCalledOnce();
    expect(preview.mock.calls[0]![0].shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({
      type: 'character-action', layerId: layer.id }));
    await click('结束装配核对');
    expect(host.textContent).not.toContain('试看当前装配候选');
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});

it('discards a sided calibration trial when the side changes, retaining the basis and requiring a fresh opposite-side trial', async () => {
  const fixture = (await import('../../helpers/boneTreeFixtures')).buildLegPairFixture();
  const { LEG_PAIR_BONE_IDS: ids, adaptiveCharacterOf } = await import('../../helpers/boneTreeFixtures');
  const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
  const roles: Record<string, Partial<NonNullable<typeof actor.bones>[number]>> = {
    [ids.leftThigh]: { semanticSlot: 'upperLeg.L', partId: fixture.partIds[0] },
    [ids.leftShin]: { semanticSlot: 'lowerLeg.L', partId: fixture.partIds[2] },
    [ids.rightThigh]: { semanticSlot: 'upperLeg.R', partId: fixture.partIds[1] },
    [ids.rightShin]: { semanticSlot: 'lowerLeg.R', partId: fixture.partIds[3] },
  };
  const project = ProjectSchema.parse({ ...fixture.project, characters: fixture.project.characters.map(row => row.id !== actor.id ? row : {
    ...actor, bones: actor.bones!.map(bone => roles[bone.id] ? { ...bone, ...roles[bone.id] }
      : { ...bone, partId: undefined }),
  }) });
  const { ActorPerformanceOptions } = await import('../../../src/renderer/features/properties/ActorPerformanceOptions');
  const { editorProjectStore: editor } = await import('../../../src/renderer/stores/EditorProjectStore');
  const { shotStore } = await import('../../../src/renderer/stores/shotStore');
  const { selectionStore } = await import('../../../src/renderer/stores/selectionStore');
  const { timelineUiStore } = await import('../../../src/renderer/features/timeline/timelineUiStore');
  const { frameTimeMs } = await import('../../../src/domain/timeline/frame-grid');
  const shot = project.shots.find(row => row.id === fixture.shotId)!;
  const layer = shot.layers.find(row => row.id === fixture.layerId)!;
  editor.open('/calibration-side-test', project); shotStore.select(shot.id); selectionStore.select(layer.id);
  timelineUiStore.seek(frameTimeMs(10), shot.durationMs);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), preview = vi.fn();
  const before = editor.getSnapshot()!;
  try {
    await act(async () => root.render(createElement(ActorPerformanceOptions, {
      snapshot: before, shot, layer, suspended: false, onPreview: preview,
    })));
    const details = host.querySelector('details')!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle')); });
    const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent === label);
    const click = (label: string) => act(async () => button(label)!.click());
    await click('核对当前装配');
    await click('屈膝核对');
    await click('试看当前装配候选');
    expect(preview).toHaveBeenCalledOnce();
    const left: typeof project = preview.mock.calls[0]![0];
    expect(left.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === layer.id)!.shotMotion?.tracks)
      .toContainEqual(expect.objectContaining({ target: { kind: 'character-bone', layerId: layer.id, boneId: ids.leftShin } }));
    const select = [...host.querySelectorAll('label')].find(row => row.textContent?.includes('试演侧'))!.querySelector('select')!;
    await act(async () => { select.value = 'R'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.textContent).toContain('实际遮挡与接触尚未验证');
    expect(button('试看当前装配候选')).toBeUndefined();
    await click('屈膝核对');
    await click('试看当前装配候选');
    expect(preview).toHaveBeenCalledTimes(2);
    const right: typeof project = preview.mock.calls[1]![0];
    expect(right.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === layer.id)!.shotMotion?.tracks)
      .toContainEqual(expect.objectContaining({ target: { kind: 'character-bone', layerId: layer.id, boneId: ids.rightShin } }));
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally { await act(async () => root.unmount()); host.remove(); editor.clear(); vi.unstubAllGlobals(); }
});
