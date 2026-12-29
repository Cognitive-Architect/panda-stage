import type { Project, Shot } from '../models';
import { resolveCharacterActionSourceMapping, resolveShotTimeForCharacterActionSource } from '../character-action-source-time';
import { frameIndexForTimeMs } from '../timeline/frame-grid';

export function crowdReviewFrames(project: Project, shot: Shot, ids: string[], frame: number) {
  const marks = [0];
  for (const layer of shot.layers.filter(row => ids.includes(row.id))) {
    for (const track of layer.shotMotion?.tracks ?? []) marks.push(...track.keys.map(key => key.timeMs));
    const source = layer.source;
    const actor = source.kind === 'character' && project.characters.find(row => row.id === source.characterId);
    for (const event of shot.timelineEvents.filter(row => row.layerId === layer.id)) {
      marks.push(event.startMs, Math.max(event.startMs, event.endMs - 1));
      if (!actor || event.type !== 'character-action') continue;
      const action = actor.actions?.find(row => row.id === event.actionId);
      if (!action || !('kind' in action) || action.kind !== 'layered') continue;
      const result = resolveCharacterActionSourceMapping(event, action);
      if (!result.supported) continue;
      for (const track of [...action.tracks, ...(action.boneTracks ?? [])]) for (const key of track.keys) {
        const at = resolveShotTimeForCharacterActionSource(event, result.mapping, key.timeMs);
        if (at) marks.push(at.shotTimeMs);
      }
    }
  }
  return new Set([frame, ...marks.sort((a, b) => a - b).map(ms => frameIndexForTimeMs(ms, project.fps))]);
}

/** Compare the same two looks at one seat, in isolation and with the real foreground. */
export function crowdVisibility(soloA: Uint8ClampedArray, soloB: Uint8ClampedArray,
  fullA: Uint8ClampedArray, fullB: Uint8ClampedArray) {
  if (!soloA.length || [soloB, fullA, fullB].some(data => data.length !== soloA.length)) throw Error('对照画幅不一致。');
  function differs(a: Uint8ClampedArray, b: Uint8ClampedArray, i: number) {
    const alpha = a[i + 3]!, beta = b[i + 3]!;
    if (Math.abs(alpha - beta) > 8) return true;
    for (let c = i; c < i + 3; c++) if (Math.abs(a[c]! * alpha - b[c]! * beta) > 255 * 8) return true;
    return false;
  }
  let visible = 0, obscured = 0, presentA = false, presentB = false;
  for (let i = 0; i < soloA.length; i += 4) {
    if (soloA[i + 3]! > 8) presentA = true;
    if (soloB[i + 3]! > 8) presentB = true;
    if (!differs(soloA, soloB, i)) continue;
    if (differs(fullA, fullB, i)) visible++;
    else obscured++;
  }
  return { visible, obscured, bothOnScreen: presentA && presentB };
}
