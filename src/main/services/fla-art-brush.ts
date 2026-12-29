import paper from 'paper/dist/paper-core';
import { SaxesParser } from 'saxes';

// A single, centred art-brush silhouette stretched over the whole path can
// use the same outline renderer as Animate's authored variable widths.
// Read numeric geometry only. Embedded SVG is never mounted or replayed.
function profile(params: string, scope: paper.PaperScope): string | undefined {
  const brush = JSON.parse(params);
  if (brush?.FlashPaintBrushType !== 'ArtBrush' || brush.artDirection !== '0' ||
    brush.flipArt !== 'false' || brush.scaleOptionm !== '1' ||
    Number(brush.leftEdgePercentage) !== 0 || Number(brush.rightEdgePercentage) !== 100 ||
    typeof brush.svgData !== 'string') return;

  const parser = new SaxesParser();
  let geometry = '';
  parser.on('opentag', ({ name, attributes }) => {
    if (!['svg', 'g', 'path'].includes(name) || attributes.transform || attributes.stroke ||
      attributes.opacity || attributes['fill-opacity'] || attributes.filter ||
      /(?:stroke|transform|opacity|display|visibility|url\s*\(|\bnone\b)/iu.test((attributes.style ?? '') + ' ' + (attributes.fill ?? ''))) {
      throw Error('Unsupported brush paint');
    }
    if (name === 'path') {
      if (geometry || !attributes.d) throw Error('Expected one path');
      geometry = attributes.d;
    }
  });
  parser.write(brush.svgData).close();
  if (!/^[Mm][\s,.+\-\dLlCcQqHhVv]+[Zz]$/u.test(geometry.trim()) || geometry.length > 8192) return;
  const stamp = new scope.Path({ pathData: geometry, insert: false });
  const { left, top, width, height, bottom, center } = stamp.bounds;
  if (!stamp.closed || !Number.isFinite(width + height) || !(height > 0 && width > 0)) return;
  const markers: string[] = [];
  // More samples at the two tips than in the gradually changing middle.
  for (let i = 0; i <= 16; i++) {
    const t = (1 - Math.cos(i * Math.PI / 16)) / 2;
    const x = left + Math.max(1e-5, Math.min(1 - 1e-5, t)) * width;
    const section = new scope.Path.Line({ from: [x, top - 1], to: [x, bottom + 1], insert: false });
    const hits = section.getIntersections(stamp).map(hit => hit.point.y).sort((a, b) => a - b);
    if (hits.length !== 2 || Math.abs((hits[0]! + hits[1]!) / 2 - center.y) > height * 0.01) return;
    const half = (hits[1]! - hits[0]!) / height / 2;
    if (i % 16 === 0 && half > 0.05) return;
    const side = i % 16 === 0 ? 0 : Number(half.toFixed(5));
    markers.push(`<WidthMarker position="${Number(t.toFixed(5))}" left="${side}" right="${side}"/>`);
  }
  return '<VariablePointWidth>' + markers.join('') + '</VariablePointWidth>';
}

export function artBrushAdapter(xml: string) {
  const definitions = new Map<string, string>();
  const parser = new SaxesParser();
  parser.on('opentag', ({ name, attributes }) => {
    if (name !== 'paintbrushdefinition' || !attributes.index) return;
    definitions.set(attributes.index, definitions.has(attributes.index) ? '' : attributes.brushParam ?? '');
  });
  parser.write(xml).close();
  const profiles = new Map<string, string | undefined>();
  function resolve(id: string) {
    if (profiles.has(id)) return profiles.get(id);
    const params = definitions.get(id);
    if (!params) return;
    const scope = new paper.PaperScope();
    scope.setup(new scope.Size(1, 1));
    try { profiles.set(id, profile(params, scope)); }
    catch { profiles.set(id, undefined); }
    finally { scope.project.remove(); }
    return profiles.get(id);
  }
  // Only substitute a self-contained solid paint. Keep all other original
  // constructs and their existing local unsupported-style diagnostics.
  const stroke = /<PaintBrushStroke\b([^<>]*)>(\s*<fill>\s*<SolidColor\b[^<>]*\/>\s*<\/fill>\s*)<\/PaintBrushStroke>/gu;
  return (drawing: string, maxBytes: number) => {
    if (!drawing.includes('<PaintBrushStroke')) return drawing;
    let remaining = maxBytes - Buffer.byteLength(drawing);
    return drawing.replace(stroke, (source: string, attributes: string, fill: string) => {
      const reference = /\s+paintBrushDefinition="(\d+)"/u;
      const id = attributes.match(reference)?.[1];
      const widths = id && resolve(id);
      if (!widths || widths.length > remaining) return source;
      remaining -= widths.length;
      return '<SolidStroke' + attributes.replace(reference, '') + '>' + fill + widths + '</SolidStroke>';
    });
  };
}
