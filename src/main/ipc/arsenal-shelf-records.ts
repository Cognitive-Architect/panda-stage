import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ArsenalCardSchema, ArsenalActorCorrectionSchema, type ArsenalActorCorrection, type ArsenalCard, type ArsenalFilter, type ArsenalVariantComparison } from '../../shared/fla-library-api';
import { openLibraryRoot } from './desktop-automation-library';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { aspectSimilarity } from '../services/library-visual-aspects';

// Only fixed user-facing diagnostics may cross the command boundary.
export class ShelfNotice extends Error {}
// A selected FLA or exact ZIP member has one pinned container identity.
// Expanded XFL bundles depend on multiple independently mutable members;
// checking DOMDocument alone cannot prove their final actor record version.
export function supportsSingleContainerActorProof(source: { relativePath: string; archiveEntry?: string; sourceVersion: string }): boolean {
  return (/\.fla$/iu.test(source.relativePath) && !source.archiveEntry &&
    !source.sourceVersion.startsWith('xfl:') && !source.sourceVersion.startsWith('zip:')) ||
    (/\.zip$/iu.test(source.relativePath) && !!source.archiveEntry && source.sourceVersion.startsWith('zip:'));
}


// Actor membership is shared by frames, never by similar-looking names or by a replacement file.
export { shelfSymbolKey as actorKey } from '../../shared/fla-library-api';
export const symbolExpression = `json_array(json_extract(card,'$.candidate.relativePath'),
  json_extract(card,'$.candidate.archiveEntry'),json_extract(card,'$.candidate.sourceVersion'),
  coalesce(json_extract(card,'$.candidate.sourceTimelineIndex'),json_extract(card,'$.candidate.libraryItemName')))`;
export const sameSymbol = `root=? AND ${symbolExpression}=?`;
// The catalog metadata can collide after a replacement with the same size
// and timestamp. Group writes only within the stored byte identity (or the
// separate metadata-only legacy subgroup).
export const actorIdentity = "json_extract(identity,'$[1]')";
export const actorTargetExpression = `json_array(json_extract(card,'$.candidate.relativePath'),
  json_extract(card,'$.candidate.archiveEntry'),
  coalesce(json_extract(card,'$.candidate.sourceTimelineIndex'),json_extract(card,'$.candidate.libraryItemName')))`;
export const sameActorSource = `root=? AND ${actorTargetExpression}=? AND ${actorIdentity}=?`;
export function actorTargetKey(candidate: ArsenalCard['candidate']) {
  return JSON.stringify([candidate.relativePath, candidate.archiveEntry ?? null, candidate.sourceTimelineIndex ?? candidate.libraryItemName]);
}
export function actorIdentityKey(card: ArsenalCard, identity: string) {
  const digest = savedDigest(card, identity);
  return digest ? 'sha256:' + digest : card.candidate.sourceVersion;
}
export function actorHistory(value: unknown): { entries: ArsenalActorCorrection[]; omitted: number } {
  if (typeof value !== 'string') return { entries: [], omitted: 0 };
  const raw = JSON.parse(value);
  if (!Array.isArray(raw.entries) || !Number.isSafeInteger(raw.omitted) || raw.omitted < 0 || raw.entries.length > 16)
    throw new ShelfNotice('演员修正记录损坏，请保留原选集。');
  return { entries: raw.entries.map((entry: unknown) => ArsenalActorCorrectionSchema.parse(entry)), omitted: raw.omitted };
}
export function appendActorHistory(value: unknown, card: ArsenalCard, identity: string, after: string | null,
  source: ArsenalCard['source'], reason?: string) {
  const previous = actorHistory(value);
  const before = card.actor ?? null;
  if (before === after) return previous;
  const { relativePath, archiveEntry, libraryItemName, sourceVersion, sourceTimelineIndex } = card.candidate;
  const entry = ArsenalActorCorrectionSchema.parse({ before, after, source, reason, at: new Date().toISOString(),
    candidate: { relativePath, archiveEntry, libraryItemName, sourceVersion, sourceTimelineIndex },
    frameIndex: card.frameIndex, sourceSha256: savedDigest(card, identity) });
  return { entries: [...previous.entries, entry].slice(-16), omitted: previous.omitted + (previous.entries.length >= 16 ? 1 : 0) };
}

