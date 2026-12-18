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
