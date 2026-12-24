import { lstat } from 'node:fs/promises';
import type { Project } from '../../domain/models/project';
import type { FaceRepairScope } from '../../shared/rehearsal-repair-api';
import { planRehearsalFaceRepair } from '../../domain/services/RehearsalFaceRepairPolicy';
import { MainProjectAssetReader } from './ExportPreparationService';
import { resolveMissingProjectAssetWatchPath } from './project-asset-path';

/** Confirm an actual missing contained leaf, not a permission error or an
 * out-of-tree path. A verified registration alone cannot prove source bytes. */
export async function verifyFaceRepairMedia(root: string, project: Project, focus: FaceRepairScope) {
  const { missing, original } = planRehearsalFaceRepair(project, focus);
  const absentPath = await resolveMissingProjectAssetWatchPath(root, missing.relativePath);
  if (!absentPath) throw new Error('缺件目录无法核验。');
  const absent = () => lstat(absentPath).then(() => false, error => error?.code === 'ENOENT');
  if (!await absent()) throw new Error('原表情文件并非确定缺失。');
  await new MainProjectAssetReader().read(root, project, original);
  if (!await absent()) throw new Error('原表情文件在核验期间已恢复。');
}
