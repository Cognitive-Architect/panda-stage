import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { isFlaGraphicDefinition } from '../models/animation';
import type { Asset, ImageAsset } from '../models/asset';
import type { CharacterPartVisualSource } from '../models/character';
import { imageSourceIdentity, PartSourceEvidenceInputSchema, type PartSourceEvidenceInput, type PartSourceUse } from '../models/partSourceEvidence';
import type { Project } from '../models/project';
import { indexProjectAssetReferences } from '../validators/referenceScanner';
import { traceImageImpact } from './ImageImpact';

function imageSourceEvidence(project: Project, asset: ImageAsset, use: PartSourceUse) {
  const notes = (project.partSourceEvidence ?? []).filter(row =>
    row.projectId === project.id && row.assetId === asset.id && row.declaration.use === use);
  const current = notes.filter(row => row.version === asset.sha256).at(-1);
  const library = project.libraryInstallations?.find(row => row.kind === 'image' && row.targetId === asset.id);
  return { assetId: asset.id, name: asset.name, status: current?.declaration.decision ?? 'unknown' as const,
    source: imageSourceIdentity(project.id, asset), derivedSource: asset.derivedSource,
    ...(library ? { library: { entryId: library.entryId, versionId: library.versionId } } : {}),
    ...(current ? { evidence: current } : {}),
    history: notes.filter(row => row !== current).slice(-20).reverse(),
  };
}

export function readImageSourceEvidence(project: Project, assetId: string, use: PartSourceUse) {
  const asset = project.assets.find((item): item is ImageAsset => item.kind === 'image' && item.id === assetId);
  if (!asset) throw new Error('找不到原始图片。');
  return imageSourceEvidence(project, asset, use);
}

/** Read recorded lineage, not a content comparison or a new permission grant.
 * Older derivations often retain a source asset ID but not its old byte digest. */
export function traceImageDerivation(project: Project, assetId: string, use: PartSourceUse) {
  const images = new Map(project.assets.flatMap(asset => asset.kind === 'image' ? [[asset.id, asset] as const] : []));
  const selected = images.get(assetId);
  if (!selected) throw new Error('找不到派生图片。');
  const references = indexProjectAssetReferences(project);
  const finalShots = new Set((project.shotFinals ?? []).map(record => record.shotId));
  function row(asset: ImageAsset) {
    const refs = (references.get(asset.id) ?? []).filter(ref => ref.kind !== 'expression-tone-source');
    const evidence = imageSourceEvidence(project, asset, use);
    // Directory references only, including an exact direct Shot path.
    // No inference that a skin/animation reference appears in finished pixels.
    const directShotIndices = [...new Set(refs.flatMap(ref => {
      const index = /^shots\[(\d+)\]\./u.exec(ref.path)?.[1];
      return index === undefined ? [] : [Number(index)];
    }))];
    const directShotReferences = directShotIndices.slice(0, 24).flatMap(index => {
      const shot = project.shots[index];
      return shot ? [{ shotId: shot.id, name: shot.name,
        finalRecordPresent: finalShots.has(shot.id) }] : [];
    });
    return { assetId: asset.id, name: asset.name, version: asset.sha256, derivedSource: asset.derivedSource,
      directShotReferences, omittedDirectShots: Math.max(0, directShotIndices.length - 24),
      catalogDecision: evidence.status, catalogEvidence: evidence.evidence?.declaration,
      references: refs.slice(0, 8), omittedReferences: Math.max(0, refs.length - 8) };
  }
  type Edge = 'recorded-version-matches' | 'recorded-version-changed' | 'historical-version-unknown';
  type Terminal = 'no-further-recorded-parent' | 'parent-missing' | 'recorded-parent-version-changed' | 'cycle' | 'limit';
  const chain: Array<ReturnType<typeof row> & { parentLink?: Edge }> = [];
  const seen = new Set<string>();
  let current = selected, terminal: Terminal = 'no-further-recorded-parent';
  for (;;) {
    const record: typeof chain[number] = row(current);
    chain.push(record);
    seen.add(current.id);
    const parentId = current.derivedSource?.sourceAssetId;
    if (!parentId) break;
    if (seen.has(parentId)) { terminal = 'cycle'; break; }
    if (chain.length >= 16) { terminal = 'limit'; break; }
    const parent = images.get(parentId);
    if (!parent) { terminal = 'parent-missing'; break; }
    const pinned = current.derivedSource?.expressionTone?.sourceSha256 ?? current.derivedSource?.gapPatch?.sourceSha256 ?? current.derivedSource?.skinRecolor?.sourceSha256;
    if (pinned && parent.sha256 !== pinned) {
      record.parentLink = 'recorded-version-changed';
      terminal = 'recorded-parent-version-changed';
      break;
    }
    record.parentLink = pinned ? 'recorded-version-matches' : 'historical-version-unknown';
    current = parent;
  }
  // List other current records sharing this same explicit parent ID; do not
  // merge them or infer common original bytes from a name or a visual match.
  const parentId = selected.derivedSource?.sourceAssetId;
  const siblings = parentId ? [...images.values()].filter(asset => asset.id !== selected.id && asset.derivedSource?.sourceAssetId === parentId) : [];
  return { chain, terminal, siblingVersions: siblings.slice(0, 32).map(row), omittedSiblings: Math.max(0, siblings.length - 32),
    ...traceImageImpact(project, selected, references.get(assetId) ?? []) };
}

