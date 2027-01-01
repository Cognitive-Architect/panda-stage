import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { buildImportedProjectCandidate, collectProjectResourceClosure, type PlannedAssetTransfer } from '../../domain/services/ProjectResourceImportPlanner';
import { readImageSourceEvidence, recordPartSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import type { Project } from '../../domain/models/project';
import type { EpisodeCompileCreateRequest } from '../../shared/episode-production';
import { MediaInspectionService } from './MediaInspectionService';
import type { OwnedTreeLedger } from './owned-directory';
import { isInsideDirectory, resolveProjectAssetPath } from './project-asset-path';
import { ProjectService } from './ProjectService';
import { queryWindowsFileAvailability } from './windows-volume';
import { copyScopedSelectedSource, readScopedSelectedSourceBytes, SelectedSourceChangedError } from './selected-source-version';

type Submission = Extract<EpisodeCompileCreateRequest['action'], { kind: 'submit' }>;

/** Read the selected saved definitions only. The same resource planner used by
 * cross-project imports remaps private actor assets, poses, actions and voices. */
export async function prepareEpisodeCast(source: NonNullable<Submission['castSource']>, sheet: Submission['sheet'],
  target: { project: Project; projectRoot: string; assertImportedRoot: () => void }, ledger: OwnedTreeLedger,
  check: (file?: string) => void, authorize: (file: string, lexicalOnly: boolean) => void, maxDocumentSize: number) {
  const requested = new Set(sheet.shots.flatMap(row => Object.values(row.scene?.cast ?? {})
    .flatMap(slot => slot === 'skip' ? [] : [slot.characterId])));
  if (!requested.size) return;
  const manifest = await readScopedSelectedSourceBytes(path.join(source.projectRoot, 'project.json'), authorize, maxDocumentSize);
  if (createHash('sha256').update(manifest.bytes).digest('hex') !== source.sha256) throw new SelectedSourceChangedError();
  const { project } = await new ProjectService().openReadOnly(source.projectRoot, manifest.bytes);
  if (project.id !== source.projectId) throw new SelectedSourceChangedError();
  const selections = project.characters.filter(actor => requested.has(actor.id))
    .map(actor => ({ kind: 'character' as const, id: actor.id }));
  const imports = selections.map(selection => ({ selection, closure: collectProjectResourceClosure(project, [selection]) }));
  const inspection = new MediaInspectionService(true);
  const transferred = new Map<string, PlannedAssetTransfer>();
  const assertDestination = () => { target.assertImportedRoot(); check(); };
  const available = [];
  for (const { selection, closure } of imports) {
    if (closure.issues.length || closure.assets.some(asset => asset.kind !== 'image' || !asset.sha256 ||
      readImageSourceEvidence(project, asset.id, 'project-use').status === 'restricted')) continue;
    for (const asset of closure.assets) {
      if (transferred.has(asset.id)) continue;
      const original = path.resolve(source.projectRoot, asset.relativePath);
      if (asset.kind !== 'image' || !asset.sha256 || !isInsideDirectory(path.join(source.projectRoot, 'assets'), original)) break;
      check(original);
      if (!lstatSync(path.dirname(original), { throwIfNoEntry: false })) break;
      authorize(original, true);
      if (await queryWindowsFileAvailability(original) !== 'local') break;
      authorize(original, true);
      const selected = await resolveProjectAssetPath(source.projectRoot, asset.relativePath);
      if (!selected) break;
      const targetId = randomUUID();
      const targetRelativePath = 'assets/' + targetId + path.extname(asset.relativePath);
      const destination = path.join(target.projectRoot, targetRelativePath);
      // Keep the selected path and the verified physical path in scope through
      // publication. A junction must not discard its own access restrictions.
      await copyScopedSelectedSource(original, destination, (file, lexicalOnly) => {
        authorize(file, lexicalOnly);
        if (!lexicalOnly && file === original && realpathSync.native(file) !== selected) throw new SelectedSourceChangedError();
      }, assertDestination, {
        expectedSha256: asset.sha256, onOwnedFile: (file, identity) => ledger.trackFile(file, identity),
        onUnverifiedFile: file => ledger.forgetFile(file),
      });
      ledger.assertFile(destination);
      const image = await inspection.inspect(destination, asset.mimeType);
      ledger.assertFile(destination);
      if (image.kind !== 'image' || image.mimeType !== asset.mimeType || image.width !== asset.width || image.height !== asset.height)
        throw new SelectedSourceChangedError();
      transferred.set(asset.id, { sourceAsset: asset, targetId, reused: false, targetRelativePath, sha256: asset.sha256 });
    }
    if (closure.assets.every(asset => transferred.has(asset.id))) available.push(selection);
  }
  manifest.assertCurrentSync();
  assertDestination();
  if (!available.length) return;
  const closure = collectProjectResourceClosure(project, available);
  const candidate = buildImportedProjectCandidate({
    sourceProject: project, targetProject: target.project, closure, selections: available,
    plannedAssets: closure.assets.map(asset => transferred.get(asset.id)!),
    createId: randomUUID, updatedAtIso: target.project.updatedAt,
  });
  // Preserve restrictions on the same bytes without granting new rights.
  let imported = candidate.project;
  for (const asset of closure.assets) {
    for (const use of ['adaptation', 'external-distribution'] as const) {
      const { evidence } = readImageSourceEvidence(project, asset.id, use);
      if (evidence?.declaration.decision === 'restricted') imported = recordPartSourceEvidence(
        imported, candidate.assetIdMap.get(asset.id)!, asset.sha256!, evidence.declaration, evidence.recordedAt);
    }
  }
  const mapped = structuredClone(sheet);
  for (const row of mapped.shots) {
    for (const ref of row.references ?? []) {
      if (ref.kind === 'character') ref.id = candidate.characterIdMap.get(ref.id) ?? ref.id;
      if (ref.kind === 'assembly') {
        const local = candidate.characterIdMap.get(ref.characterId);
        if (local && ref.id === ref.characterId) ref.id = local;
        if (local) ref.characterId = local;
      }
    }
    // Resolve against the original cast slots, before replacing their owner IDs.
    for (const request of row.requirements ?? []) {
      if (request.kind === 'voice' && request.edit) {
        request.edit.voiceProfileId = candidate.voiceProfileIdMap.get(request.edit.voiceProfileId) ?? request.edit.voiceProfileId;
      }
      if (request.kind !== 'expression' && request.kind !== 'reaction' && request.kind !== 'action') continue;
      const layer = request.edit?.layer;
      if (!layer || typeof layer === 'string' || !('cast' in layer)) continue;
      const owner = row.scene?.cast?.[layer.cast];
      if (!owner || owner === 'skip') continue;
      if (request.kind === 'action') {
        if (request.edit && typeof request.edit.action === 'string')
          request.edit.action = candidate.characterActionIdMaps.get(owner.characterId)?.get(request.edit.action) ?? request.edit.action;
      } else if (request.edit) {
        request.edit.expressionId = candidate.characterExpressionIdMaps.get(owner.characterId)?.get(request.edit.expressionId) ?? request.edit.expressionId;
      }
    }
    for (const slot of Object.values(row.scene?.cast ?? {})) {
      if (slot === 'skip') continue;
      if (slot.expressionId) slot.expressionId = candidate.characterExpressionIdMaps.get(slot.characterId)?.get(slot.expressionId) ?? slot.expressionId;
      slot.characterId = candidate.characterIdMap.get(slot.characterId) ?? slot.characterId;
    }
  }
  return {
    project: imported, sheet: mapped,
    sourceActionIds: new Map([...candidate.characterActionIdMaps.values()]
      .flatMap(ids => [...ids].map(([from, to]) => [to, from] as const))),
    cast: available.map(({ id }) => ({ sourceId: id, characterId: candidate.characterIdMap.get(id)! })),
    media: closure.assets.map(asset => ({
      key: 'cast-' + asset.id, assetId: candidate.assetIdMap.get(asset.id)!, sourceId: asset.id,
      sha256: asset.sha256!, kind: asset.kind, sourceName: path.basename(asset.relativePath),
      sourceAuthorization: readImageSourceEvidence(project, asset.id, 'project-use').status, importStatus: 'imported',
    })),
  };
}
