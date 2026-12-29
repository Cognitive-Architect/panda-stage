import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { compactInstanceDrawings, resolveInstanceDrawings, type FlaGraphicShapeNodeOverride,
  type FlaGraphicShapeOverrides } from '../fla-shape-vector';
import type { GraphicWorkshopReceipt, GraphicWorkshopRequest } from '../models/graphicWorkshop';
import type { Layer } from '../models/layer';
import { stableReceiptJson } from '../scene/stable-receipt-json';

export type WorkshopDrawing = GraphicWorkshopReceipt['original'];
export type WorkshopConflict = { key: string; name: string; choice?: 'keep'|'replace' };
export const workshopDigest = (data: unknown) => bytesToHex(sha256(new TextEncoder().encode(stableReceiptJson(data))));
const same = (a: unknown, b: unknown) => stableReceiptJson(a) === stableReceiptJson(b);

export function workshopDrawing(layer: Layer): WorkshopDrawing {
  const { flaGraphicHiddenLayers, flaGraphicPaletteSteps, flaGraphicInstanceShapeOverrides, flaGraphicInstanceTransformOverrides } = layer;
  return { flaGraphicHiddenLayers, flaGraphicPaletteSteps, flaGraphicInstanceShapeOverrides, flaGraphicInstanceTransformOverrides };
}

/** Native frame/node/region ownership. An unrelated later edit is always retained. */
export function reconcileWorkshopDrawing(last: WorkshopDrawing, live: WorkshopDrawing, desired: WorkshopDrawing,
  request: GraphicWorkshopRequest, conflicts: WorkshopConflict[]): WorkshopDrawing {
  if (same(last, live)) return desired;
  function pick<T>(name: string, before: T, current: T, next: T): T {
    if (same(current, before) || same(current, next)) return next;
    if (same(before, next)) return current;
    const key = workshopDigest([name, before, current, next]);
    const choice = request.conflicts?.[key];
    conflicts.push({ name, key, choice });
    return choice === 'replace' || request.saveAsTake ? next : current;
  }
  const base = resolveInstanceDrawings(last.flaGraphicInstanceShapeOverrides);
  const actual = resolveInstanceDrawings(live.flaGraphicInstanceShapeOverrides);
  const output = resolveInstanceDrawings(desired.flaGraphicInstanceShapeOverrides);
  const merged: FlaGraphicShapeOverrides = {};
  const intact = (node: FlaGraphicShapeNodeOverride) => ({ ...node, regions: node.regions.map(row => row.regionRef) });
  const keys = (...maps: (object | undefined)[]) => [...new Set(maps.flatMap(map => Object.keys(map ?? {})))];
  for (const frame of keys(base, actual, output)) {
    for (const path of keys(base?.[frame], actual?.[frame], output?.[frame])) {
      const before = base?.[frame]?.[path], current = actual?.[frame]?.[path], next = output?.[frame]?.[path];
      const name = '第 ' + (Number(frame) + 1) + ' 格 · ' + path;
      const row = before && current && next && same(intact(before), intact(current)) && same(intact(before), intact(next))
        ? { ...next, regions: next.regions.map((region, i) => pick(name + ' · ' + region.regionRef,
          before.regions[i]!, current.regions[i]!, region)) }
        : pick(name, before, current, next);
      if (row) (merged[frame] ??= {})[path] = row;
    }
  }
  const hidden = new Set(desired.flaGraphicHiddenLayers);
  for (const name of new Set([...(live.flaGraphicHiddenLayers ?? []), ...(last.flaGraphicHiddenLayers ?? [])])) {
    const keep = pick('显隐 · ' + name, !!last.flaGraphicHiddenLayers?.includes(name),
      !!live.flaGraphicHiddenLayers?.includes(name), hidden.has(name));
    if (keep) hidden.add(name);
    else hidden.delete(name);
  }
  return { ...desired, flaGraphicHiddenLayers: hidden.size ? [...hidden] : undefined,
    flaGraphicInstanceShapeOverrides: Object.keys(merged).length ? compactInstanceDrawings(merged) : undefined,
    flaGraphicInstanceTransformOverrides: pick('拆件位置', last.flaGraphicInstanceTransformOverrides,
      live.flaGraphicInstanceTransformOverrides, desired.flaGraphicInstanceTransformOverrides) };
}
