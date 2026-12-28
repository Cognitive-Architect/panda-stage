import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync } from '../services/selected-source-version';
import { decodeRgbaPng } from '../services/sprite-sheet-atlas';
import { resolveLibrarySource } from './desktop-automation-library';
import { sampleFlaForVisual, type FlaVisualCandidate, type FlaVisualJobs } from './desktop-library-fla-visual';
import type { ArsenalShelf } from './arsenal-shelf';

type Candidate = Required<Pick<FlaVisualCandidate, 'root' | 'relativePath' | 'expectedSource' | 'libraryItemName'>> &
  Pick<FlaVisualCandidate, 'archiveEntry'>;
type Segment = { candidate?: Candidate; status: string };
type Access = Pick<ArsenalShelf, 'mayPreview' | 'takeVisual' | 'canOperateLexical'>;
type Endpoint = {
  candidate: Candidate; frameIndex: number; frameCount: number; sourceDigest: string; previewSha256: string;
  nextCommand: { name: 'library.inspect'; params: FlaVisualCandidate & { resume: { id: string; sourceVersion: string } } };
};
type Sample = { endpoint: Endpoint; selectedVersion: string; pixels: string };
type Observation = { sample: Sample; reason?: never } | { reason: string; sample?: never };
type Pair = { from: number; to: number; reason: string; ends?: never } |
  { from: number; to: number; ends: [Sample, Sample]; reason?: never };

const MAX_SAMPLES = 8;
const fileOf = (candidate: Candidate) => path.join(candidate.root, candidate.relativePath);
const sourceKey = (candidate: Candidate) => JSON.stringify([fileOf(candidate), candidate.expectedSource, candidate.archiveEntry]);
const targetKey = (candidate: Candidate) => JSON.stringify([sourceKey(candidate), candidate.libraryItemName]);

/** Explicit, bounded, read-only sampling of selected candidates. Reuse the
 * same temporary native inspector as visual search; never interpret two
 * matched previews as proof of actor identity, physical contact, or a
 * continuously playable sequence. No sampled image is retained or written. */
