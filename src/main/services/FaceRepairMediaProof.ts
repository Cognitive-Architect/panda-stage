import { lstat } from 'node:fs/promises';
import type { Project } from '../../domain/models/project';
import type { FaceRepairScope } from '../../shared/rehearsal-repair-api';
import { planRehearsalFaceRepair } from '../../domain/services/RehearsalFaceRepairPolicy';
import { MainProjectAssetReader } from './ExportPreparationService';
import { resolveMissingProjectAssetWatchPath } from './project-asset-path';
import { decodeRgbaPng } from './sprite-sheet-atlas';

/** The native policy has already proved that only the approved face key
 * changes. Require every differing output pixel to return to the same color
 * in both intact neighbors. Motion or occlusion can leave this inconclusive. */
export async function compareFaceRepairFrames(
  range: FaceRepairScope['range'], output: { width: number; height: number },
  read: (frame: number) => Promise<{ before?: Uint8Array; after?: Uint8Array }>,
  soundVerified: boolean,
) {
  const changedFrames: number[] = [];
  let checkedFrames = 0;
  const report = (verdict: 'improved' | 'no-gain' | 'uncertain') =>
    ({ verdict, checkedFrames, changedFrames, soundVerified });
  if (!soundVerified) return report('uncertain');
  const decode = (raw: Uint8Array | undefined) => {
    if (!raw) return;
    const image = decodeRgbaPng(raw, output.width * output.height);
    if (image.width !== output.width || image.height !== output.height) return;
    return Buffer.from(image.data.buffer, image.data.byteOffset, image.data.length);
  };
  async function neighbor(frame: number) {
    const pair = await read(frame);
    const original = decode(pair.before), repaired = decode(pair.after);
    if (!original || !repaired || !original.equals(repaired)) return;
    checkedFrames++;
    return original;
  }
  try {
    const left = await neighbor(range.startFrame - 1), right = await neighbor(range.endFrame + 1);
    if (!left || !right) return report('uncertain');
    for (let frame = range.startFrame; frame <= range.endFrame; frame++) {
      const pair = await read(frame);
      const before = decode(pair.before), after = decode(pair.after);
      if (!before || !after) return report('uncertain');
      let changed = false;
      for (let i = 0; i < before.length; i += 4) {
        const pixel = after.readUInt32LE(i);
        if (pixel === before.readUInt32LE(i) || (!before[i + 3] && !after[i + 3])) continue;
        if (pixel !== left.readUInt32LE(i) || pixel !== right.readUInt32LE(i)) return report('uncertain');
        changed = true;
      }
      if (changed) changedFrames.push(frame);
      checkedFrames++;
    }
    if (!changedFrames.length) return report('no-gain');
    return report(changedFrames.length === range.endFrame - range.startFrame + 1 ? 'improved' : 'uncertain');
  } catch { return report('uncertain'); }
}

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
