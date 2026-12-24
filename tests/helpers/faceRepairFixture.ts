import { CharacterService, ProjectSchema, frameTimeMs } from '../../src/domain';
import { upsertExpressionEventAtTime } from '../../src/domain/services/ExpressionEventService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { buildBoneFixture } from './boneTreeFixtures';
import { IDS } from '../unit/domain/testProject';
import type { FaceRepairScope } from '../../src/shared/rehearsal-repair-api';

export const originalSha256 = 'a'.repeat(64);
export const missingSha256 = 'b'.repeat(64);
export function buildFaceRepairFixture(originalHash = originalSha256, projectId: string = IDS.project) {
  const seed = buildBoneFixture();
  const partId = seed.partIds[0]!;
  let project = new CharacterService().setAdaptivePartsFaceBinding(seed.project, seed.characterId, { targetPartId: partId });
  project = ProjectSchema.parse({ ...project, id: projectId, assets: project.assets.map(row => row.id === IDS.assetChar
    ? { ...row, sha256: originalHash, relativePath: 'assets/original.png' } : row.id === IDS.assetChar2 ? { ...row, sha256: missingSha256, relativePath: 'assets/missing.png' } : row) });
  project = recordPartSourceEvidence(project, IDS.assetChar, originalHash,
    { use: 'project-use', decision: 'allowed', basis: 'Author verified original' });
  const service = new CharacterService();
  project = service.addExpression(project, seed.characterId, { name: '原脸', assetId: IDS.assetChar });
  project = service.addExpression(project, seed.characterId, { name: '缺件', assetId: IDS.assetChar2 });
  const actor = project.characters.find(row => row.id === seed.characterId)!;
  const original = actor.expressions![0]!, missing = actor.expressions![1]!;
  project = service.setDefaultExpression(project, seed.characterId, original.id);
  project = upsertExpressionEventAtTime(project, seed.shotId, seed.layerId, missing.id, frameTimeMs(5));
  project = upsertExpressionEventAtTime(project, seed.shotId, seed.layerId, original.id, frameTimeMs(9));
  const key = project.shots.find(row => row.id === seed.shotId)!.timelineEvents.find(row =>
    row.type === 'expression' && row.startMs === frameTimeMs(5))!;
  const scope: FaceRepairScope = { shotId: seed.shotId, layerId: seed.layerId, facePartId: partId,
    expressionEventId: key.id, originalAssetId: IDS.assetChar, originalSha256: originalHash,
    range: { startFrame: 5, endFrame: 8 }, tier: 'continuous', durableLocalBudget: true, maxAttempts: 3, maxElapsedMs: 60_000, maxCostMinor: 0 };
  return { project, scope, originalId: original.id, missingId: missing.id };
}

