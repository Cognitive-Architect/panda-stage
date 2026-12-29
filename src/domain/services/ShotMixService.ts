import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { ShotMixInputSchema } from '../models/shotMix';
import { shotAudition } from '../scene/shotAudition';
import { combineMixLayers } from '../scene/shotMixLayers';
import { findShotAlternatives, tryShotAlternative } from '../scene/shotMixAlternatives';
import { performanceCheckpoints } from '../scene/performanceReview';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { shotTakeOverrides } from './RehearsalChanges';
import { captureShotInputs } from './ShotFinalService';
import { editShotTake } from './ShotTakeService';
import { recordingPermission } from '../models/eventSound';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';

const same = (a: unknown, b: unknown) => stableReceiptJson([a]) === stableReceiptJson([b]);
const layerEvents = (shot: Shot, id: string) => shot.timelineEvents.filter(e => 'layerId' in e && e.layerId === id);
function changedLayers(a: Shot, b: Shot) {
  return [...new Set([...a.layers, ...b.layers].map(l => l.id))].filter(id =>
    !same(a.layers.find(l => l.id === id), b.layers.find(l => l.id === id)) ||
    !same(layerEvents(a, id), layerEvents(b, id)));
}

function reviewMix(project: Project, a: Shot, b: Shot, affected: string[], reasons: Set<string>) {
  if (project.shotFinals?.some(s => s.shotId === a.id)) reasons.add('已定稿');
  if (a.sharedSceneLink) reasons.add('共享场景');
  if (!same(a.dialogues,b.dialogues) || !same(a.creativeIntents,b.creativeIntents) ||
      a.durationMs !== b.durationMs) reasons.add('剧情或节拍有变化');
  for (const note of project.arsenalNotes ?? []) {
    if (note.version.shotId === a.id && (!note.layerId || affected.includes(note.layerId)) &&
      (note.category === 'protect' || note.category === 'choice')) reasons.add('已有场记 · ' + note.text);
  }
  const linked = new Set(affected);
  const checks = new Set<string>();
  for (const layer of [...a.layers,...b.layers]) {
    if (layer.parentLayerId && affected.includes(layer.parentLayerId) || layer.maskTargets?.some(id => affected.includes(id)) ||
        layer.contactPasses?.some(pass => pass.handoffTiming &&
          [pass.handoffTiming.first.actorId,pass.handoffTiming.second.actorId].some(id => affected.includes(id)))) {
      linked.add(layer.id);
    }
    if (affected.includes(layer.id) && layer.parentLayerId) linked.add(layer.parentLayerId);
  }
  for (const id of affected) {
    const before = a.layers.find(l => l.id === id), after = b.layers.find(l => l.id === id);
    if (before?.locked) reasons.add('图层已锁定 · ' + before.name);
    if (before?.source.kind === 'character' || after?.source.kind === 'character') {
      checks.add('身份衣着'); checks.add('地面支撑');
      if (before?.source.kind !== 'character' || after?.source.kind !== 'character' ||
        before.source.characterId !== after.source.characterId) reasons.add('换演员或出场');
    }
    if (!same(before?.endEffectorLocks, after?.endEffectorLocks)) reasons.add('末端锁有变化');
    if (a.creativeIntents?.some(row => 'layerId' in row && row.layerId === id)) reasons.add('已编排的表演');
    checks.add('画风比例'); checks.add('遮挡');
    if (before?.shotMotion || after?.shotMotion || linked.size > affected.length || after?.contactPasses?.length)
      checks.add('动作握点');
  }
  for (const layer of a.layers) if (linked.has(layer.id) && layer.locked && !affected.includes(layer.id))
    reasons.add('连带锁定层 · ' + layer.name);
  const assets = new Set<string>();
  // Alternate takes still address layers outside this selection. Reading
  // those overrides against a reduced shot would discard its evidence.
  const scoped = { ...b, layers: b.layers.filter(l => linked.has(l.id)), sharedSceneLink: undefined };
  collectProjectResourceClosure({ ...project, shots: [scoped], shotTakes: undefined }, [{ kind: 'whole-shot', id: b.id }],
    image => { if (image.kind === 'image') assets.add(image.id); });
  const evidence = [...assets].map(id => {
    const { name, status } = readImageSourceEvidence(project, id, 'project-use');
    return { id, name, version: project.assets.find(asset => asset.id === id)!.sha256, status };
  });
  const audio = new Set(b.audioClips.filter(clip => !a.audioClips.some(c => same(c,clip))).map(clip => clip.assetId));
  const sounds = project.assets.flatMap(asset => asset.kind === 'audio' && audio.has(asset.id) ? [{
    id: asset.id, name: asset.name, version: asset.sha256, status: recordingPermission(project,asset),
  }] : []);
  if ([...evidence,...sounds].some(row => row.status === 'restricted')) reasons.add('来源限制工程使用');
  const frames = performanceCheckpoints(b, project.fps).filter(row => row.layers.some(id => linked.has(id)));
  return { checks: [...checks], linked: [...linked], evidence, sounds, frames };
}