// Old cards used metadata alone. New cards keep the inspection digest inside
// the private database key, never in a renderer-provided field or thumbnail.
export function keyFor(candidate: ArsenalCard['candidate'], index: number, digest?: string) {
  const { relativePath, sourceVersion, archiveEntry, libraryItemName } = candidate;
  return JSON.stringify([relativePath, digest ? 'sha256:' + digest : sourceVersion, archiveEntry, candidate.sourceTimelineIndex ?? libraryItemName, index]);
}

export function savedDigest(card: ArsenalCard, identity: string) {
  const digest = /^sha256:([0-9a-f]{64})$/u.exec(String(JSON.parse(identity)[1]))?.[1];
  return digest && keyFor(card.candidate, card.frameIndex, digest) === identity ? digest : undefined;
}

export type ShelfRecord = { card: ArsenalCard; digest?: string; history?: ReturnType<typeof actorHistory>; cover(): Uint8Array | undefined };
// The selected batch is known before any target card is inserted. Resolve
// groups by the same exact content/target identity as actor edits. A legacy
// card without a digest can only become a detached shelf record on restore.
const transferActorGroup = (target: string, identity: string) => JSON.stringify([target, identity]);
export function createTransferActorPlan() {
  const groups = new Map<string, { label: string | null; mixed: boolean }>();
  const frames = new Set<string>(), duplicates = new Set<string>();
  return {
    add({ card, digest }: Pick<ShelfRecord, 'card' | 'digest'>) {
      const candidate = { ...card.candidate, sourceVersion: 'shelf:' + card.candidate.code };
      const identity = keyFor(candidate, card.frameIndex, digest);
      const key = transferActorGroup(actorTargetKey(candidate), actorIdentityKey({ ...card, candidate }, identity));
      const label = card.actor ?? null;
      const group = groups.get(key);
      if (group) { if (group.label !== label) group.mixed = true; }
      else groups.set(key, { label, mixed: false });
      if (frames.has(identity)) duplicates.add(identity);
      else frames.add(identity);
    },
    mixed(target: string, identity: string) { return groups.get(transferActorGroup(target, identity))?.mixed === true; },
    duplicate(identity: string) { return duplicates.has(identity); },
  };
}
export type TransferActorPlan = ReturnType<typeof createTransferActorPlan>;
export type ShelfRecords = { root: string; items: ShelfRecord[]; filters: Pick<ArsenalFilter, 'group' | 'query'>[] };

// Snapshot user decisions only. Read a cover just before inserting or exporting
// that row, checking it hasn't changed while another file was being checked.
export async function savedShelf(db: DatabaseSync, directory: string, ids?: string[], authorize?: (root: string) => void, includeKnowledge = false, knowledgeOnly = false): Promise<ShelfRecords> {
  if (!path.isAbsolute(directory)) throw new ShelfNotice('请选择完整的素材目录。');
  authorize?.(directory);
  const root = await openLibraryRoot(directory).catch(() => path.resolve(directory));
  authorize?.(root);
  if (knowledgeOnly) return { root, items: [], filters: [] };
  const image = db.prepare('SELECT image FROM choices WHERE root=? AND id=? AND card=? AND identity=?' + (includeKnowledge ? ' AND actor_history IS ?' : ''));
  const rows = db.prepare('SELECT id,card,identity' + (includeKnowledge ? ',actor_history' : '') + ' FROM choices WHERE root=?' +
    (ids ? ' AND id IN (SELECT value FROM json_each(?))' : '') + ' ORDER BY rowid').all(root, ...(ids ? [JSON.stringify(ids)] : []));
  const filters = ids ? [] : db.prepare('SELECT category,query FROM saved_filters WHERE root=? ORDER BY rowid').all(root)
    .map(r => ({ group: r.category as ArsenalFilter['group'], query: String(r.query) }));
  if (!rows.length && !filters.length && !includeKnowledge) throw new ShelfNotice('原目录没有可迁移的选集。');
  return { root, filters, items: rows.map(r => {
    const card = ArsenalCardSchema.parse(JSON.parse(String(r.card)));
    const history = includeKnowledge ? actorHistory(r.actor_history) : undefined;
    return { card, digest: savedDigest(card, String(r.identity)), ...(history && (history.entries.length || history.omitted) ? { history } : {}), cover() {
      authorize?.(root);
      const bytes = image.get(root, r.id!, r.card!, r.identity!, ...(includeKnowledge ? [r.actor_history ?? null] : []))?.image;
      return bytes instanceof Uint8Array ? bytes : undefined;
    } };
  }) };
}


