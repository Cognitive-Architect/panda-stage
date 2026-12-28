import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { ProjectService } from '../services/ProjectService';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { HashService } from '../services/HashService';
import { isInsideDirectory, resolveProjectAssetPath } from '../services/project-asset-path';
import { matchesSelectedSourceSync, selectedSourceVersion } from '../services/selected-source-version';
import { queryWindowsFileAvailability } from '../services/windows-volume';

import type { Project } from '../../domain/models/project';
import type { ArsenalActorWorkScope, ArsenalRelatedScope, ArsenalRelatedUse } from '../../shared/fla-library-api';

/** Saved-project co-occurrence only. No inferred matching by name, generated
 * derivative, or claim that the director actually watched/listened. */
export function relatedUseInSavedShot(project: Project, scope: ArsenalRelatedScope,
  first: string, second: string): ArsenalRelatedUse | undefined {
  if (project.id !== scope.projectId || first === second) return;
  const shot = project.shots.find(row => row.id === scope.shotId);
  if (!shot) return;
  const match = (digest: string) => {
    const assets = new Map(project.assets.filter(asset => asset.sha256 === digest).map(asset => [asset.id, asset]));
    const objects = [
      ...shot.layers.flatMap(layer => layer.source.kind === 'asset' && layer.visible && layer.opacity > 0 &&
        assets.get(layer.source.assetId)?.kind === 'image' ? [{ id: layer.id, assetId: layer.source.assetId }] : []),
      ...shot.audioClips.flatMap(clip => !clip.muted && clip.volume > 0 && clip.endMs > clip.startMs &&
        assets.get(clip.assetId)?.kind === 'audio' ? [{ id: clip.id, assetId: clip.assetId }] : []),
    ];
    return objects.length === 1 ? objects[0] : undefined;
  };
  const source = match(first), target = match(second);
  if (!source || !target) return;
  return { projectId: project.id, shotId: shot.id, revision: scope.revision,
    sourceAssetId: source.assetId, sourceObjectId: source.id, targetAssetId: target.assetId, targetObjectId: target.id };
}

type Tracked = { project: Project; revision: number; openInstanceId?: number; dirty: boolean };
export type ArsenalRelatedUseProof = { receipt: ArsenalRelatedUse; localNow(): Promise<boolean>; stillCurrent(): boolean };
const projectDigest = (project: Project) => createHash('sha256').update(stableReceiptJson(project)).digest('hex');

/** Shared authority for an exact currently open saved Project. A same-ID
 * editor-supplied catalog is not sufficient. Callers add only selected media
 * pins as necessary and recheck before publishing a receipt. */
export function createVerifiedSavedProject(projects: Pick<ProjectService, 'openReadOnly'>,
  tracked: (root: string) => Tracked | null) {
  return async (scope: ArsenalActorWorkScope) => {
    if (!path.isAbsolute(scope.projectRoot)) return;
    const current = () => {
      const live = tracked(scope.projectRoot);
      return live && !live.dirty && live.project.id === scope.projectId &&
        live.revision === scope.revision && live.openInstanceId === scope.openInstanceId ? live.project : undefined;
    };
    const start = current();
    if (!start) return;
    const expectedProject = projectDigest(start);
    try {
      const root = await realpath(scope.projectRoot);
      if (root !== path.resolve(scope.projectRoot)) return;
      const documentFile = path.join(root, 'project.json');
      if (await queryWindowsFileAvailability(documentFile) !== 'local') return;
      const documentStat = await lstat(documentFile, { bigint: true });
      if (!documentStat.isFile() || await realpath(documentFile) !== documentFile) return;
      const documentVersion = selectedSourceVersion(documentStat);
      const project = (await projects.openReadOnly(root)).project;
      if (projectDigest(project) !== expectedProject) return;
      const pins = [{ file: documentFile, version: documentVersion }];
      const localNow = async () => (await Promise.all(pins.map(pin => queryWindowsFileAvailability(pin.file))))
        .every(value => value === 'local');
      const stillCurrent = () => {
        try {
          const live = current();
          return !!live && projectDigest(live) === expectedProject && realpathSync(root) === root &&
            pins.every(pin => matchesSelectedSourceSync(pin.file, pin.version, pin.file));
        } catch { return false; }
      };
      return await localNow() && stillCurrent() ? { project, root, localNow, stillCurrent,
        retainPin: (file: string, version: string) => pins.push({ file, version }) } : undefined;
    } catch { return; }
  };
}
export type ArsenalVerifiedProject = NonNullable<Awaited<ReturnType<ReturnType<typeof createVerifiedSavedProject>>>>;
export type ArsenalProjectVerifier = ReturnType<typeof createVerifiedSavedProject>;

/** Bind the actual saved document and the two exact managed media files. Never
 * scan the entire project or trust an editor-supplied same-ID catalog. */
export function createVerifiedRelatedUse(projects: Pick<ProjectService, 'openReadOnly'>,
  tracked: (root: string) => Tracked | null) {
  const verify = createVerifiedSavedProject(projects, tracked);
  return async (scope: ArsenalRelatedScope, first: string, second: string): Promise<ArsenalRelatedUseProof | undefined> => {
    const pinned = await verify(scope);
    if (!pinned) return;
    try {
      const { project: saved, root, localNow, stillCurrent, retainPin } = pinned;
      const receipt = relatedUseInSavedShot(saved, scope, first, second);
      if (!receipt) return;
      for (const [assetId, digest] of [[receipt.sourceAssetId, first], [receipt.targetAssetId, second]] as const) {
        const asset = saved.assets.find(row => row.id === assetId);
        if (!asset || asset.sha256 !== digest) return;
        const candidate = path.resolve(root, asset.relativePath);
        if (!isInsideDirectory(path.join(root, 'assets'), candidate) ||
            await queryWindowsFileAvailability(candidate) !== 'local') return;
        const resolved = await resolveProjectAssetPath(root, asset.relativePath);
        if (!resolved || resolved !== candidate) return;
        const info = await lstat(resolved, { bigint: true });
        if (!info.isFile() || info.size <= 0n) return;
        const version = selectedSourceVersion(info);
        if ((await new HashService().hashFile(resolved, undefined, version)).hex !== digest) return;
        retainPin(resolved, version);
      }
      if (!await localNow()) return;
      return stillCurrent() ? { receipt, localNow, stillCurrent } : undefined;
    } catch { return; }
  };
}
