import { AutoRigWorkerFailure, runAutoRigTask } from './AutoRigWorkerClient';
import { stableReceiptJson } from '../../../domain/scene/stable-receipt-json';
import { ProjectSchema } from '../../../domain/models/project';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyAutoRigPlan, planPartAutoRig } from '../../../domain/services/AutoRigPartPlanService';
import { CharacterService } from '../../../domain/services/CharacterService';
import { LayerService } from '../../../domain/services/LayerService';
import { assertShotEditable } from '../../../domain/models/shotFinal';
import { DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT, type CharacterPart } from '../../../domain/models/character';
import { adaptiveCharacterSourceAnchor } from '../../../domain/selectors/visualParts';
import { queryWindowsFileAvailability } from '../windows-volume';
import { AssetCanvasImageService } from '../AssetCanvasImageService';
import type { Project } from '../../../domain/models/project';
import { AssetImportServiceError, type AssetImportCompletion, type AssetImportRevisionSnapshot, type AssetImportService } from '../AssetImportService';
import type { AutoRigJobService } from './AutoRigJobService';
import { selectedSourceVersion, splitSelectedSourceVersion } from '../selected-source-version';
import { maxFileBytes, type readLayeredPsd, type Omission } from './PsdRaster';
export { readLayeredPsd, decodePsdLayers } from './PsdRaster';

export interface LayeredPsdImportInput {
  readonly sourcePath: string;
  readonly expectedSourceVersion?: string;
  readonly layerPaths?: number[][];
  readonly appendLayerId?: string;
  readonly projectRoot: string;
  readonly project: Project;
  readonly shotId: string;
  readonly baseRevision: number;
  readonly openInstanceId: number;
  readonly operationId: string;
  readonly name: string;
}

export function assertPsdImportScope(input: Pick<LayeredPsdImportInput, 'projectRoot' | 'project' | 'shotId' | 'baseRevision' | 'openInstanceId'>,
  read: (root: string) => AssetImportRevisionSnapshot | null): void {
  const live = read(input.projectRoot);
  if (!live || live.openInstanceId !== input.openInstanceId || live.revision !== input.baseRevision ||
    live.project.id !== input.project.id || stableReceiptJson(ProjectSchema.parse(live.project)) !== stableReceiptJson(input.project)) {
    throw new Error('PSD 导入的工程或打开会话已变化，尚未读取原稿。');
  }
  assertShotEditable(live.project, input.shotId);
  if (!live.project.shots.some(row => row.id === input.shotId)) throw new Error('找不到目标镜头，尚未读取原稿。');
}

export type PsdImportReceipt = { characterId: string; layerId: string; matchedSlots: string[]; warnings: string[]; skinPartIds: string[]; omitted: Omission[] };

export async function readPsdFile(sourcePath: string, expectedVersion?: string, beforeRead?: () => void) {
  if (!path.isAbsolute(sourcePath) || path.extname(sourcePath).toLowerCase() !== '.psd') {
    throw new Error('需要明确选择本机的 .psd 文件。');
  }
  const selected = await lstat(sourcePath, { bigint: true });
  if (!selected.isFile()) throw new Error('请选择本机的普通 PSD 文件，不读取链接、设备或管道。');
  const version = selectedSourceVersion(selected);
  if (expectedVersion && version !== splitSelectedSourceVersion(expectedVersion).metadata) {
    throw Error('PSD 原稿已变化，请重新选择。');
  }
  if (await queryWindowsFileAvailability(sourcePath) !== 'local') throw Error('PSD 原稿尚未确认到件，请先取回。');
  beforeRead?.();
  const source = await open(sourcePath, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const status = await source.stat({ bigint: true });
    if (!status.isFile() || selectedSourceVersion(status) !== version || status.size < 26 || status.size > maxFileBytes) {
      throw new Error('PSD 文件发生变化或大小不受支持。');
    }
    const bytes = Buffer.alloc(Number(status.size));
    let cursor = 0;
    while (cursor < bytes.length) {
      const progress = await source.read(bytes, cursor, bytes.length - cursor, cursor);
      if (!progress.bytesRead) throw new Error('读取时图稿发生变化，请重试。');
      cursor += progress.bytesRead;
    }
    if (selectedSourceVersion(await source.stat({ bigint: true })) !== version) throw new Error('读取时图稿发生变化，请重试。');
    return bytes;
  } finally { await source.close(); }
}

type EncodedCut = ReturnType<typeof readLayeredPsd>['cuts'][number];
const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const same = (a: unknown, b: unknown) => stableReceiptJson(a) === stableReceiptJson(b);
const pathKey = (indices: readonly number[]) => indices.join('/');
const cutHash = (cut: EncodedCut) => createHash('sha256').update(cut.bytes).digest('hex');

