import { commandsToSvgPathD } from './fla-shape-vector';
import type { AffineMatrix2D } from '../shared/affine-matrix';
import type { NativeSvgWarning } from './native-graphic-svg';
import { resolveFlaGraphicStructureFrame, type FlaGraphicStructureNode } from './models/flaGraphicStructure';
import type { FlaGraphicDefinition } from './models/animation';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function exportNativeGraphicSvg(definition: FlaGraphicDefinition, frameOrdinal: number) {
  const resolved = definition.structure && resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal);
  if (!resolved) throw new Error('找不到可导出的原生作者帧。');
  const overrides = definition.flaGraphicSharedShapeOverrides?.[String(resolved.authoredOrdinal)];
  const warnings: NativeSvgWarning[] = [];
  const contents: string[] = [];
  let elements = 0;
  const matrixText = (m: AffineMatrix2D) => `matrix(${[m.a, m.b, m.c, m.d, m.tx, m.ty].join(' ')})`;
  const paintNodes = (nodes: readonly FlaGraphicStructureNode[], prefix: string[]) => {
    for (const node of nodes) {
      const path = [...prefix, node.id], tm = matrixText(node.localTransform);
      if (node.clipPaths?.length) { warnings.push({ element: node.id, reason: '此节点的裁切未写入可编辑 SVG。' }); continue; }
      if (node.type === 'group') {
        const start = contents.length;
        contents.push(`<g aria-label="${esc(node.groupId)}" transform="${tm}"${node.opacity == null ? '' : ` opacity="${node.opacity}"`}>`);
        paintNodes(node.children, path);
        if (contents.length === start + 1) contents.pop();
        else contents.push('</g>');
        continue;
      }
      const shape = overrides?.[JSON.stringify(path)];
      if (!shape || ('blendMode' in node && node.blendMode) || shape.residueStrokes?.length || shape.extractedRegions.length || shape.excludedRegionRefs.length) {
        warnings.push({ element: node.id, reason: '仅导出可编辑实色轮廓；其他元件或位图留在工程。' }); continue;
      }
      for (const region of shape.regions) {
        if (region.fill.kind !== 'solid') { warnings.push({ element: region.regionRef, reason: '非实色填充未导出。' }); continue; }
        const f = region.fill;
        const start = contents.length;
        const fill = f.opacity > 0 && f.color ? esc(f.color) : 'none';
        const paths = region.contours.map(row => commandsToSvgPathD(row.commands)).join(' ');
        const same = region.strokes.length > 0 && region.strokes.length === region.contours.length && region.strokes.every((stroke, i) =>
          commandsToSvgPathD(stroke.commands) === commandsToSvgPathD(region.contours[i]!.commands) &&
          JSON.stringify({ ...stroke, commands: [], closed: false }) === JSON.stringify({ ...region.strokes[0]!, commands: [], closed: false }));
        const style = (stroke: typeof region.strokes[number]) =>
          `stroke="${esc(stroke.color)}" stroke-width="${stroke.lineWidth}" stroke-opacity="${stroke.opacity}" stroke-linecap="${stroke.lineCap}" stroke-linejoin="${stroke.lineJoin}" stroke-miterlimit="${stroke.miterLimit}"`;
        if (fill !== 'none' || same) contents.push(`<path transform="${tm}" d="${esc(paths)}" fill="${fill}" fill-opacity="${f.opacity}" fill-rule="${f.fillRule}"${same ? ' ' + style(region.strokes[0]!) : ''}/>`);
        if (!same) for (const stroke of region.strokes) contents.push(`<path transform="${tm}" d="${esc(commandsToSvgPathD(stroke.commands))}" fill="none" ${style(stroke)}/>`);
        elements += contents.length - start;
      }
    }
  };
  for (const layer of resolved.frame.layers) paintNodes(layer.nodes, []);
  const { width, height } = definition.source.canvas;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n${contents.join('\n')}\n</svg>`;
  return { svg, warnings, elements };
}