export function assertRecolorSource(project: Project, image: ImageAsset): void {
  for (const use of ['adaptation', 'project-use'] as const) {
    if (readImageSourceEvidence(project, image.id, use).status === 'restricted') {
      throw new Error('原画当前版本已注明限制改编或工程使用；请选择其他获准画稿。');
    }
  }
}

export function inheritRecoloredImageEvidence(project: Project, source: ImageAsset, image: ImageAsset): Project {
  if (!image.sha256 || source.id === image.id) return project;
  let next = project;
  for (const use of ['project-use', 'adaptation', 'external-distribution'] as const) {
    const proof = readImageSourceEvidence(project, source.id, use);
    if (!proof.evidence) continue;
    const declaration = proof.evidence.declaration;
    if (declaration.decision !== 'restricted' && readImageSourceEvidence(next, image.id, use).evidence) continue;
    next = recordPartSourceEvidence(next, image.id, image.sha256, {
      ...declaration, decision: declaration.decision === 'restricted' ? 'restricted' : 'unknown',
    });
  }
  return next;
}

export function readPartSourceEvidence(project: Project, source: CharacterPartVisualSource, use: PartSourceUse) {
  if (source.kind === 'image') return readImageSourceEvidence(project, source.assetId, use);
  const graphic = project.animations.find(animation => animation.id === source.animationId);
  // An editable Graphic may contain several separately authored drawing/raster
  // sources. No one dependency grants permission for the whole component.
  return { name: graphic?.name ?? '图形部件', status: 'unknown' as const, history: [],
    ...(graphic && isFlaGraphicDefinition(graphic) ? {
      graphicSource: { name: graphic.source.basename, symbol: graphic.source.targetName, version: graphic.source.sha256 },
      graphicOrigin: graphic.importProvenance,
    } : {}),
  };
}

/** A portable package uses external-distribution, not the source project's
 * own use or adaptation permission. Unknown legacy evidence is not a denial.
 */
export function assertLibraryImageTransfer(project: Project, assets: readonly Asset[]): void {
  const notes = project.partSourceEvidence;
  if (!notes?.length) return;
  const remaining = new Map(assets.flatMap(asset => asset.kind === 'image' && asset.sha256 ? [[asset.id, asset] as const] : []));
  for (let index = notes.length - 1; index >= 0 && remaining.size > 0; index -= 1) {
    const note = notes[index]!;
    if (note.projectId !== project.id || note.declaration.use !== 'external-distribution') continue;
    const asset = remaining.get(note.assetId);
    if (!asset || note.version !== asset.sha256) continue;
    if (note.declaration.decision === 'restricted') {
      throw new Error(`画稿“${asset.name}”的当前版本已注明限制转交。请先在选定资源中替换或移除该画稿，再发布。`);
    }
    // As in the image evidence reader, only the latest matching decision applies.
    remaining.delete(asset.id);
  }
}

