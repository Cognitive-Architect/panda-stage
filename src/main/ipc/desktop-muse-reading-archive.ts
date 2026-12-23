import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { MuseReadingActionSchema, MuseReadingLocationSchema, MuseReadingSegmentSchema, type MuseReadingAction, type MuseReadingScope } from '../../shared/muse-reading-archive';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const metadata = z.strictObject({
  key: z.string().regex(/^segment-[0-9]+$/u), at: MuseReadingLocationSchema,
  retain: z.enum(['excerpt', 'citation']), hash: hashSchema,
});
const manifestSchema = z.strictObject({
  projectId: z.uuid(), workId: z.uuid(), version: z.string().min(1).max(120), rootDigest: hashSchema,
  title: z.string().min(1).max(120), revision: z.int().positive(),
  segments: z.array(metadata).min(1).max(8192),
}).superRefine((row, ctx) => {
  let next = 1;
  for (const segment of row.segments) {
    if (segment.at.start !== next || segment.key !== 'segment-' + next)
      ctx.addIssue({ code: 'custom', message: 'Reading index is not contiguous.' });
    next = segment.at.end + 1;
  }
  if (row.revision !== row.segments.length) ctx.addIssue({ code: 'custom', message: 'Reading index revision differs from its sequence.' });
});
const limits = { maxBytes: 8 * 1024 * 1024, label: 'Local source reading index' };
const contentLimits = { maxBytes: 32 * 1024, label: 'Local source reading segment' };

export function createMuseReadingArchive(userData: string) {
  const writes = new ProjectOperationCoordinator();
  return async (rawScope: MuseReadingScope, input: MuseReadingAction, stillCurrent: () => Promise<boolean>) => {
    const action = MuseReadingActionSchema.parse(input);
    // Main provides the pinned physical root. Never re-key an archive by
    // following a later path alias or directory relocation.
    const scope = rawScope;
    const verifyRoot = () => {
      if (realpathSync.native(scope.root) !== scope.root) throw Error('已固定的工程目录身份发生变化。');
    };
    verifyRoot();
    const rootDigest = digest(scope.root);
    const directory = path.join(userData, 'muse-reading', digest([scope.root, scope.projectId, scope.workId, scope.version]));
    const index = path.join(directory, 'index.json');
    const mustCurrent = async () => { if (!await stillCurrent()) throw Error('当前工程或读取会话已变化。'); verifyRoot(); };
    const versionScope = { projectId: scope.projectId, workId: scope.workId, version: scope.version };
    const load = async () => {
      const row = await readBoundedJsonFile(index, limits.maxBytes, manifestSchema, limits.label);
      if (row && (row.projectId !== scope.projectId || row.workId !== scope.workId || row.version !== scope.version || row.rootDigest !== rootDigest))
        throw Error('阅读记录不属于当前原著版本。');
      return row;
    };
    const fileFor = (row: z.infer<typeof metadata>) => path.join(directory, row.key + '-' + row.hash + '.json');
    const read = async (row: z.infer<typeof metadata>) => {
      const value = await readBoundedJsonFile(fileFor(row), contentLimits.maxBytes, MuseReadingSegmentSchema, contentLimits.label);
      if (!value || digest(value) !== row.hash || value.retain !== row.retain || digest(value.at) !== digest(row.at))
        throw Error('此段来源已损坏或与原版本不符。');
      return value;
    };
    const summarize = (row: z.infer<typeof manifestSchema> | null) => ({
      ...versionScope, title: row?.title ?? null, revision: row?.revision ?? 0,
      count: row?.segments.length ?? 0, readThrough: row?.segments.at(-1)?.at ?? null,
      beyondReadThrough: 'unknown' as const,
    });
    if (action.kind === 'append') return writes.runExclusive(index, async () => {
      await mustCurrent();
      const prior = await load(), segment = action.segment;
      if ((prior?.revision ?? 0) !== action.expectedRevision) throw Error('阅读记录已更新，请先重新读取。');
      if (prior && prior.title !== action.title) throw Error('同一原著版本的已保存标题不匹配。');
      const expectedStart = (prior?.segments.at(-1)?.at.end ?? 0) + 1;
      if (segment.at.start !== expectedStart) throw Error('续读位置不连续，请从上一段结尾继续。');
      const entry = metadata.parse({ key: 'segment-' + expectedStart, at: segment.at, retain: segment.retain, hash: digest(segment) });
      const next = manifestSchema.parse({ ...versionScope, rootDigest, title: action.title, revision: action.expectedRevision + 1,
        segments: [...(prior?.segments ?? []), entry] });
      const file = fileFor(entry);
      const existing = await readBoundedJsonFile(file, contentLimits.maxBytes, MuseReadingSegmentSchema, contentLimits.label);
      if (existing) {
        if (digest(existing) !== entry.hash) throw Error('原有分段文件不匹配，不能覆盖。');
      } else {
        // An interrupted append may leave an unindexed exact chunk. Its content
        // is unreachable until the private index atomically publishes it.
        await writeDurableJsonFile(segment, { ...contentLimits, targetPath: file, temporaryPath: file + '.' + randomUUID() + '.tmp',
          replaceExisting: false, afterSync: mustCurrent });
      }
      await writeDurableJsonFile(next, { ...limits, targetPath: index, temporaryPath: index + '.' + randomUUID() + '.tmp', afterSync: mustCurrent });
      return { ...summarize(next), appended: entry };
    });
    const prior = await load();
    if (action.kind === 'list') {
      const page = prior?.segments.slice(action.offset, action.offset + action.limit) ?? [];
      const search = action.search?.normalize('NFKC').toLowerCase();
      const rows = [];
      for (const row of page) {
        if (!search) { rows.push(row); continue; }
        const value = await read(row);
        const words = [row.at.volume, row.at.chapter, row.at.scene, value.retain === 'excerpt' ? value.text : value.citation]
          .filter(Boolean).join(' ').normalize('NFKC').toLowerCase();
        if (words.includes(search)) rows.push(row);
      }
      await mustCurrent();
      const scannedThrough = action.offset + page.length;
      return { ...summarize(prior), rows, scanned: page.length, nextOffset: prior && scannedThrough < prior.segments.length ? scannedThrough : null };
    }
    if (!prior) throw Error('没有对应的已读原著版本。');
    const excerpts = [], citations = [];
    for (const key of action.keys) {
      const row = prior.segments.find(segment => segment.key === key);
      if (!row) throw Error('未读或不存在的原文段不能选择。');
      const selected = await read(row);
      if (selected.retain === 'excerpt') excerpts.push({ key, at: row.at, text: selected.text });
      else citations.push({ key, at: row.at, citation: selected.citation });
    }
    const selected = { ...summarize(prior), excerpts, citations };
    if (Buffer.byteLength(JSON.stringify(selected), 'utf8') > 75_000)
      throw Error('所选证据超过单次改编 75000 字节限制，请减少段数。');
    await mustCurrent();
    return selected;
  };
}