export function planShotMix(project: Project, shotId: string, raw: unknown) {
  const input = ShotMixInputSchema.parse(raw);
  const pair = shotAudition(project, shotId, input.source);
  if (!pair) throw Error('来源已变化，请重新对照。');
  const a = pair.a.shot, b = pair.b.shot;
  const { shot: mixed, reasons, locks } = combineMixLayers(project, a, b, input);
  const shot = input.missing ? tryShotAlternative(project, mixed, input.missing) : mixed;
  const alternatives = input.missing ? findShotAlternatives(project, input.missing) : undefined;
  if (input.missing?.method && a.creativeIntents?.length) reasons.add('有明确表演意图');
  const candidate = ProjectSchema.safeParse({ ...project, shots: project.shots.map(s => s === a ? shot : s) });
  if (!candidate.success) throw Error('这组搭配有未对齐的引用，请一起选中关联部件或另选动作。');
  const proposed = candidate.data.shots.find(s => s.id === a.id)!;
  const affected = changedLayers(a, proposed);
  const review = reviewMix(project, a, proposed, affected, reasons);
  const set = project.shotTakes?.find(s => s.shotId === shotId);
  const sourceName = input.source.kind === 'take' ? set!.takes.find(t => t.id === input.source.id)!.name : b.name;
  const signature = bytesToHex(sha256(stableReceiptJson([project.id, project.fps, input, sourceName, set?.activeId,
    captureShotInputs({ ...project, shotTakes: undefined }, a), captureShotInputs({ ...pair.b.project, shotTakes: undefined }, b), [...reasons], review.evidence, review.sounds])));
  const changes = shotTakeOverrides(a, proposed);
  return { project: candidate.data, sourceName, signature, locks, affected, alternatives, changed: changes.length > 0, ...review,
    reasons: [...reasons], reviewOnly: reasons.size > 0 };
}

/** Store a third, reversible take before activation. Both sides retain
 * independently rebasable overrides, including on reopen. */
export function adoptShotMix(project: Project, shotId: string, raw: unknown, signature: string, name: string, activate: boolean) {
  const plan = planShotMix(project, shotId, raw);
  if (plan.signature !== signature) throw Error('镜头、保护或来源已变化，请重新对照。');
  if (activate && plan.reviewOnly) throw Error('含保护内容，请另存镜头方案。');
  if (!plan.changed) throw Error('本次未选中变化。');
  const base = project.shots.find(s => s.id === shotId)!;
  const proposed = plan.project.shots.find(s => s.id === shotId)!;
  const sets = project.shotTakes ?? [];
  const old = sets.find(row => row.shotId === shotId);
  const activeId = old?.activeId ?? crypto.randomUUID();
  const prior = old?.takes ?? [{ id: activeId, name: '原版', overrides: [] }];
  if (!name.trim() || prior.some(t => t.name === name.trim())) throw Error('请给新方案取一个未使用的名称。');
  const mix = { ...ShotMixInputSchema.parse(raw), signature, sourceName: plan.sourceName, affected: plan.affected,
    ...(plan.sounds.length ? { sounds: plan.sounds.map(({ id, version }) => ({ id, version })) } : {}),
    reasons: plan.reasons, images: plan.evidence.map(({ id, version }) => ({ id, version })) };
  const take = { id: crypto.randomUUID(), name: name.trim(), overrides: shotTakeOverrides(base, proposed), mix };
  const saved = ProjectSchema.parse({ ...project, shotTakes: [...sets.filter(row => row.shotId !== shotId),
    { shotId, activeId, takes: [...prior, take] }] });
  return activate ? editShotTake(saved, shotId, { kind: 'switch', takeId: take.id }) : saved;
}