export function recordedVariantKey({ card, digest }: { card: ArsenalCard; digest?: string }) {
  const { candidate, frameIndex, id } = card;
  const target = candidate.sourceTimelineIndex === undefined ? ['symbol', candidate.libraryItemName] : ['scene', candidate.sourceTimelineIndex];
  return digest ? JSON.stringify([digest, candidate.archiveEntry ?? null, target, frameIndex]) : JSON.stringify(['unverified', id]);
}

type VariantMember = ArsenalVariantComparison['groups'][number]['members'][number];
function coverRecommendation(members: VariantMember[]) {
  const whole = members.filter(member => member.partEvidence === 'whole-image-observed');
  const eligible = whole.length ? whole : members;
  if (eligible.some(member => !member.originalSize)) return {
    reason: whole.length ? 'whole-image-observed-size-unverified' as const : 'size-unverified' as const,
    preferredIds: whole.map(member => member.id),
  };
  const area = (member: VariantMember) => BigInt(member.originalSize!.width) * BigInt(member.originalSize!.height);
  const largest = eligible.reduce((max, member) => area(member) > max ? area(member) : max, 0n);
  return { reason: whole.length ? 'whole-image-observed-size' as const : 'recorded-size' as const,
    preferredIds: eligible.filter(member => area(member) === largest).map(member => member.id) };
}

/** Compare only the record of an exact inspected source, target and frame.
 * Every card retains its separate path, metadata version and author feedback.
 * No image decoding, semantic identity or current-file equality is inferred. */
export function compareRecordedFrames(records: readonly { card: ArsenalCard; digest?: string; cover?: Uint8Array }[],
  purpose: ArsenalVariantComparison['purpose']): ArsenalVariantComparison {
  const groups = new Map<string, { digest?: string; members: ArsenalVariantComparison['groups'][number]['members'] }>();
  for (const { card, digest } of records) {
    const { candidate, frameIndex, frameCount, originalSize, id, partEvidence } = card;
    const key = recordedVariantKey({ card, digest });
    const group = groups.get(key) ?? { digest, members: [] };
    group.members.push({ id, candidate, frameIndex, frameCount, originalSize, partEvidence });
    groups.set(key, group);
  }
  return { purpose, groups: [...groups.values()].map(({ digest, members }) => {
    const base = { members, ...(digest ? { sourceSha256: digest } : {}),
      basis: !digest ? 'unverified' as const : members.length > 1 ? 'same-recorded-frame' as const : 'recorded-frame' as const };
    if (!digest) return { ...base, reason: 'source-identity-unverified', preferredIds: [] };
    if (purpose === 'edit') {
      // Exact-source duplicates share evidence, but only suggest records actually
      // observed through the native editable preview.
      const editable = members.filter(member => member.partEvidence === 'editable-parts-observed');
      return { ...base, reason: editable.length ? 'editable-parts-observed' : 'editable-parts-unverified', preferredIds: editable.map(member => member.id) };
    }
    return { ...base, ...coverRecommendation(members) };
  }) };
}


type VariantRecord = { card: ArsenalCard; digest?: string; cover?: Uint8Array };
const layoutSide = 16, layoutPixels = layoutSide * layoutSide;
/** Saved covers are bounded local thumbnails, not original pixels or actor recognition.
 * Reuse the existing PNG decoder and visual contour/appearance comparison. */