function cutPart(cut: EncodedCut, assetId: string, partId: string, sourceId: string, drawOrder: number): CharacterPart {
  return { partId, source: { kind: 'manual', sourceId }, displayName: cut.name, assetId, visible: true, drawOrder,
    imageMapping: { sourceWidth: cut.width, sourceHeight: cut.height, crop: { x: 0, y: 0, width: cut.width, height: cut.height }, exportScale: 1 },
    restTransform: { ...identity, tx: cut.left, ty: cut.top } };
}

/** Only an explicitly addressed, still-unbound single occurrence can grow.
 * A shared, rigged or manually rearranged group must use a new assembly instead. */
function appendTarget(input: LayeredPsdImportInput, all: EncodedCut[], sourceSha256: string) {
  if (!input.appendLayerId) return;
  const project = input.project;
  const shot = project.shots.find(row => row.id === input.shotId)!;
  const layer = shot.layers.find(row => row.id === input.appendLayerId);
  const invalid = () => Error('所选分层组已装配、修改、复用或不是同一 PSD 原稿；请另建分层组。');
  if (!layer || layer.source.kind !== 'character' || layer.locked || layer.scaleX !== 1 || layer.scaleY !== 1 || layer.rotationDeg !== 0 || layer.flipX ||
      Object.keys(layer).some(key => !['id','name','source','anchor','x','y','scaleX','scaleY','rotationDeg','opacity','visible','zIndex','locked','flipX'].includes(key))) throw invalid();
  const characterId = layer.source.characterId;
  const actor = project.characters.find(row => row.id === characterId);
  if (actor?.mode !== 'adaptive-parts' || !same(actor.sourceRootTransform, identity) ||
      Object.keys(actor).some(key => !['id','name','mode','defaultVoiceProfileId','defaultScale','defaultFlipX','sourceRootTransform','parts','subtitleStylePreference'].includes(key))) throw invalid();
  // Every external reference, including template/composition/Take/action or
  // attachment references, makes this local reassembly unsafe. Fail closed.
  const other = JSON.stringify({ ...project, characters: project.characters.filter(row => row.id !== actor.id),
    voiceProfiles: project.voiceProfiles.filter(row => row.id !== actor.defaultVoiceProfileId),
    shots: project.shots.map(row => row.id !== shot.id ? row : { ...row, layers: row.layers.filter(item => item.id !== layer.id) }) });
  if (other.includes(JSON.stringify(actor.id)) || other.includes(JSON.stringify(layer.id))) throw invalid();
  const catalog = new Map(all.map((cut, rank) => [pathKey(cut.layerPath), { cut, rank }]));
  const ranks = new Map<string, number>();
  let previous = -1;
  for (const part of actor.parts) {
    const asset = project.assets.find(row => row.id === part.assetId);
    if (!asset || asset.kind !== 'image' || asset.derivedSource?.origin !== 'psd-layer') throw invalid();
    const source = asset.derivedSource.psd;
    if (!source) throw invalid();
    const item = catalog.get(pathKey(source.layerPath));
    if (!item || source.sha256 !== sourceSha256 || asset.sha256 !== cutHash(item.cut) || item.rank <= previous ||
        part.source.kind !== 'manual' || !part.source.sourceId.startsWith('psd-layer:')) throw invalid();
    const expected = cutPart(item.cut, asset.id, part.partId, part.source.sourceId, part.drawOrder);
    if (!same(part, { ...expected, sourceRestTransform: expected.restTransform, staticAdjustment: DEFAULT_CHARACTER_PART_STATIC_ADJUSTMENT })) throw invalid();
    previous = item.rank;
    ranks.set(part.partId, item.rank);
  }
  return { actor, layer, ranks, catalog };
}

/** Existing independent imported image bytes, not merely their metadata. */
async function verifyAssemblyImages(project: Project, projectRoot: string, parts: readonly CharacterPart[]) {
  const canvas = new AssetCanvasImageService({ borrowValidatedProject: () => project });
  for (const part of parts) {
    const asset = project.assets.find(row => row.id === part.assetId);
    if (!asset || asset.kind !== 'image' || !(await canvas.read({ projectRoot, assetId: asset.id, sha256: asset.sha256 })).ok) {
      throw Error('原分层组已有画稿缺失或变化，请修复素材后再追加。');
    }
  }
}

