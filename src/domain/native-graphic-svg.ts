import paper from 'paper/dist/paper-core';
import { multiplyAffineMatrices, type AffineMatrix2D } from '../shared/affine-matrix';
import { commandsToSvgPathD, computeFlaShapeRegionBounds, FlaEditableShapeRegionSchema, parseSvgPathCommands,
  type FlaEditableShapeRegion, type FlaVectorContour } from './fla-shape-vector';
import { nativeGraphicContours } from './native-graphic-drawing';
import { resolveFlaGraphicStructureFrame, type FlaGraphicStructureNode } from './models/flaGraphicStructure';
import type { FlaGraphicDefinition } from './models/animation';

// The renderer supplies a detached DOMParser. Keep the domain contract
// structural so the shared Electron main-process build needs no DOM lib.
interface DetachedSvgElement {
  localName: string;
  namespaceURI: string | null;
  children: Iterable<DetachedSvgElement>;
  attributes: Iterable<{ name: string }>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}
interface DetachedSvgParser {
  parseFromString(source: string, mimeType: 'image/svg+xml'): {
    documentElement: DetachedSvgElement;
    getElementsByTagName(name: string): { length: number };
  };
}

const identity: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const NUM = /[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/gu;
const MD = 16_000;
const MAX_CHARS = 1_000_000;
export interface NativeSvgWarning { element: string; reason: string }
interface NativeSvgGroup { key: number; label: string; matrix: AffineMatrix2D }
export interface NativeSvgShape {
  label: string;
  /** The flat preview uses canvas coordinates. Native editing preserves each local transform. */
  matrix: AffineMatrix2D;
  localMatrix?: AffineMatrix2D;
  groups?: readonly NativeSvgGroup[];
  region: FlaEditableShapeRegion;
}
export interface NativeSvgPlan { width: number; height: number; shapes: NativeSvgShape[]; warnings: NativeSvgWarning[] }

function numbers(value: string) {
  if (value.replace(NUM, '').replace(/[\s,]/g, '')) return [];
  return [...value.matchAll(NUM)].map(row => Number(row[0]));
}
function scalar(raw: string | null, fallback: number) {
  if (raw === null) return fallback;
  return /^[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:e[-+]?\d+)?(?:px)?$/iu.test(raw.trim()) ? Number.parseFloat(raw) : NaN;
}
function opacity(raw: string | undefined, fallback = 1) {
  if (raw?.trim().endsWith('%')) return Math.min(1, Math.max(0, scalar(raw.trim().slice(0, -1), fallback * 100) / 100));
  return Math.min(1, Math.max(0, scalar(raw ?? null, fallback)));
}
const colors: Record<string, string> = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000',
  blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', purple: '#800080', gray: '#808080', grey: '#808080', cyan: '#00ffff' };
function paint(value: string): string | null {
  const s = value.trim().toLowerCase();
  if (s === 'none' || s === 'transparent') return null;
  if (/^#[0-9a-f]{6}$/u.test(s)) return s;
  if (/^#[0-9a-f]{3}$/u.test(s)) return '#' + [...s.slice(1)].map(c => c.repeat(2)).join('');
  if (Object.hasOwn(colors, s)) return colors[s]!;
  const rgb = s.match(/^rgb\(([^)]+)\)$/u);
  if (rgb) {
    const values = numbers(rgb[1]!);
    if (values.length === 3) return '#' + values.map(n => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')).join('');
  }
  throw new Error('不支持的填充或描边：可单独栅格化此对象，或改成纯色后再导入几何。');
}
function transform(text: string | null): AffineMatrix2D {
  if (!text?.trim()) return identity;
  const matcher = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/gu;
  if (text.replace(matcher, '').replace(/[\s,]/g, '')) throw new Error('不支持的变换语法。');
  let result = identity;
  for (const [, kind, params] of text.matchAll(matcher)) {
    const p = numbers(params!);
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = p;
    const rad = a * Math.PI / 180;
    const cost = Math.cos(rad), sint = Math.sin(rad);
    let next: AffineMatrix2D;
    if (kind === 'matrix' && p.length === 6) next = { a, b, c, d, tx: e, ty: f };
    else if (kind === 'translate' && [1, 2].includes(p.length)) next = { ...identity, tx: a, ty: b };
    else if (kind === 'scale' && [1, 2].includes(p.length)) next = { ...identity, a, d: p.length === 2 ? b : a };
    else if (kind === 'rotate' && [1, 3].includes(p.length)) next = { a: cost, b: sint, c: -sint, d: cost,
      tx: b - cost * b + sint * c, ty: c - sint * b - cost * c };
    else if (kind === 'skewX' && p.length === 1) next = { ...identity, c: Math.tan(rad) };
    else if (kind === 'skewY' && p.length === 1) next = { ...identity, b: Math.tan(rad) };
    else throw new Error('变换的数字个数无效。');
    result = multiplyAffineMatrices(result, next);
    if (Object.values(result).some(value => !Number.isFinite(value) || Math.abs(value) > 1e6)) throw new Error('变换数值超出安全画幅。');
  }
  return result;
}
function contoursFromCommands(commands: ReturnType<typeof parseSvgPathCommands>): FlaVectorContour[] {
  const result: FlaVectorContour[] = [];
  let current: FlaVectorContour['commands'] = [];
  for (const command of commands) {
    if (command.type === 'M' && current.length) {
      result.push({ closed: current.at(-1)?.type === 'Z', commands: current });
      current = [];
    }
    current.push(command);
  }
  if (current.length) result.push({ closed: current.at(-1)?.type === 'Z', commands: current });
  return result.filter(row => row.commands.length >= 2);
}

function checkedPath(path: string, scope: paper.PaperScope) {
  const token = /[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/gu;
  const arity: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, Q: 4, T: 2, C: 6, S: 4, A: 7, Z: 0 };
  const tokens = path.match(token) ?? [];
  if (!tokens.length || tokens.length > MD || path.replace(token, '').replace(/[\s,]/g, '')) throw new Error('路径数据不完整或超出命令上限。');
  let index = 0;
  while (index < tokens.length) {
    const op = tokens[index++]!.toUpperCase();
    if (!(op in arity) || index === 1 && op !== 'M') throw new Error('不支持的路径命令。');
    const group: number[] = [];
    while (index < tokens.length && !/^[a-z]$/iu.test(tokens[index]!)) {
      const value = Number(tokens[index++]!);
      if (!Number.isFinite(value) || Math.abs(value) > 1e6) throw new Error('路径坐标过大。');
      group.push(value);
    }
    const stride = arity[op]!;
    if (stride ? (!group.length || group.length % stride !== 0) : group.length) throw new Error('路径命令缺少坐标。');
    if (op === 'A') for (let i = 0; i < group.length; i += 7) {
      if (group[i]! < 0 || group[i + 1]! < 0 || ![0, 1].includes(group[i + 3]!) || ![0, 1].includes(group[i + 4]!)) throw new Error('弧线参数无效。');
    }
  }
  // Geometry parser only. Never pass arbitrary XML or a URL to the engine.
  // Existing simple commands keep their original editable handle coordinates.
  const native = /[AST]/iu.test(tokens.filter(word => /^[a-z]$/iu.test(word)).join(''))
    ? new scope.CompoundPath({ pathData: path, insert: false }).pathData : path;
  return contoursFromCommands(parseSvgPathCommands(native));
}

function localContours(node: DetachedSvgElement, scope: paper.PaperScope): FlaVectorContour[] {
  const shape = node.localName;
  const attr = (key: string, otherwise = 0) => scalar(node.getAttribute(key), otherwise);
  if (shape === 'path') return checkedPath(node.getAttribute('d') ?? '', scope);
  if (shape === 'rect') {
    const x = attr('x'), y = attr('y'), width = attr('width'), height = attr('height');
    const rx = attr('rx', attr('ry')), ry = attr('ry', rx);
    if (![x, y, width, height, rx, ry].every(Number.isFinite) || width <= 0 || height <= 0 || rx < 0 || ry < 0) {
      throw new Error('矩形尺寸或圆角半径无效。');
    }
    if (rx && ry) {
      const rounded = new scope.Path.Rectangle({ rectangle: [x, y, width, height], radius: [rx, ry], insert: false });
      return contoursFromCommands(parseSvgPathCommands(rounded.pathData));
    }
    return nativeGraphicContours({ kind: 'rectangle', x, y, width, height });
  }
  if (shape === 'circle' || shape === 'ellipse') {
    const rx = attr(shape === 'circle' ? 'r' : 'rx'), ry = attr(shape === 'circle' ? 'r' : 'ry');
    return nativeGraphicContours({ kind: 'ellipse', x: attr('cx') - rx, y: attr('cy') - ry, width: rx * 2, height: ry * 2 });
  }
  if (shape === 'line') return [{ closed: false, commands: [{ type: 'M', x: attr('x1'), y: attr('y1') },
    { type: 'L', x: attr('x2'), y: attr('y2') }] }];
  const coords = numbers(node.getAttribute('points') ?? '');
  if (coords.length < 4 || coords.length % 2) throw new Error('折线或多边形坐标无效。');
  const commands: FlaVectorContour['commands'] = [];
  for (let i = 0; i < coords.length; i += 2) commands.push({ type: i ? 'L' : 'M', x: coords[i]!, y: coords[i + 1]! });
  if (shape === 'polygon') commands.push({ type: 'Z' });
  return [{ closed: shape === 'polygon', commands }];
}

const known = ['fill', 'stroke', 'stroke-width', 'fill-rule', 'fill-opacity', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin',
  'stroke-miterlimit', 'color', 'opacity', 'display', 'visibility'] as const;
const unsupported = new Set(['clip-path', 'mask', 'filter', 'clip', 'stroke-dasharray', 'stroke-dashoffset', 'mix-blend-mode',
  'marker-start', 'marker-mid', 'marker-end', 'vector-effect', 'paint-order', 'transform-origin']);

export function planEditableSvg(svg: string): NativeSvgPlan {
  if (svg.length > MAX_CHARS) throw new Error('SVG 超过 1 MB；请先拆分绘图。');
  if (/<!\s*(DOCTYPE|ENTITY)\b/iu.test(svg)) throw new Error('不读取带 DTD 或外部实体的 SVG。');
  const Parser = (globalThis as { DOMParser?: new () => DetachedSvgParser }).DOMParser;
  if (!Parser) throw new Error('请在桌面图形编辑器中预览 SVG。');
  const xml = new Parser().parseFromString(svg.replace(/<\?[^?]*\?>/gu, ''), 'image/svg+xml');
  if (xml.getElementsByTagName('parsererror').length || xml.documentElement.localName !== 'svg') throw new Error('文件不是有效的 SVG。');
  const root = xml.documentElement;
  const view = numbers(root.getAttribute('viewBox') ?? '');
  if (root.hasAttribute('viewBox') && (view.length !== 4 || view[2]! <= 0 || view[3]! <= 0)) throw new Error('SVG 的 viewBox 无效。');
  const x = view[0] ?? 0, y = view[1] ?? 0;
  const width = scalar(root.getAttribute('width'), view[2] ?? 300), height = scalar(root.getAttribute('height'), view[3] ?? 150);
  if (!(width >= 1 && height >= 1 && width <= 8192 && height <= 8192)) throw new Error('SVG 画幅必须是 1–8192 的像素值，或由 viewBox 指定。');
  const preserve = (root.getAttribute('preserveAspectRatio') ?? 'xMidYMid meet').trim();
  const ws = width / (view[2] ?? width), hs = height / (view[3] ?? height);
  const none = preserve === 'none';
  const uniform = Math.min(ws, hs);
  const sx = none ? ws : uniform, sy = none ? hs : uniform;
  const alignedX = preserve.includes('xMin') ? 0 : preserve.includes('xMax') ? 1 : 0.5;
  const alignedY = preserve.includes('YMin') ? 0 : preserve.includes('YMax') ? 1 : 0.5;
  const matrix = { ...identity, a: sx, d: sy, tx: (width - (view[2] ?? width) * sx) * alignedX - x * sx,
    ty: (height - (view[3] ?? height) * sy) * alignedY - y * sy };
  const shapes: NativeSvgShape[] = [];
  const warnings: NativeSvgWarning[] = [];
  if (preserve.includes('slice')) warnings.push({ element: 'svg', reason: 'slice 裁切未导入；使用等比完整构图，可在画布明确裁剪。' });
  if (xml.getElementsByTagName('style').length) warnings.push({ element: 'style', reason: '不执行外部或内嵌样式表；使用显式属性或安全内联样式。' });
  const scope = new paper.PaperScope();
  scope.setup(new scope.Size(1, 1));
  const primitive = new Set(['path', 'rect', 'circle', 'ellipse', 'polyline', 'polygon', 'line']);
  let visited = 0;
  function walk(node: DetachedSvgElement, inherited: Record<string, string>, parent: AffineMatrix2D, groups: readonly NativeSvgGroup[]) {
    const name = node.localName, id = node.getAttribute('id');
    const key = ++visited;
    const label = (id ? `${name}#${id}` : `${name} ${key}`).slice(0, 120);
    const skip = (reason: string) => { if (warnings.length < 256) warnings.push({ element: label, reason }); };
    if (groups.length > 32 || visited > 2000 || shapes.length >= 256) { skip('超过安全的图形数量或层级，剩余未导入。'); return; }
    if (node.namespaceURI && node.namespaceURI !== 'http://www.w3.org/2000/svg') { skip('外部命名空间不会载入。'); return; }
    if (name === 'title' || name === 'desc') return;
    if (name === 'script' || name === 'foreignObject') { skip('脚本或外部页面未加载。'); return; }
    if (node !== root && name !== 'g' && !primitive.has(name)) { skip('此对象不属于可编辑实色几何；可单独作为图片导入。'); return; }
    try {
      const style = { ...inherited };
      delete style.opacity;
      for (const key of known) if (node.hasAttribute(key)) style[key] = node.getAttribute(key)!;
      for (const [key, value] of (node.getAttribute('style') ?? '').split(';').map(declaration => declaration.split(':', 2).map(part => part.trim()))) {
        if (key && value && unsupported.has(key) && value !== 'none' && value !== 'normal') throw new Error(`不支持样式 ${key}。`);
        if (key && value && known.includes(key as typeof known[number])) style[key] = value;
        else if (key && value) skip(`未应用不支持的内联样式 ${key.slice(0, 40)}。`);
      }
      if ([...unsupported].some(key => node.hasAttribute(key) && !['none', 'normal'].includes(node.getAttribute(key)!)))
        throw new Error('遮罩、滤镜、虚线或混合未进入原生几何。');
      if ([...node.attributes].some(attr => /^on/iu.test(attr.name))) skip('交互事件属性已丢弃，未执行。');
      if (node.hasAttribute('class')) skip('未应用样式类，使用显式几何和样式属性。');
      if (style.display === 'none' || style.visibility === 'hidden') { skip('隐藏对象未导入。'); return; }
      const local = transform(node.getAttribute('transform'));
      const transformHere = multiplyAffineMatrices(parent, local);
      if (Object.values(transformHere).some(value => !Number.isFinite(value) || Math.abs(value) > 1e6)) throw new Error('对象变换超出可编辑画幅。');
      if (node === root || name === 'g') {
        if (opacity(style.opacity) !== 1) throw new Error('组透明度可能改变重叠效果，请先把透明度明确写到不重叠的对象上。');
        const title = node.getAttribute('aria-label')?.trim() || node.getAttribute('inkscape:label')?.trim() || id?.trim();
        const children = node === root ? groups : [...groups, { key, label: title?.slice(0, 120) || '分组',
          matrix: groups.length ? local : transformHere }];
        for (const child of node.children) walk(child, style, transformHere, children);
        return;
      }
      const contours = localContours(node, scope);
      if (!contours.length || contours.some(row => row.commands.some(command => Object.values(command).some(value =>
        typeof value === 'number' && (!Number.isFinite(value) || Math.abs(value) > 1e6))))) throw new Error('没有可编辑的有效轮廓。');
      const color = style.color ?? '#000000';
      const fill = name === 'line' ? null : paint(style.fill === 'currentColor' ? color : style.fill ?? '#000000');
      const stroke = paint(style.stroke === 'currentColor' ? color : style.stroke ?? 'none');
      const strokeWidth = scalar(style['stroke-width'] ?? null, 1);
      if (stroke && (!Number.isFinite(strokeWidth) || strokeWidth < 0 || strokeWidth > 128)) throw new Error('描边宽度须为 0–128 的像素值。');
      if (contours.length > 32 || contours.reduce((sum, row) => sum + row.commands.length, 0) > 2048 ||
          contours.some(row => row.commands.some(command => Object.values(command).some(value => typeof value === 'number' && Math.abs(value) > 8192))))
        throw new Error('单个形状超出钢笔可编辑的轮廓、命令或坐标上限，请先拆分或缩放。');
      if (fill && stroke && opacity(style.opacity) < 1) throw new Error('带填充和描边的整体透明度会改变重叠。请先分别设置填充和描边透明度。');
      if (!fill && (!stroke || !(strokeWidth > 0))) { skip('没有绘制可见填充或描边。'); return; }
      const cap = style['stroke-linecap'], join = style['stroke-linejoin'];
      const strokes: FlaEditableShapeRegion['strokes'] = stroke && strokeWidth > 0 ? contours.map(contour => ({
        color: stroke, opacity: opacity(style['stroke-opacity']) * opacity(style.opacity), lineWidth: strokeWidth,
        lineCap: cap === 'round' || cap === 'square' ? cap : 'butt' as const,
        lineJoin: join === 'round' || join === 'bevel' ? join : 'miter' as const,
        miterLimit: scalar(style['stroke-miterlimit'] ?? null, 4), closed: contour.closed, commands: contour.commands,
      })) : [];
      const region: FlaEditableShapeRegion = {
        regionRef: 'svg-outline', fill: { kind: 'solid', color: fill ?? '#000000',
          opacity: fill ? opacity(style['fill-opacity']) * opacity(style.opacity) : 0,
          fillRule: style['fill-rule'] === 'evenodd' ? 'evenodd' : 'nonzero' }, contours, strokes,
        bounds: computeFlaShapeRegionBounds({ contours, strokes }) ?? { x: 0, y: 0, width: 1, height: 1 },
      };
      const safeRegion = FlaEditableShapeRegionSchema.safeParse(region);
      if (!safeRegion.success) throw new Error('轮廓或线条样式超出可编辑范围。');
      shapes.push({ label, matrix: transformHere, region: safeRegion.data,
        ...(groups.length && { groups, localMatrix: local }) });
    } catch (error) { skip(error instanceof Error ? error.message : '未能读取此对象。'); }
  }
  try { walk(root, {}, matrix, []); }
  finally { scope.project.remove(); }
  return { width: Math.round(width), height: Math.round(height), shapes, warnings };
}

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