function variantLayout(bytes?: Uint8Array) {
  if (!bytes || bytes.byteLength > 1024 * 1024) return;
  try {
    const { width, height, data } = decodeRgbaPng(bytes, 384 * 384);
    const layout = new Float32Array(layoutPixels * 3);
    // Area-bin the already-retained cover, composited onto white just like
    // the basic library encoder. No new source read or rendering.
    for (let y = 0; y < layoutSide; y++) for (let x = 0; x < layoutSide; x++) {
      const left = Math.floor(x * width / layoutSide), top = Math.floor(y * height / layoutSide);
      const right = Math.max(left + 1, Math.floor((x + 1) * width / layoutSide));
      const bottom = Math.max(top + 1, Math.floor((y + 1) * height / layoutSide));
      const pos = y * layoutSide + x, count = (right - left) * (bottom - top);
      for (let sy = top; sy < bottom; sy++) for (let sx = left; sx < right; sx++) {
        const i = (sy * width + sx) * 4, alpha = data[i + 3]! / 255;
        for (let channel = 0; channel < 3; channel++) {
          const index = pos + channel * layoutPixels;
          layout[index]! += ((data[i + channel]! / 255) * alpha + 1 - alpha) / count;
        }
      }
    }
    // Uniform/blank covers are not positive outline evidence.
    let energy = 0;
    for (let i = 0; i < layoutPixels; i++) for (let channel = 0; channel < 3; channel++) {
      const j = channel * layoutPixels + i;
      if (i % layoutSide) energy += (layout[j]! - layout[j - 1]!) ** 2;
      if (i >= layoutSide) energy += (layout[j]! - layout[j - layoutSide]!) ** 2;
    }
    if (energy < 1) return;
    return layout;
  } catch { return; }
}

