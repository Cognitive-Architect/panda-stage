import type { FootContact } from '../models/effectCue';
import type { FootContactObservation } from '../models/footContactObservation';

type Point = { x: number; y: number };
type Frame = FootContactObservation['frames'][number];
type Foot = NonNullable<Frame['feet']['left']>;
type Side = FootContact['side'];
type Proposal = Omit<FootContact, 'layerId'>;
type Gap = { firstFrame: number; lastFrame: number; reason: 'background' | 'occluded' | 'cut' | 'discontinuous'; side?: Side };
const sides = ['left', 'right'] as const;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const delta = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/** Only a coherent motion measured across separated background points is trusted. */
function commonTranslation(pairs: NonNullable<Frame['background']>, diagonal: number): Point | undefined {
  if (pairs.length < 3) return;
  const moves = pairs.map(p => delta(p.after, p.before));
  const center = { x: median(moves.map(p => p.x)), y: median(moves.map(p => p.y)) };
  const coherent = pairs.filter((_, i) => distance(moves[i]!, center) <= Math.max(1, diagonal * 0.004));
  if (coherent.length < 3 || coherent.length * 4 < pairs.length * 3) return;
  const positions = coherent.map(p => p.before);
  const spread = Math.hypot(Math.max(...positions.map(p => p.x)) - Math.min(...positions.map(p => p.x)),
    Math.max(...positions.map(p => p.y)) - Math.min(...positions.map(p => p.y)));
  return spread >= diagonal * 0.25 ? center : undefined;
}

type Sample = { frame: number; foot: Foot; position: Point };
type Track = { previous?: Sample; ground?: Sample; firstGround?: Sample; rising?: Sample; peak?: Sample; settling?: Sample; raisedFrames?: number; occurrence: number };

/**
 * Derive reviewable proposals, never reconstructed shoe coordinates. Ankle
 * evidence seeds timing; separately supplied heel/forefoot are copied intact.
 * Gaps and cuts reset a side's local cycle instead of bridging unknown poses.
 */
export function observeFootContacts(input: FootContactObservation, cameraCompensated = false) {
  const proposals: Proposal[] = [];
  const gaps: Gap[] = [];
  const track: Record<Side, Track> = { left: { occurrence: 0 }, right: { occurrence: 0 } };
  const diagonal = Math.hypot(input.width, input.height);
  const settle = Math.max(1, input.height * 0.006);
  const lift = Math.max(3, input.height * 0.023);
  const gap = (frame: number, reason: Gap['reason'], side?: Side) => {
    const prior = gaps.at(-1);
    if (prior?.reason === reason && prior.side === side && prior.lastFrame + 1 === frame) prior.lastFrame = frame;
    else gaps.push({ firstFrame: frame, lastFrame: frame, reason, ...(side ? { side } : {}) });
  };
  const reset = (side: Side) => { track[side] = { occurrence: track[side].occurrence }; };
  const emit = (side: Side, sample: Sample, phase: FootContact['phase'], occurrence: number) => {
    const { heel, forefoot } = sample.foot;
    proposals.push({ side, phase, occurrence,
      origin: heel && forefoot && sample.foot.shoeEvidence !== 'silhouette' ? 'observed' : 'inferred',
      source: { version: input.version, frame: sample.frame, fps: input.fps },
      ...(heel ? { heel } : {}), ...(forefoot ? { forefoot } : {}),
    });
  };
  let previousFrame: number | undefined;
  let displacement: Point = { x: 0, y: 0 };
  for (const row of input.frames) {
    if (previousFrame !== undefined && row.frame <= previousFrame) throw new Error('参考帧必须按原片顺序输入。');
    if (previousFrame !== undefined) {
      const motion = row.cut || row.frame !== previousFrame + 1 ? undefined : cameraCompensated ? { x: 0, y: 0 } : commonTranslation(row.background ?? [], diagonal);
      if (!motion) {
        gap(row.frame, row.cut ? 'cut' : row.frame !== previousFrame + 1 ? 'discontinuous' : 'background');
        for (const side of sides) reset(side);
        displacement = { x: 0, y: 0 };
      } else displacement = { x: displacement.x + motion.x, y: displacement.y + motion.y };
    }
    previousFrame = row.frame;
    for (const side of sides) {
      const foot = row.feet[side];
      if (!foot || foot.confidence < 0.45) { gap(row.frame, 'occluded', side); reset(side); continue; }
      const state = track[side];
      const sample = { frame: row.frame, foot, position: delta(foot.ankle, displacement) };
      const prior = state.previous;
      state.previous = sample;
      if (!prior) continue;
      const stationary = distance(sample.position, prior.position) <= settle;
      if (!state.ground) {
        if (stationary) { state.firstGround = prior; state.ground = sample; }
        continue;
      }
      const aboveGround = state.ground.position.y - sample.position.y;
      if (!state.peak) {
        if (aboveGround > settle && !state.rising) state.rising = sample;
        if (aboveGround >= lift) { state.peak = sample; state.raisedFrames = 1; }
        if (stationary && aboveGround < settle) { state.ground = sample; state.rising = undefined; }
        continue;
      }
      if (aboveGround >= lift) state.raisedFrames = (state.raisedFrames ?? 0) + 1;
      if (sample.position.y < state.peak.position.y) state.peak = sample;
      // Require both a downstroke and a brief stable landing in the measured
      // background frame; a single exaggerated drawing or held lifted pose
      // alone does not create a step.
      if (sample.position.y - state.peak.position.y < lift) { state.settling = undefined; continue; }
      if (!state.settling) state.settling = sample;
      if (!stationary) { state.settling = sample; continue; }
      if ((state.raisedFrames ?? 0) >= 2) {
        const occurrence = ++state.occurrence;
        emit(side, state.firstGround ?? state.ground, 'support', occurrence);
        const rising = state.rising ?? state.peak;
        const before = state.ground.foot, after = rising.foot;
        // MoveNet has no heel or toe. Only separate shoe tracks can identify
        // this distinction instead of labeling ankle rise as an observed heel lift.
        if (before.heel && after.heel && before.forefoot && after.forefoot) {
          const beforeRise = before.forefoot.y - before.heel.y;
          const afterRise = after.forefoot.y - after.heel.y;
          const beforeToe = delta(before.forefoot, delta(before.ankle, state.ground.position));
          const afterToe = delta(after.forefoot, delta(after.ankle, rising.position));
          if (afterRise - beforeRise > settle && distance(beforeToe, afterToe) <= settle * 2) emit(side, rising, 'heel-lift', occurrence);
          else emit(side, rising, 'lift-off', occurrence);
        } else emit(side, rising, 'lift-off', occurrence);
        emit(side, state.settling, 'landing', occurrence);
      }
      state.raisedFrames = undefined;
      state.firstGround = state.settling;
      state.ground = sample;
      state.rising = undefined;
      state.peak = undefined;
      state.settling = undefined;
    }
  }
  return { proposals: proposals.sort((a, b) => a.source.frame - b.source.frame), gaps };
}