export function createPerformanceJoinObservation(jobs: FlaVisualJobs | undefined, access: Access | undefined,
  signal: AbortSignal, deadline: number) {
  let attempts = 0;
  const samples = new Map<string, Observation>();
  const pairs = new Map<object, Pair[]>();
  const pins = new Map<string, string>();
  const allowed = (source: string) => !!access && access.mayPreview(source) && access.canOperateLexical(source, 2);
  async function observe(candidate: Candidate, frameIndex: number): Promise<Observation> {
    // Casting metadata may include ZIP or expanded XFL. This observation
    // currently supports only the single local FLA container with a final
    // synchronous publication guard; other source kinds stay unverified.
    if (candidate.archiveEntry || !/\.fla$/iu.test(candidate.relativePath)) return { reason: 'SOURCE_KIND_UNVERIFIED' };
    const source = fileOf(candidate);
    if (!allowed(source)) return { reason: 'AGENT_PREVIEW_DISABLED' };
    const key = JSON.stringify([targetKey(candidate), frameIndex]);
    const prior = samples.get(key);
    if (prior) return prior;
    if (!jobs?.hasSnapshotPreview) return { reason: 'FLA_INSPECTION_UNAVAILABLE' };
    if (attempts >= MAX_SAMPLES || performance.now() >= deadline) return { reason: 'OBSERVATION_BUDGET' };
    if (jobs.hasActiveInspection()) return { reason: 'INSPECTOR_BUSY' };
    if (!access?.takeVisual(source)) return { reason: 'AGENT_VISUAL_BUDGET' };
    attempts++;
    const selection = { root: candidate.root, relativePath: candidate.relativePath, expectedSource: candidate.expectedSource,
      libraryItemName: candidate.libraryItemName, frameIndex };
    let result: Observation;
    try {
      const observed = await sampleFlaForVisual(selection, source, jobs, signal, deadline, allowed);
      // Limit decoded pixel memory independently of the formal preview limit.
      const { width, height, data } = decodeRgbaPng(observed.png, 4_194_304);
      let visible = false;
      // Transparent RGB is not a visible difference. This compares the exact
      // native preview's own dimensions and RGBA, not normalized body poses.
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]) visible = true;
        else data.fill(0, i, i + 3);
      }
      if (!visible) {
        result = { reason: 'VISIBLE_ENDPOINT_UNAVAILABLE' };
        samples.set(key, result); return result;
      }
      const pixels = createHash('sha256').update(width + ':' + height + ':').update(data).digest('hex');
      result = { sample: { pixels, selectedVersion: observed.selectedVersion, endpoint: {
        candidate, frameIndex: observed.frameIndex, frameCount: observed.frameCount, sourceDigest: observed.sourceDigest,
        previewSha256: createHash('sha256').update(observed.png).digest('hex'),
        nextCommand: { name: 'library.inspect', params: { ...selection, resume: { id: randomUUID(), sourceVersion: observed.selectedVersion } } },
      } } };
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof Error ? error.message : '';
      result = { reason: /^[A-Z][A-Z0-9_]{1,80}$/u.test(reason) ? reason : 'FLA_PREVIEW_UNAVAILABLE' };
    }
    samples.set(key, result);
    return result;
  }
  async function inspect(group: object, segments: readonly Segment[], selected: boolean) {
    const rows: Pair[] = [];
    pairs.set(group, rows);
    for (let from = 0; from + 1 < segments.length; from++) {
      const to = from + 1, a = segments[from]!, b = segments[to]!;
      const base = { from, to };
      if (!a.candidate || !b.candidate) { rows.push({ ...base, reason: 'MISSING_ACTION_NAME' }); continue; }
      if (a.status === 'declared-orientation-mismatch' || b.status === 'declared-orientation-mismatch') {
        rows.push({ ...base, reason: 'DECLARED_ORIENTATION_MISMATCH' }); continue;
      }
      if (targetKey(a.candidate) === targetKey(b.candidate)) {
        rows.push({ ...base, reason: 'SAME_UNSEPARATED_ACTION_CANDIDATE' }); continue;
      }
      if (!selected) { rows.push({ ...base, reason: 'NOT_SELECTED_FOR_OBSERVATION' }); continue; }
      if (!allowed(fileOf(a.candidate)) || !allowed(fileOf(b.candidate))) {
        rows.push({ ...base, reason: 'AGENT_PREVIEW_DISABLED' }); continue;
      }
      // First preview gives the actual candidate timeline extent. The final
      // frame may differ from the first; do not accidentally compare two starts.
      const first = await observe(a.candidate, 0);
      if (!first.sample) { rows.push({ ...base, reason: first.reason }); continue; }
      const end = first.sample.endpoint.frameCount === 1 ? first : await observe(a.candidate, first.sample.endpoint.frameCount - 1);
      if (!end.sample) { rows.push({ ...base, reason: end.reason }); continue; }
      if (end.sample.selectedVersion !== first.sample.selectedVersion || end.sample.endpoint.frameCount !== first.sample.endpoint.frameCount) {
        rows.push({ ...base, reason: 'SOURCE_CHANGED' }); continue;
      }
      const start = await observe(b.candidate, 0);
      if (!start.sample) { rows.push({ ...base, reason: start.reason }); continue; }
      rows.push({ ...base, ends: [end.sample, start.sample] });
    }
  }
  async function preparePublication() {
    // Endpoint inspections have their own content proof. Revalidate only
    // containers with publishable observations (one exact recheck per
    // container, not a hash pass across all cast candidates).
    for (const rows of pairs.values()) for (const pair of rows) for (const sample of pair.ends ?? []) {
      const candidate = sample.endpoint.candidate, key = sourceKey(candidate);
      if (pins.has(key)) continue;
      pins.set(key, '');
      const source = fileOf(candidate);
      if (!allowed(source)) continue;
      try {
        const pin = await resolveLibrarySource(candidate, true, new HashService(), signal, allowed);
        if (!pin.reason && pin.kind === 'fla' && pin.source === source && allowed(source)) pins.set(key, pin.selectedVersion);
      } catch { signal.throwIfAborted(); }
    }
  }
  function publish(group: object) {
    // Synchronous final permission and metadata checks after all awaited
    // reads; do not leak a preview receipt from a revoked/changed source.
    return (pairs.get(group) ?? []).map(({ from, to, reason, ends }) => {
      const base = { from, to };
      if (!ends) return { ...base, status: 'unverified', reason };
      if (ends.some(({ endpoint }) => !allowed(fileOf(endpoint.candidate)))) return { ...base, status: 'unverified', reason: 'AGENT_PREVIEW_DISABLED' };
      if (ends.some(({ endpoint, selectedVersion }) => pins.get(sourceKey(endpoint.candidate)) !== selectedVersion ||
        !matchesSelectedSourceSync(fileOf(endpoint.candidate), selectedVersion))) return { ...base, status: 'unverified', reason: 'SOURCE_CHANGED_OR_UNAVAILABLE' };
      return { ...base, status: ends[0].pixels === ends[1].pixels ? 'preview-match' : 'preview-difference',
        basis: 'exact-native-preview-pixels', end: ends[0].endpoint, start: ends[1].endpoint };
    });
  }
  return { inspect, preparePublication, publish };
}