const variantPair = (a: string, b: string) => JSON.stringify([a, b].sort());
export function compareSimilarRecordedFrames(records: readonly VariantRecord[], purpose: ArsenalVariantComparison['purpose'],
  separated: ReadonlySet<string>): Pick<ArsenalVariantComparison, 'similarGroups' | 'actorLinks'> {
  const eligible = records.flatMap(record => {
    // Historical byte identity is mandatory; a metadata-only card can never
    // prove that a hypothesis refers to a stable version.
    if (!record.digest) return [];
    const layout = variantLayout(record.cover);
    return layout ? [{ ...record, layout }] : [];
  });
  type Row = typeof eligible[number];
  type Reason = 'appearance' | 'recolor-possible' | 'parts-variant-possible';
  const compared = new Map<string, Reason[]>();
  function visualRelation(a: Row, b: Row): Reason[] {
    const key = variantPair(a.card.id, b.card.id), cached = compared.get(key);
    if (cached) return cached;
    const appearance = aspectSimilarity('composition', 0, a.layout, b.layout);
    const contour = aspectSimilarity('pose', 0, a.layout, b.layout);
    // Strong shared arrangement and contours are only a visual hypothesis.
    // This threshold is only a visual signal; assignments and explicit
    // separations still govern the original similar-version grouping.
    if (contour < .88 || appearance < .72) { compared.set(key, []); return []; }
    const result: Reason[] = ['appearance'];
    if (aspectSimilarity('color', 0, a.layout, b.layout) < .8) result.push('recolor-possible');
    if (a.card.partEvidence && b.card.partEvidence && a.card.partEvidence !== b.card.partEvidence) result.push('parts-variant-possible');
    compared.set(key, result);
    return result;
  }
  function relation(a: Row, b: Row): Reason[] {
    if (separated.has(variantPair(a.card.id, b.card.id))) return [];
    if (a.card.actor && b.card.actor && a.card.actor !== b.card.actor) return [];
    return visualRelation(a, b);
  }
  const groups: Row[][] = [];
  // Complete-link grouping avoids a chain of pairwise similarities joining
  // candidates that fail their direct visual comparison or director split.
  for (const row of eligible) {
    const group = groups.find(rows => rows.every(other => relation(row, other).length));
    if (group) group.push(row); else groups.push([row]);
  }
  const similarGroups = groups.flatMap<NonNullable<ArsenalVariantComparison['similarGroups']>[number]>(group => {
    if (group.length < 2 || new Set(group.map(recordedVariantKey)).size < 2) return [];
    const reasons = [...new Set(group.flatMap((row, i) => group.slice(i + 1).flatMap(other => relation(row, other))))];
    const members = group.map(({ card: { id, candidate, frameIndex, frameCount, originalSize, partEvidence } }) =>
      ({ id, candidate, frameIndex, frameCount, originalSize, partEvidence }));
    const editable = members.filter(member => member.partEvidence === 'editable-parts-observed');
    if (purpose === 'edit') return [{ members, reasons, basis: 'retained-cover-hypothesis' as const,
      reason: editable.length ? 'editable-parts-observed' as const : 'editable-parts-unverified' as const, preferredIds: editable.map(member => member.id) }];
    return [{ members, reasons, basis: 'retained-cover-hypothesis' as const, ...coverRecommendation(members) }];
  });
  // Read only the exact retained cards in the request. The same visual
  // layout comparison above is reused; no new source reads or model calls.
  // Do not conflate a match of cover layout, recorded editable/whole
  // classification, name or human assignment with verified identity.
  type Link = NonNullable<ArsenalVariantComparison['actorLinks']>['rows'][number];
  const links: Link[] = [];
  const source = (record: VariantRecord) => JSON.stringify([record.card.candidate.relativePath, record.card.candidate.archiveEntry ?? null]);
  const exact = records.filter(record => !!record.digest && supportsSingleContainerActorProof(record.card.candidate));
  const eligibleById = new Map(eligible.map(row => [row.card.id, row]));
  let comparedPairs = 0, unknownPairs = 0;
  for (const [i, first] of records.entries()) for (const second of records.slice(i + 1)) {
    if (source(first) === source(second)) continue;
    if (!exact.includes(first) || !exact.includes(second)) { unknownPairs++; continue; }
    comparedPairs++;
    const nameA = first.card.candidate.libraryItemName.normalize('NFC');
    const nameB = second.card.candidate.libraryItemName.normalize('NFC');
    const name = nameA === nameB ? 'same-authored-name' : nameA.split('/').at(-1) === nameB.split('/').at(-1)
      ? 'same-leaf-different-path' : 'different-name';
    const structure = first.card.partEvidence && second.card.partEvidence
      ? first.card.partEvidence === second.card.partEvidence ? 'same-recorded-class' : 'different-recorded-class' : 'unknown';
    const a = eligibleById.get(first.card.id), b = eligibleById.get(second.card.id);
    const visual = a && b ? visualRelation(a, b).length ? 'similar-retained-cover' : 'different-retained-cover' : 'unknown';
    const variantSeparated = separated.has(variantPair(first.card.id, second.card.id));
    const bothAssigned = first.card.actor && second.card.actor;
    const status = bothAssigned ? first.card.actor === second.card.actor ? 'recorded-same-assignment' : 'recorded-conflict' :
      variantSeparated ? 'unknown' : name !== 'different-name' && visual === 'different-retained-cover' ? 'name-visual-conflict' :
      name !== 'different-name' || visual === 'similar-retained-cover' ? 'hypothesis' : 'unknown';
    if (status === 'unknown' && !variantSeparated) { unknownPairs++; continue; }
    const member = ({ card, digest }: VariantRecord) => ({
      id: card.id, candidate: card.candidate, frameIndex: card.frameIndex, frameCount: card.frameCount,
      originalSize: card.originalSize, partEvidence: card.partEvidence, sourceSha256: digest!, ...(card.actor && {actor:card.actor}),
    });
    links.push({members:[member(first), member(second)], name, structure, visual, variantSeparated, status});
  }
  // Conflicting author decisions and already-separated pairs first.
  const priority = (link: Link) => link.status === 'recorded-conflict' ? 0 : link.variantSeparated ? 1 :
    link.status === 'name-visual-conflict' ? 2 : link.status === 'recorded-same-assignment' ? 3 : 4;
  links.sort((a,b) => priority(a) - priority(b));
  return {similarGroups, actorLinks:{basis:'selected-historical-records', comparedPairs, unknownPairs,
    rows:links.slice(0,12), omitted:Math.max(0, links.length-12)}};
}