/** Replace only complete cycles owned by a local analysis. Keep source-frame
 * identity for accepted markers even after they disappear from the proposal list. */
export function mergeLocalContactProposals(previous: readonly Proposal[], local: readonly Proposal[],
  accepted: readonly Proposal[], range: { firstFrame: number; lastFrame: number }) {
  const cycleKey = (row: Proposal) => row.side + ':' + row.occurrence;
  const phaseKey = (row: Proposal) => cycleKey(row) + ':' + row.phase;
  const inside = (row: Proposal) => row.source.frame >= range.firstFrame && row.source.frame <= range.lastFrame;
  const groups = (rows: readonly Proposal[]) => {
    const result = new Map<string, Proposal[]>();
    for (const row of rows) {
      const key = cycleKey(row);
      result.set(key, [...(result.get(key) ?? []), row]);
    }
    return [...result.values()];
  };
  const boundaries = (rows: Proposal[]) => ({ first: Math.min(...rows.map(row => row.source.frame)),
    last: Math.max(...rows.map(row => row.source.frame)) });
  const overlap = (a: Proposal[], b: Proposal[]) => {
    const left = boundaries(a), right = boundaries(b);
    return Math.min(left.last, right.last) - Math.max(left.first, right.first);
  };
  const versions = new Set(local.map(row => row.source.version));
  // Existing phases on formal timeline are observations for identity matching,
  // not a replacement source. Only same-source accepted rows enter matching.
  const fixed = accepted.filter(row => versions.has(row.source.version) || previous.some(p => p.source.version === row.source.version));
  const acceptedPhases = new Set(fixed.map(phaseKey));
  const existing = groups([...previous, ...fixed]);
  const replaceable = existing.filter(rows => rows.every(inside));
  const outside = existing.filter(rows => !rows.every(inside));
  const replacements: Proposal[] = [];
  const addressed = new Set<string>();
  const reserved = new Set([...existing.map(rows => cycleKey(rows[0]!)), ...accepted.map(cycleKey)]);
  for (const cycle of groups(local)) {
    const first = cycle[0]!;
    if (!cycle.some(row => row.phase === 'support') || !cycle.some(row => row.phase === 'landing') ||
        !cycle.some(row => row.phase === 'heel-lift' || row.phase === 'lift-off')) continue;
    if (!cycle.every(inside) || outside.some(rows => rows[0]!.side === first.side && overlap(rows, cycle) >= 0)) continue;
    const prior = replaceable.filter(rows => rows[0]!.side === first.side && !addressed.has(cycleKey(rows[0]!)) && overlap(rows, cycle) >= 0)
      .sort((a, b) => overlap(b, cycle) - overlap(a, cycle))[0];
    const occurrence = prior ? prior[0]!.occurrence :
      Math.max(0, ...existing.filter(rows => rows[0]!.side === first.side && boundaries(rows).last < boundaries(cycle).first)
        .map(rows => rows[0]!.occurrence)) + 1;
    let nextOccurrence = occurrence;
    if (!prior) while (reserved.has(first.side + ':' + nextOccurrence)) nextOccurrence++;
    const resolved = cycle.map(row => ({ ...row, occurrence: nextOccurrence }));
    const key = cycleKey(resolved[0]!);
    reserved.add(key);
    if (prior) addressed.add(key);
    replacements.push(...resolved.filter(row => !acceptedPhases.has(phaseKey(row))));
  }
  return [...previous.filter(row => !addressed.has(cycleKey(row))), ...replacements].sort((a, b) => a.source.frame - b.source.frame);
}
