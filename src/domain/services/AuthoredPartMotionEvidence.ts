import { semanticSlotFromC02Role } from '../character-semantic-slots';
import { resolveCharacterPartVisualSource, type AdaptivePartsCharacter, type CharacterPart, type ImageAsset } from '../models';
import type { Project } from '../models/project';

type Bounds = { x: number; y: number; width: number; height: number };
type Observation = {
  readonly key: string;
  readonly source: string;
  readonly frame: number;
  readonly stage: string;
  readonly bounds: Bounds;
};
type Pose = {
  readonly actor: AdaptivePartsCharacter;
  readonly parts: Map<string, { part: CharacterPart; observation: Observation } | null>;
};
type HandSlot = 'hand.L' | 'hand.R';

export interface AuthoredHandMotionEvidence {
  readonly status: 'unknown' | 'co-motion-hypothesis' | 'correction-conflict';
  readonly reason: string;
  /** Actual retained source-frame observations, not an interpolated clip. */
  readonly sourceFrames?: readonly number[];
  readonly candidateSlot?: HandSlot;
  readonly anchorPartId?: string;
  readonly armMotionRelativeToTorsoPx?: number;
  readonly relativeMotionResidualPx?: number;
  readonly otherArmResidualPx?: number;
}

function observation(part: CharacterPart, images: ReadonlyMap<string, ImageAsset>): Observation | undefined {
  if (!part.visible || part.source.kind !== 'source-instance' || !part.source.semanticReuseKey) return;
  const source = /^fla:([a-f0-9]{64}):occ-[a-f0-9]{24,64}$/u.exec(part.source.sourceId)?.[1];
  const bounds = part.source.semanticBounds;
  const visual = resolveCharacterPartVisualSource(part);
  if (!source || !bounds || visual.kind !== 'image') return;
  const image = images.get(visual.assetId);
  const { sourceWidth, sourceHeight, crop, exportScale } = visual.imageMapping;
  // Native FLA part isolation records the original full-stage alpha bounds.
  // A replacement/crop/graphic or an unverified legacy thumbnail cannot act
  // as another frame of this retained authored observation.
  if (image?.sha256 !== bounds.imageSha256 || image.width !== sourceWidth || image.height !== sourceHeight ||
      exportScale !== 1 || crop.x !== 0 || crop.y !== 0 || crop.width !== sourceWidth || crop.height !== sourceHeight ||
      bounds.x + bounds.width > sourceWidth || bounds.y + bounds.height > sourceHeight) return;
  return { key: part.source.semanticReuseKey, source, frame: part.source.sourcePoseFrame,
    stage: `${sourceWidth}x${sourceHeight}`, bounds };
}

const center = (rect: Bounds) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
const relative = (a: Bounds, b: Bounds) => { const p = center(a), q = center(b); return { x: p.x - q.x, y: p.y - q.y }; };
function movementRelativeTo(a: readonly Bounds[], b: readonly Bounds[]) {
  const positions = a.map((rect, i) => relative(rect, b[i]!));
  let total = 0;
  for (let i = 1; i < positions.length; i++) total += Math.hypot(positions[i]!.x - positions[i - 1]!.x, positions[i]!.y - positions[i - 1]!.y);
  return total;
}
function gap(a: Bounds, b: Bounds) {
  return Math.hypot(Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width), Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height));
}

function role(actor: AdaptivePartsCharacter, part: CharacterPart) {
  const recorded = actor.semanticSlotRoles?.[part.partId];
  return semanticSlotFromC02Role(recorded) ?? recorded;
}

/** Weak co-motion clue on three consecutive, independently retained native
 * source poses. Comparing against both known forearms and a known torso
 * removes whole-stage translation and avoids treating an authored name or a
 * nearby static part as motion evidence. It does not recognize anatomy, a
 * wrist contact, or prove that a sleeve/accessory is a hand. No data writes. */