export type PartSourceAddress = { shotId: string; layerId: string; partId: string; timeMs: number };

export function readInstancePartSourceEvidence(project: Project, address: PartSourceAddress, use: PartSourceUse) {
  const { shotId, layerId, partId, timeMs } = address;
  const shot = project.shots.find(item => item.id === shotId);
  const layer = shot?.layers.find(item => item.id === layerId);
  if (!shot || layer?.source.kind !== 'character' || timeMs > shot.durationMs) throw new Error('找不到此时刻的角色实例。');
  const characterId = layer.source.characterId;
  const definition = project.characters.find(item => item.id === characterId);
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(item => item.id === layerId);
  const visual = evaluated && resolveLayerVisualParts(project, shot, evaluated, timeMs, undefined, { omitTemporalEffects: true })
    .parts.find(part => 'characterPartId' in part.source && part.source.characterPartId === partId);
  const active = visual?.source;
  if (!visual || !active || !('characterPartId' in active)) throw new Error('这个时刻没有可核对的独立部件。');
  const source = active.kind === 'adaptive-part' ? { kind: 'image' as const, assetId: active.assetId }
    : { kind: 'fla-graphic' as const, animationId: active.animationId };
  const provenance = definition?.importProvenance;
  const importedPartId = provenance?.partIdMap && Object.entries(provenance.partIdMap).find(([, target]) => target === partId)?.[0];
  const partOrigin = importedPartId && provenance ? { partId: importedPartId, characterId: provenance.sourceDefinitionId,
    projectId: provenance.sourceProjectId, library: provenance.library } : undefined;
  const evidence = source.kind === 'image' ? readImageSourceEvidence(project, source.assetId, use)
    : readPartSourceEvidence(project, source, use);
  return { ...evidence, partId, sourceKind: source.kind, visible: visual.visible !== false && visual.opacity !== 0,
    ...(partOrigin ? { partOrigin } : {}),
    ...(visual.flaGraphic ? { graphicAssetIds: visual.flaGraphic.resourceAssetIds } : {}),
    alternatives: permittedPartSourceAlternatives(project, use, source.kind === 'image' ? source.assetId : undefined) };
}

export function permittedPartSourceAlternatives(project: Project, use: PartSourceUse, excludedId?: string) {
  const allowedIds = new Set((project.partSourceEvidence ?? []).filter(row =>
    row.projectId === project.id && row.declaration.use === use && row.declaration.decision === 'allowed').map(row => row.assetId));
  return project.assets.flatMap(asset => asset.kind !== 'image' || asset.id === excludedId || !allowedIds.has(asset.id) ? []
    : imageSourceEvidence(project, asset, use).status === 'allowed' ? [{ id: asset.id, name: asset.name }] : []).slice(0, 20);
}

export function recordPartSourceEvidence(
  project: Project, assetId: string, expectedVersion: string, input: PartSourceEvidenceInput,
  recordedAt = new Date().toISOString(),
): Project {
  const asset = project.assets.find(item => (item.kind === 'image' || item.kind === 'audio') && item.id === assetId);
  if (!asset || asset.sha256 !== expectedVersion) throw new Error('原件版本已经变化，重新核对以后再记录。');
  const declaration = PartSourceEvidenceInputSchema.parse(input);
  const notes = project.partSourceEvidence ?? [];
  const last = [...notes].reverse().find(row => row.projectId === project.id && row.assetId === assetId && row.version === expectedVersion &&
    row.declaration.use === declaration.use);
  if (last && JSON.stringify(last.declaration) === JSON.stringify(declaration)) return project;
  if (notes.length >= 4096) throw new Error('此工程已达到许可记录上限。');
  return { ...project, partSourceEvidence: [...notes, { projectId: project.id, assetId, version: expectedVersion, recordedAt, declaration }] };
}
