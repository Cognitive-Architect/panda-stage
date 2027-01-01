import { reachableCompositionShots } from '../composition-playback';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import type { Shot } from '../models/shot';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';
import { materializeSharedSceneIntoShot } from './SharedSceneService';

const digest = (value: unknown) => bytesToHex(sha256(JSON.stringify(value)));
const inputs = ['shot', 'assets', 'cast', 'dialogue', 'scene'] as const;
export type ShotApproval = { status: 'approved' | 'review'; changed: (typeof inputs[number])[] };

function withoutReviewInk(shot: Shot | undefined) {
  return shot?.reviewMarks ? { ...shot, reviewMarks: undefined } : shot;
}

// Capture only the referenced catalogue, including media that cannot be
// copied between projects. This is a record of authored inputs, not a file audit.
export function captureShotInputs(project: Project, shot: Shot, observeAsset?: (asset: Project['assets'][number]) => void) {
  const assets: Project['assets'] = [];
  const dependencies = collectProjectResourceClosure(project, [{ kind: 'whole-shot', id: shot.id }],
    asset => assets.push(asset));
  const nested = reachableCompositionShots(project, [shot]);
  const nestedInputs = nested.map(content => {
    const inner = collectProjectResourceClosure({ ...project, shots: [...project.shots, content] },
      [{ kind: 'whole-shot', id: content.id }], asset => assets.push(asset));
    const definition = project.compositions?.find(item => item.content.id === content.id);
    return [content, definition?.width, definition?.height, definition?.crop,
      inner.characters, inner.animations, inner.voiceProfiles, inner.subtitleStyles];
  });
  if (observeAsset) assets.forEach(observeAsset);
  const scene = shot.sharedSceneLink?.sharedSceneId;
  return {
    shotId: shot.id,
    shot: digest(nested.length ? [withoutReviewInk(shot), nestedInputs] : withoutReviewInk(shot)),
    assets: digest(assets),
    cast: digest([dependencies.characters.map(character => {
      if (!character.importProvenance?.library) return character;
      const { library, ...provenance } = character.importProvenance;
      void library;
      return { ...character, importProvenance: provenance };
    }), dependencies.animations]),
    dialogue: digest([dependencies.voiceProfiles, dependencies.subtitleStyles]),
    scene: digest(scene ? project.sharedScenes?.find(s => s.id === scene)?.members ?? null : null),
  };
}

type ShotInputs = ReturnType<typeof captureShotInputs>;
export function changedShotInputs(record: ShotInputs, live: ShotInputs) {
  return inputs.filter(key => record[key] !== live[key]);
}

const approvals = new WeakMap<Project, Map<string, ShotApproval>>();

export function shotApproval(project: Project, shotId: string): ShotApproval | undefined {
  const record = project.shotFinals?.find(item => item.shotId === shotId);
  if (!record) return undefined;
  let cached = approvals.get(project);
  if (!cached) approvals.set(project, cached = new Map());
  const prior = cached.get(shotId);
  if (prior) return prior;
  const shot = project.shots.find(s => s.id === shotId);
  if (!shot) return undefined;
  const live = captureShotInputs(project, shot);
  const changed = changedShotInputs(record, live);
  const result: ShotApproval = { status: changed.length ? 'review' : 'approved', changed };
  cached.set(shotId, result);
  return result;
}

export function editShotApproval(project: Project, shotId: string, kind: 'finalize' | 'unlock'): Project {
  const shot = project.shots.find(s => s.id === shotId);
  if (!shot) throw new Error('找不到目标镜头。');
  const others = project.shotFinals?.filter(item => item.shotId !== shotId) ?? [];
  const result = { ...project };
  if (kind === 'finalize') {
    if (shotApproval(project, shotId)?.status === 'approved') return project;
    result.shotFinals = [...others, captureShotInputs(project, shot)];
  } else if (others.length) result.shotFinals = others;
  else delete result.shotFinals;
  return result;
}

export function approvedShotIds(project: Project): Set<string> {
  return new Set(project.shotFinals?.flatMap(({ shotId }) =>
    shotApproval(project, shotId)?.status === 'approved' ? [shotId] : []));
}

// A shared set may legitimately change its inherited layers. Only accept
// precisely the projection produced by the shared scene service, never a
// simultaneous local edit. A changed receipt remains locked pending review.
export function guardFinalShots(previous: Project, next: Project): void {
  if (!previous.shotFinals?.length) return;
  for (const { shotId } of previous.shotFinals) {
    const before = previous.shots.find(s => s.id === shotId);
    const after = next.shots.find(s => s.id === shotId);
    if (!before) continue;
    const takes = (project: Project) => project.shotTakes?.find(set => set.shotId === shotId);
    if (JSON.stringify(takes(previous)) !== JSON.stringify(takes(next))) assertShotEditable(previous, shotId);
    if (before === after || JSON.stringify(withoutReviewInk(before)) === JSON.stringify(withoutReviewInk(after))) continue;
    const sceneId = before.sharedSceneLink?.sharedSceneId;
    const scene = sceneId && next.sharedScenes?.find(item => item.id === sceneId);
    if (scene && JSON.stringify(withoutReviewInk(materializeSharedSceneIntoShot(before, scene))) === JSON.stringify(withoutReviewInk(after))) continue;
    assertShotEditable(previous, shotId);
  }
}
