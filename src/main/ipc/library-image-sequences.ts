import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { ANIMATION_MAX_FRAMES } from '../../domain/models/animation';
import type { ImageSequencePage, ImageSequenceSummary, ImageSequenceWindow } from '../../shared/library-image-sequence-api';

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