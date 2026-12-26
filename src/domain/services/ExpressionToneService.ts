import type { GenesisVisualEdit } from '../../shared/genesis-visual-api';
import type { ImageAsset } from '../models/asset';
import type { Project } from '../models/project';
import { CharacterService } from './CharacterService';
import { assertRecolorSource, inheritRecoloredImageEvidence } from './PartSourceEvidenceService';

type ToneEdit = Extract<GenesisVisualEdit, { kind: 'expression-tone' }>;

export function expressionToneOptions(project: Project, characterId: string, expressionIds?: readonly string[]) {
  const images = new Map(project.assets.filter((a): a is ImageAsset => a.kind === 'image' &&
    a.mimeType === 'image/png' && !!a.sha256).map(a => [a.id, a]));
  const choices = project.characters.flatMap(actor => {
    if (actor.mode === 'single-image' || (actor.mode === 'adaptive-parts' && !actor.faceBinding)) return [];
    return (actor.expressions ?? []).flatMap(expression => {
      const current = !expression.visualSource && expression.assetId && images.get(expression.assetId);
      if (!current) return [];
      const provenance = current.derivedSource;
      const tone = provenance?.expressionTone;
      const source = tone && provenance.sourceAssetId ? images.get(provenance.sourceAssetId) : current;
      if (!source || (tone && source.sha256 !== tone.sourceSha256)) return [];
      return [{ characterId: actor.id, expressionId: expression.id, name: expression.name, current, source, tone }];
    });
  });
  const selected = choices.filter(c => c.characterId === characterId && (!expressionIds || expressionIds.includes(c.expressionId)));
  const originals = new Set(selected.map(c => c.source.id));
  const related = choices.filter(c => c.characterId !== characterId && originals.has(c.source.id));
  return { selected, related };
}

export function resolveExpressionTone(project: Project, edit: ToneEdit) {
  const layer = project.shots.find(s => s.id === edit.shotId)?.layers.find(l => l.id === edit.layerId);
  if (!layer || layer.source.kind !== 'character' || layer.locked) throw new Error('请选择未锁定的角色。');
  const { selected, related } = expressionToneOptions(project, layer.source.characterId, edit.expressionIds);
  if (!selected.length || (edit.expressionIds && selected.length !== new Set(edit.expressionIds).size)) {
    throw new Error('请选择仍有原图的 PNG 表情。');
  }
  const others = new Set(edit.alsoCharacterIds);
  const matches = related.filter(row => others.has(row.characterId));
  if (new Set(matches.map(row => row.characterId)).size !== others.size) throw new Error('关联角色没有共用的表情原图。');
  const color = edit.color.toLowerCase();
  const rows = [...selected, ...matches].filter(row => (row.tone?.color ?? '#ffffff') !== color);
  if (!rows.length) throw new Error('所选表情已是这个底色。');
  const sources = [...new Map(rows.map(row => [row.source.id, row.source])).values()];
  if (color !== '#ffffff') {
    for (const source of sources) assertRecolorSource(project, source);
  }
  return { layer, rows, sources, color };
}

type Scope = ReturnType<typeof resolveExpressionTone>;
export function applyExpressionTone(project: Project, scope: Scope, replacements: ReadonlyMap<string, ImageAsset>) {
  const service = new CharacterService();
  let next = project;
  for (const source of scope.sources) {
    const image = replacements.get(source.id);
    if (!image || image.width !== source.width || image.height !== source.height) throw new Error('试色图片与原图不匹配。');
    next = inheritRecoloredImageEvidence(next, source, image);
  }
  for (const row of scope.rows) {
    next = service.setExpressionAsset(next, row.characterId, row.expressionId, replacements.get(row.source.id)!.id);
  }
  const poses = new Set(scope.rows.map(r => r.characterId)).size;
  return { project: next, layer: scope.layer, note: `全片更新 ${poses} 个角色的 ${scope.rows.length} 个表情，共用 ${scope.sources.length} 张图片。` };
}
