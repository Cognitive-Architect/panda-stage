import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { ANIMATION_MAX_FRAMES } from '../../domain/models/animation';
import type { ImageSequencePage, ImageSequenceSummary, ImageSequenceWindow, SpriteCell, SpriteGrid } from '../../shared/library-image-sequence-api';

type Numbered = { name: string; number: number };
type Sequence = { summary: ImageSequenceSummary; frames: Numbered[] };

export function numberedPicture(name: string) {
  const match = /^(.*?)([0-9]+)\.(png|jpe?g|webp)$/isu.exec(name);
  if (!match || !Number.isSafeInteger(Number(match[2]))) return;
  const prefix = match[1]!;
  return { prefix, key: prefix + '\0' + match[3]!.toLowerCase(), number: Number(match[2]) };
}

// Group only sibling files, never infer an absent frame or collapse a duplicate.
export function siblingSequences(rows: readonly { name: string; directory: boolean }[], onlyKey?: string) {
  const groups = new Map<string, { prefix: string; frames: Numbered[] }>();
  for (const row of rows) {
    if (row.directory) continue;
    const item = numberedPicture(row.name);
    if (!item || (onlyKey !== undefined && onlyKey !== item.key)) continue;
    const group = groups.get(item.key) ?? { prefix: item.prefix, frames: [] };
    group.frames.push({ name: row.name, number: item.number });
    groups.set(item.key, group);
  }
  const byFirst = new Map<string, Sequence>();
  for (const { prefix, frames } of groups.values()) {
    if (frames.length < 2) continue;
    frames.sort((a, b) => a.number - b.number || (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
    const issues: ImageSequenceSummary['issues'] = [];
    let missing = 0;
    let duplicates = 0;
    for (let i = 1; i < frames.length; i++) {
      const previous = frames[i - 1]!.number;
      const number = frames[i]!.number;
      if (number === previous) {
        duplicates++;
        if (issues.length < 12 && frames[i - 2]?.number !== number) issues.push({ kind: 'duplicate', start: number, end: number });
      } else if (number > previous + 1) {
        missing += number - previous - 1;
        if (issues.length < 12) issues.push({ kind: 'gap', start: previous + 1, end: number - 1 });
      }
    }
    const summary = { prefix, count: frames.length, first: frames[0]!.number, last: frames.at(-1)!.number, missing, duplicates, issues };
    byFirst.set(frames[0]!.name, { frames, summary });
  }
  return byFirst;
}

/** One-based source numbers, reading left to right across each row. */
export function spriteGridCells(layout: SpriteGrid, width: number, height: number) {
  const { columns, rows, margin = 0, spacing = 0 } = layout;
  const w = (width - 2 * margin - (columns - 1) * spacing) / columns;
  const h = (height - 2 * margin - (rows - 1) * spacing) / rows;
  if (w <= 0 || h <= 0 || !Number.isSafeInteger(w) || !Number.isSafeInteger(h)) {
    throw Error('图集无法等分，请调整行列、留边或间距。');
  }
  const count = rows * columns;
  return { count, cell(number: number): SpriteCell {
    if (!Number.isSafeInteger(number) || number < 1 || number > count) throw Error('所选帧超出图集。');
    return { x: margin + (number - 1) % columns * (w + spacing),
      y: margin + Math.floor((number - 1) / columns) * (h + spacing), width: w, height: h };
  } };
}

export function spriteGridPage(relativePath: string, sourceVersion: string, width: number, height: number,
  layout: SpriteGrid, window: ImageSequenceWindow): ImageSequencePage {
  const grid = spriteGridCells(layout, width, height);
  const { offset = 0, limit = ANIMATION_MAX_FRAMES } = window;
  const end = Math.min(grid.count, offset + limit);
  const frames = Array.from({ length: Math.max(0, end - offset) }, (_, i) => ({ relativePath, sourceVersion, number: offset + i + 1 }));
  return { prefix: path.posix.parse(relativePath).name, count: grid.count, first: 1, last: grid.count, missing: 0, duplicates: 0, issues: [],
    sheet: { layout, width, height, cells: frames.map(frame => grid.cell(frame.number)) },
    frames, next: end < grid.count ? end : null };
}

export async function readSequencePage(source: string, relativePath: string, window: ImageSequenceWindow,
  version: (file: string) => Promise<string>, signal: AbortSignal): Promise<ImageSequencePage> {
  const directory = path.dirname(source);
  const leader = path.basename(source);
  const key = numberedPicture(leader)?.key;
  if (!key) throw Error('Expected a numbered frame.');
  const siblings = await readdir(directory, { withFileTypes: true });
  const group = siblingSequences(siblings.filter(file => file.isFile()).map(file => ({ name: file.name, directory: false })), key).get(leader);
  if (!group) throw Error('Sequence changed.');
  const { offset = 0, limit = ANIMATION_MAX_FRAMES } = window;
  const end = offset + limit;
  const prefix = relativePath.slice(0, relativePath.lastIndexOf('/') + 1);
  const frames: ImageSequencePage['frames'] = [];
  for (const { name, number } of group.frames.slice(offset, end)) {
    signal.throwIfAborted();
    frames.push({ number, relativePath: prefix + name, sourceVersion: await version(path.join(directory, name)) });
  }
  return { ...group.summary, frames, next: end < group.frames.length ? end : null };
}
/** A single-page Pixi/TexturePacker action table can nominate existing regular-grid cells.
 * No rotated/trimmed or arbitrary rectangle is guessed. An invalid action leaves the
 * original manual grid available rather than silently dropping a frame. */
export function atlasActionPage(page: ImageSequencePage, relativePath: string, sourceVersion: string,
  layout: SpriteGrid, width: number, height: number, window: ImageSequenceWindow, table: unknown): ImageSequencePage {
  type Dict = Record<string, unknown>;
  const object = (value: unknown): Dict | undefined => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Dict : undefined;
  const data = object(table), meta = object(data?.meta), definitions = object(data?.frames), animations = object(data?.animations);
  if (!definitions || !animations || meta?.image !== path.posix.basename(relativePath) ||
      (meta.scale !== undefined && meta.scale !== '1' && meta.scale !== 1) ||
      (meta.related_multi_packs !== undefined && (!Array.isArray(meta.related_multi_packs) || meta.related_multi_packs.length))) {
    return { ...page, atlas: { actions: [], issue: 'unmatched-table' } };
  }
  const grid = spriteGridCells(layout, width, height);
  const first = grid.cell(1), strideX = first.width + (layout.spacing ?? 0), strideY = first.height + (layout.spacing ?? 0);
  const numberFor = (name: unknown): number | undefined => {
    if (typeof name !== 'string' || !Object.hasOwn(definitions, name)) return;
    const entry = object(definitions[name]), rect = object(entry?.frame);
    if (!entry || !rect || (entry.rotated !== undefined && entry.rotated !== false) ||
      (entry.trimmed !== undefined && entry.trimmed !== false) || rect.w !== first.width || rect.h !== first.height ||
      typeof rect.x !== 'number' || typeof rect.y !== 'number') return;
    const size = object(entry.sourceSize), original = object(entry.spriteSourceSize);
    if ((entry.sourceSize !== undefined && (!size || size.w !== first.width || size.h !== first.height)) ||
      (entry.spriteSourceSize !== undefined && (!original || original.x !== 0 || original.y !== 0 ||
        original.w !== first.width || original.h !== first.height))) return;
    const column = (rect.x - first.x) / strideX, row = (rect.y - first.y) / strideY;
    if (!Number.isInteger(column) || !Number.isInteger(row) || column < 0 || row < 0 ||
      column >= layout.columns || row >= layout.rows) return;
    return row * layout.columns + column + 1;
  };
  const available = Object.entries(animations).filter(([name, frames]) =>
    name.length > 0 && name.length <= 120 && Array.isArray(frames) && frames.length > 0);
  const omittedActions = Math.max(0, available.length - 64);
  const candidates = available.slice(0, 64).map(([name, frames]) => {
      const list = frames as unknown[];
      const numbers = list.slice(0, ANIMATION_MAX_FRAMES).map(numberFor);
      return { name, count: list.length, missing: numbers.filter(n => n === undefined).length,
        ...(list.length > numbers.length && { tooLong: true as const }), numbers };
    });
  const actions = candidates.map(({ name, count, missing, tooLong }) => ({ name, count, missing, ...(tooLong && { tooLong }) }));
  const summary = { actions, ...(omittedActions && { omittedActions }) };
  if (!window.atlasAction) return { ...page, atlas: summary };
  const choice = candidates.find(action => action.name === window.atlasAction);
  if (!choice || choice.missing || choice.tooLong) return { ...page, atlas: { ...summary, issue: 'invalid-action' } };
  const numbers = choice.numbers as number[];
  const offset = window.offset ?? 0, limit = window.limit ?? ANIMATION_MAX_FRAMES, end = Math.min(numbers.length, offset + limit);
  const frames = numbers.slice(offset, end).map(number => ({ relativePath, sourceVersion, number }));
  return { ...page, count: numbers.length, first: Math.min(...numbers), last: Math.max(...numbers),
    frames, next: end < numbers.length ? end : null, sheet: { layout, width, height, cells: frames.map(frame => grid.cell(frame.number)) },
    atlas: { ...summary, selected: choice.name } };
}