export async function importLayeredPsd(input: LayeredPsdImportInput, assets: AssetImportService,
  settleRecoveredSave: AssetImportCompletion['settleRecoveredSave'],
  readScope: (root: string) => AssetImportRevisionSnapshot | null, autoRig?: Pick<AutoRigJobService, 'generateAndAttachBitmapSkin'>,
  lifecycle: { signal?: AbortSignal; capture?: (receipt: PsdImportReceipt) => void; removeTemporary?: typeof rm } = {}) {
  const checkActive = () => {
    lifecycle.signal?.throwIfAborted();
    assertPsdImportScope(input, readScope);
  };
  checkActive();
  const bytes = await readPsdFile(input.sourcePath, input.expectedSourceVersion, checkActive);
  checkActive();
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  const digest = input.expectedSourceVersion && splitSelectedSourceVersion(input.expectedSourceVersion).digest;
  if (digest && digest !== sourceSha256) throw Error('PSD 原稿已变化，请重新选择。');
  const decoded = await runAutoRigTask('psd-import', [bytes, input.appendLayerId ? undefined : input.layerPaths], {
    signal: lifecycle.signal, transferList: [bytes.buffer],
  });
  checkActive();
  const target = appendTarget(input, decoded.cuts, sourceSha256);
  if (target) {
    const wanted = new Set(input.layerPaths?.map(pathKey));
    const selected = decoded.cuts.filter(cut => wanted.has(pathKey(cut.layerPath)));
    if (!selected.length || selected.length !== wanted.size) throw Error('明确选择尚未加入的 PSD 图层。');
    if (selected.some(cut => [...target.ranks.values()].includes(target.catalog.get(pathKey(cut.layerPath))!.rank))) throw Error('该图层已加入此分层组。');
    await verifyAssemblyImages(input.project, input.projectRoot, target.actor.parts);
    checkActive();
    decoded.cuts = selected;
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-psd-'));
  let receipt: PsdImportReceipt | undefined;
  try {
    const files: string[] = [];
    for (const [i, cut] of decoded.cuts.entries()) {
      lifecycle.signal?.throwIfAborted();
      const filePath = path.join(dir, String(i + 1).padStart(2, '0') + '.png');
      await writeFile(filePath, cut.bytes, { flag: 'wx' });
      files.push(filePath);
    }
    checkActive();
    const operationPrefix = 'psd-layer:' + input.operationId + ':';
    const completion: AssetImportCompletion = {
      hasCommitted: project => project.characters.some(character => character.mode === 'adaptive-parts' &&
        character.parts.some(part => part.source.sourceId.startsWith(operationPrefix))),
      operationId: input.operationId, freshImageIds: true, openInstanceId: input.openInstanceId, settleRecoveredSave,
      imageHashes: new Set(decoded.cuts.map(cut => createHash('sha256').update(cut.bytes).digest('hex'))),
      async apply(imported, results) {
        checkActive();
        const index = new Map<string, number[]>();
        const oldAssets = new Set(input.project.assets.map(asset => asset.id));
        const parts: CharacterPart[] = decoded.cuts.map((cut, i) => {
          const outcome = results[i];
          const asset = outcome && 'asset' in outcome ? outcome.asset : undefined;
          if (!asset || asset.kind !== 'image' || outcome?.status !== 'imported' || oldAssets.has(asset.id) || index.has(asset.id)) {
            throw new Error('PSD 图层未获得独立素材身份，未合并任何既有素材来源。');
          }
          index.set(asset.id, cut.layerPath);
          return cutPart(cut, asset.id, crypto.randomUUID(), operationPrefix + i, i);
        });
        const checked = ProjectSchema.parse({ ...imported, assets: imported.assets.map(asset => {
          const layerPath = index.get(asset.id);
          return asset.kind === 'image' && layerPath ? { ...asset,
            derivedSource: { origin: 'psd-layer', originalFormat: 'psd', psd: { sha256: sourceSha256, layerPath } } } : asset;
        }) });
        assertShotEditable(checked, input.shotId);
        if (target) {
          const ranks = new Map(target.ranks);
          parts.forEach((part, i) => ranks.set(part.partId, target.catalog.get(pathKey(decoded.cuts[i]!.layerPath))!.rank));
          const all = [...target.actor.parts, ...parts].sort((a,b) => ranks.get(a.partId)! - ranks.get(b.partId)!)
            .map((part, drawOrder) => ({ ...part, drawOrder }));
          const before = adaptiveCharacterSourceAnchor(checked, target.actor);
          const recomposed = new CharacterService().updateAdaptivePartsDefinition(checked, target.actor.id, {
            sourceRootTransform: target.actor.sourceRootTransform, parts: all,
          });
          const actor = recomposed.characters.find(row => row.id === target.actor.id)!;
          if (actor.mode !== 'adaptive-parts') throw Error('分层组已变化。');
          const after = adaptiveCharacterSourceAnchor(recomposed, actor);
          const placed = new LayerService().updateTransform(recomposed, input.shotId, target.layer.id, {
            x: target.layer.x + after.x - before.x, y: target.layer.y + after.y - before.y,
            scale: 1, rotationDeg: 0, opacity: target.layer.opacity, flipX: false,
          });
          // The importer already copied the new assets, and this await is
          // inside its formal Project completion. Reject late replacement
          // of an old Part instead of publishing an invalid composite.
          await verifyAssemblyImages(checked, input.projectRoot, target.actor.parts);
          checkActive();
          receipt = { characterId: actor.id, layerId: target.layer.id, matchedSlots: [], skinPartIds: [],
            warnings: ['已按同一原稿层级追加；保持既有部件身份和画稿位置，不自动重绑。'], omitted: decoded.skipped };
          lifecycle.capture?.(receipt);
          return placed;
        }
        const name = input.name.trim();
        const materialized = new CharacterService({ createCharacterId: () => input.operationId }).createAdaptiveParts(checked, { name, parts });
        const characterId = materialized.characters.at(-1)!.id;
        const plan = planPartAutoRig(materialized, characterId, { mode: 'supplement' });
        const warnings = [...plan.warnings];
        const matchedSlots = plan.parts.flatMap(row => row.slot && (row.source === 'name' || row.source === 'manual') ? [row.slot] : []);
        // A formal AutoRig plan can carry estimated unbound joints. Preserve it
        // as editable draft bones only for a named humanoid core; the knee
        // audition separately requires both actually bound visible leg parts.
        const calibrated = (['L', 'R'] as const).some(side =>
          matchedSlots.includes(`upperLeg.${side}`) && matchedSlots.includes(`lowerLeg.${side}`));
        let rigged = calibrated && plan.bones.some(bone => !bone.skipped && bone.partId)
          ? applyAutoRigPlan(materialized, characterId, plan.bones).project : materialized;
        if (rigged === materialized) warnings.push('可见命名拆件不足，已保留独立部件；可用现有整块、近似姿势或占位，不宣称屈膝可用。');
        const character = rigged.characters.find(row => row.id === characterId);
        const skinPartIds: string[] = [];
        if (autoRig && character?.mode === 'adaptive-parts' && character.bones?.length) {
          for (const bone of character.bones.filter(row => row.partId &&
            (row.semanticSlot === 'lowerLeg.L' || row.semanticSlot === 'lowerLeg.R') &&
            matchedSlots.includes(row.semanticSlot) && matchedSlots.includes(row.semanticSlot === 'lowerLeg.L' ? 'upperLeg.L' : 'upperLeg.R'))) {
            try {
              const generated = await autoRig.generateAndAttachBitmapSkin({ project: rigged, projectRoot: input.projectRoot,
                characterId, partId: bone.partId, signal: lifecycle.signal,
                png: decoded.cuts[parts.findIndex(part => part.partId === bone.partId)]?.bytes,
                options: { mode: 'rigid-hybrid' } });
              rigged = generated.project;
              skinPartIds.push(generated.partId);
            } catch (error) {
              lifecycle.signal?.throwIfAborted();
              if (error instanceof AutoRigWorkerFailure) throw error;
              warnings.push('小腿轮廓不足或不规则，蒙皮未生成；已保留原位图与骨骼。');
            }
          }
        }
        checkActive();
        const placed = new LayerService().createFromAdaptiveCharacter(rigged, input.shotId, characterId,
          { x: imported.width / 2 + decoded.offset.x, y: imported.height / 2 + decoded.offset.y });
        receipt = { characterId, layerId: placed.layer.id, matchedSlots, warnings, skinPartIds, omitted: decoded.skipped };
        lifecycle.capture?.(receipt);
        return placed.project;
      },
    };
    const output = await assets.importCandidates({ projectRoot: input.projectRoot, project: input.project, baseRevision: input.baseRevision,
      candidates: files.map(sourcePath => ({ sourcePath, declaredMimeType: 'image/png' })) }, completion).catch(error => {
        // Unwrap only our own cancellation after successful file rollback.
        if (lifecycle.signal?.aborted && error instanceof AssetImportServiceError && error.cause === lifecycle.signal.reason) throw lifecycle.signal.reason;
        throw error;
      });
    if (!receipt || !output.projectChanged || !output.project.characters.some(row => row.id === receipt!.characterId)) {
      throw new Error('PSD 事务未提交；未创建半成品角色。');
    }
    return { project: output.project, savedRevision: output.savedRevision, ...receipt };
  } finally {
    // Temp cleanup is not the transaction result. In particular Windows can
    // hold a file briefly after Save has durably committed it.
    try { await (lifecycle.removeTemporary ?? rm)(dir, { recursive: true, force: true }); }
    catch { receipt?.warnings.push('临时拆件清理延迟；不影响本次保存结果。'); }
  }
}