export function authoredHandMotionEvidence(project: Project, actor: AdaptivePartsCharacter): Map<string, AuthoredHandMotionEvidence> {
  const result = new Map<string, AuthoredHandMotionEvidence>();
  if (!actor.parts.some(part => part.source.kind === 'source-instance' && part.source.semanticReuseKey)) return result;
  const images = new Map(project.assets.flatMap(asset => asset.kind === 'image' ? [[asset.id, asset] as const] : []));
  const current = actor.parts.flatMap(part => { const sample = observation(part, images); return sample ? [{ part, observation: sample }] : []; });
  // Keep existing name/geometry/role binding unchanged; this is a secondary,
  // optional clue only. Missing observations are not negative role evidence.
  for (const part of actor.parts) if (part.visible && part.source.kind === 'source-instance' && part.source.semanticReuseKey) {
    result.set(part.partId, { status: 'unknown', reason: '缺少同一原件连续原画格或确认参照，运动用途待核对' });
  }
  const anchorRoles = ['torso', 'lowerArm.L', 'lowerArm.R'] as const;
  const anchors = anchorRoles.map(slot => {
    const rows = actor.parts.filter(part => role(actor, part) === slot);
    if (rows.length !== 1) return;
    return current.find(row => row.part.partId === rows[0]!.partId);
  });
  const [torso, left, right] = anchors;
  if (!torso || !left || !right) return result;
  const { source, frame, stage } = torso.observation;
  const anchorKeys = [torso, left, right].map(row => row.observation.key);
  if (new Set(anchorKeys).size !== 3 || [left, right].some(row =>
    row.observation.source !== source || row.observation.stage !== stage || row.observation.frame !== frame)) return result;
  const currentKeys = new Set(current.filter(row => row.observation.source === source && row.observation.stage === stage).map(row => row.observation.key));
  const poses = new Map<number, Pose | null>();
  for (const candidate of project.characters) {
    if (candidate.mode !== 'adaptive-parts') continue;
    const parts: Pose['parts'] = new Map();
    for (const part of candidate.parts) {
      if (part.source.kind !== 'source-instance' || !part.source.semanticReuseKey || !currentKeys.has(part.source.semanticReuseKey)) continue;
      const key = part.source.semanticReuseKey;
      const sample = observation(part, images);
      // Duplicate keys (including a stale appearance) in a pose are not
      // resolved by display name, order, or selecting the first record.
      if (parts.has(key) || !sample || sample.source !== source || sample.stage !== stage || Math.abs(sample.frame - frame) > 2) parts.set(key, null);
      else parts.set(key, { part, observation: sample });
    }
    const poseFrame = parts.get(anchorKeys[0]!)?.observation.frame;
    if (poseFrame === undefined || anchorKeys.some((key, i) => {
      const row = parts.get(key);
      const assignment = row && role(candidate, row.part);
      return !row || row.observation.frame !== poseFrame || (assignment && assignment !== anchorRoles[i]);
    })) continue;
    poses.set(poseFrame, poses.has(poseFrame) ? null : { actor: candidate, parts });
  }

  for (const row of current) {
    const { part, observation: sample } = row;
    if (anchorKeys.includes(sample.key)) { result.delete(part.partId); continue; }
    if (sample.source !== source || sample.stage !== stage || sample.frame !== frame) continue;
    // Prefer the adjacent history ending at the currently selected source
    // pose; if unavailable, a window containing the selected pose can prove
    // the same local clue. Do not bridge missing or ambiguous frames.
    const window = [frame - 2, frame - 1, frame].map(start => [start, start + 1, start + 2])
      .find(frames => frames.every(at => {
        const pose = poses.get(at), member = pose?.parts.get(sample.key);
        return !!member && member.observation.frame === at && (at !== frame || pose?.actor.id === actor.id);
      }));
    if (!window) continue;
    const entries = window.map(at => poses.get(at)!);
    const members = entries.map(pose => pose.parts.get(sample.key)!);
    const assignments = new Set(members.flatMap((member, i) => {
      const assignment = role(entries[i]!.actor, member.part);
      return assignment ? [assignment] : [];
    }));
    if (assignments.size > 1) {
      result.set(part.partId, { status: 'correction-conflict', reason: '同源画格已有冲突的用途确认，需人工核对', sourceFrames: window });
      continue;
    }
    const partBounds = members.map(member => member.observation.bounds);
    const torsoBounds = entries.map(pose => pose.parts.get(anchorKeys[0]!)!.observation.bounds);
    const armBounds = [1, 2].map(i => entries.map(pose => pose.parts.get(anchorKeys[i]!)!.observation.bounds));
    const residuals = armBounds.map(bounds => movementRelativeTo(partBounds, bounds));
    const supports = armBounds.flatMap((bounds, i) => {
      const extent = Math.max(...bounds.map(rect => Math.max(rect.width, rect.height)));
      const motion = movementRelativeTo(bounds, torsoBounds);
      const residual = residuals[i]!, other = residuals[1 - i]!;
      // Require a small distal candidate near the arm throughout and a
      // discernible independent arm motion. Both arms moving together or
      // merely sharing global translation is not a side-specific clue.
      if (motion < Math.max(4, extent * 0.15) || residual > Math.max(1.5, motion * 0.2) ||
          other - residual < Math.max(3, motion * 0.4) ||
          !bounds.every((arm, j) => {
            const local = partBounds[j]!;
            return local.width * local.height <= arm.width * arm.height * 1.5 &&
              gap(local, arm) <= Math.max(2, Math.max(arm.width, arm.height) * 0.25);
          })) return [];
      return [{ i, motion, residual, other }];
    });
    if (supports.length !== 1) {
      result.set(part.partId, { status: 'unknown', reason: '三画格已核对，未发现可区分左右前臂的近邻共同移动', sourceFrames: window });
      continue;
    }
    const hit = supports[0]!, slot: HandSlot = hit.i === 0 ? 'hand.L' : 'hand.R';
    const conflicting = [...assignments].some(assignment => assignment !== slot);
    result.set(part.partId, { status: conflicting ? 'correction-conflict' : 'co-motion-hypothesis', candidateSlot: slot,
      reason: conflicting ? '运动线索与已有用途确认不同，保留确认并人工核对' : '近邻共同移动线索；手、袖口或配件仍需人工区分',
      sourceFrames: window, anchorPartId: hit.i === 0 ? left.part.partId : right.part.partId,
      armMotionRelativeToTorsoPx: hit.motion, relativeMotionResidualPx: hit.residual, otherArmResidualPx: hit.other });
  }
  return result;
}
