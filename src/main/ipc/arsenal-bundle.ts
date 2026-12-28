import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { BundleLinks, type BundleAction, type BundleSummary } from '../../shared/arsenal-bundle';
import { canonicalPortableProjectRoot, readPortableFile, readVerifiedSeal } from '../services/portable-project-seal';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { pinDestination } from './arsenal-shelf-transfer';
import { categoryNames, names, orientations } from '../../shared/arsenal-dossier-labels';
import { bundleShelfBytes, readBundleShelf } from './arsenal-shelf-backup';
import { collectShelfKnowledge, dossierGroups, redactDossier, completeDossierChain, portableRelative, type PortableKnowledge } from './arsenal-shelf-knowledge';
import { savedShelf, ShelfNotice, type ShelfRecord } from './arsenal-shelf-records';
import { splitSelectedSourceVersion } from '../services/selected-source-version';
import type { ArsenalTransfer } from '../../shared/desktop-automation-api';
import type { ArsenalTransferReport } from '../../shared/fla-library-api';

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const pin = (data: unknown) => sha(stableReceiptJson(data));
const digest = z.hash('sha256');
const manifest = z.strictObject({
  format: z.literal('arsenal-collection-v1'), projects: z.array(digest).max(16),
  links: BundleLinks, shelf: digest, originals: z.array(z.strictObject({ name: z.string().max(32767), hash: digest })).max(4096),
});
const manifestName = 'collection.json', shelfName = 'knowledge.arsenal', media = 'originals';
const maxIndex = 8 * 1024 * 1024;
const projectFile = (index: number) => 'project-' + (index + 1) + '.json';
const stale = () => new ShelfNotice('交接内容或位置已变化，请重新预览。');
type Choice = BundleSummary['choices'][number];
type Selection = { choice: Choice; hash?: string; card?: ShelfRecord; knowledge?: PortableKnowledge[] };

function selections(items: ShelfRecord[], records: PortableKnowledge[]) {
  const result: Selection[] = [];
  for (const chain of dossierGroups(records).values()) {
    const first = chain[0]!;
    if (chain.length > 64 || !completeDossierChain(chain)) continue;
    const knowledge = chain.map(redactDossier);
    result.push({ choice: { id: pin(knowledge), source: first.source.relativePath,
      label: categoryNames[first.category] + ' · ' + names[first.record.entry.field] + ' · ' + knowledge.map(({record:{entry}}) => entry.field === 'orientation' ? orientations[entry.value as keyof typeof orientations] : entry.value).join(' → ') },
      hash: first.source.archiveEntry ? undefined : first.sourceDigest, knowledge });
  }
  for (const row of records) if (row.kind === 'trials') {
    const trial = { ...row, record: { ...row.record, feedback: [] } };
    result.push({ choice: { id: pin(trial), actorItem: trial.record.source.libraryItemName, source: trial.record.source.relativePath,
      label: '试演 · ' + trial.record.source.libraryItemName + ' · ' + ({ rendered: '已试演', 'preview-failed': '预览失败', 'render-failed': '绘制失败' })[trial.record.outcome] + ' · ' + new Date(trial.record.recordedAt).toLocaleString('zh-CN') },
      hash: trial.record.source.archiveEntry ? undefined : trial.record.sourceDigest, knowledge: [trial] });
  }
  for (const item of items) {
    const { candidate, id, source, frameIndex, frameCount, actor } = item.card;
    const { relativePath, libraryItemName, sourceVersion, code, sourceTimelineIndex } = candidate;
    const card = { id, source, frameIndex, frameCount, actor, candidate: { relativePath, libraryItemName, sourceVersion, code, sourceTimelineIndex },
      approved: false, decision: 'none' as const, favorite: false, note: '', tags: [] };
    const history = item.history && { omitted: item.history.omitted, entries: item.history.entries.map(entry =>
      ({ before: entry.before, after: entry.after, source: entry.source, at: entry.at, frameIndex: entry.frameIndex,
        sourceSha256: entry.sourceSha256, candidate: entry.candidate })) };
    const changes = history?.entries.map(entry => (entry.before ?? '未命名') + ' → ' + (entry.after ?? '未命名')).join(' / ');
    result.push({ choice: { id: pin([card, history, item.digest]), actorItem: sourceTimelineIndex === undefined ? libraryItemName : undefined, source: relativePath,
      label: ['选集', libraryItemName, actor, '第 ' + (frameIndex + 1) + ' 帧', changes].filter(Boolean).join(' · ') },
      hash: candidate.archiveEntry ? undefined : item.digest, card: { ...item, card, history } });
  }
  return result;
}

function safeOriginal(name: string) {
  return portableRelative(name) && /\.(fla|png|jpe?g|webp|gif|psd|wav|mp3|mp4|mov)$/iu.test(name) &&
    name.split('/').every(part => !/[. ]$/u.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/iu.test(part));
}
async function original(root: string, name: string, expected: string, limit: number) {
  if (!safeOriginal(name)) return;
  try {
    const file = path.join(root, name);
    if ((await realpath(file)) !== file || await queryWindowsFileAvailability(file, new AbortController().signal) !== 'local') return;
    const data = await readPortableFile(root, name.split('/'), Math.min(limit, 64 * 1024 * 1024));
    if (sha(data) === expected) return data;
  } catch { return; } // Missing, redirected or offline media are reported per selection.
}

async function inspectProject(packagePath: string, sha256: string) {
  const { project, bytes, originProjectId, splitManifest } = await readVerifiedSeal(packagePath, sha256);
  if (splitManifest) throw new ShelfNotice('请使用带齐素材的封存副本，分离清单请先补件。');
  const contents = [
    ...project.characters.flatMap(actor => ['角色 · ' + actor.name, ...(actor.actions ?? []).map(action => actor.name + ' · ' + action.name)]),
    ...project.shots.map(shot => '镜头 · ' + shot.name),
    ...project.assets.map(asset => '素材 · ' + asset.relativePath),
    ...(project.arsenalNotes ?? []).map(note => '场记 · ' + note.text),
  ];
  return { project, originProjectId, bytes, summary: { packagePath, sha256, name: project.name, contents,
    actors: project.characters.map(actor => ({ id: actor.id, name: actor.name })) } };
}

// These are historical references for review in the existing Performance
// Notes workflow. They confer neither a live casting nor an import grant.
function linkedPerformances(links: z.infer<typeof BundleLinks>, works: Awaited<ReturnType<typeof inspectProject>>[], rows: Selection[]) {
  return links.map(({ choice, project, actor, packet }) => {
    const work = works.find(row => row.summary.sha256 === project);
    const character = work?.project.characters.find(row => row.id === actor);
    const anchor = rows.find(row => row.choice.id === choice);
    if (!work || !character || !anchor?.choice.actorItem) throw stale();
    const shots = work.project.shots.filter(shot => shot.layers.some(layer =>
      layer.source.kind === 'character' && layer.source.characterId === actor));
    const details = rows.filter(row => row.choice.source === anchor.choice.source &&
      row.choice.actorItem === anchor.choice.actorItem && row.hash === anchor.hash).map(row => row.choice.label);
    for (const row of rows) if (row.choice.source === anchor.choice.source && row.hash === anchor.hash &&
      row.knowledge?.[0]?.kind === 'dossiers') details.push('原件档案 · ' + row.choice.label);
    for (const note of work.project.arsenalNotes ?? []) {
      const shot = shots.find(row => row.id === note.version.shotId);
      if (shot && (!note.layerId || shot.layers.some(layer => layer.id === note.layerId &&
          layer.source.kind === 'character' && layer.source.characterId === actor)))
        details.push(shot.name + ' · 场记 · ' + note.text);
    }
    for (const ref of packet?.performances ?? []) {
      const shot = shots.find(row => row.id === ref.shotId);
      const layer = shot?.layers.find(row => row.id === ref.layerId);
      const action = character.actions?.find(row => row.id === ref.actionId);
      if (ref.projectId !== work.originProjectId || !action || layer?.source.kind !== 'character' ||
          layer.source.characterId !== actor || !shot?.timelineEvents.some(event => event.type === 'character-action' &&
            event.id === ref.eventId && event.layerId === layer.id && event.actionId === action.id &&
            event.startMs === ref.startMs && event.endMs === ref.endMs)) throw new ShelfNotice('表演引用和选定演员或封存版本不符。');
      details.push(shot.name + ' · ' + action.name + ' · ' + ref.startMs + '–' + ref.endMs + ' ms · 需在本机复核授权');
    }
    return { name: work.project.name + ' · ' + character.name + ' · ' + anchor.choice.source + ' / ' + anchor.choice.actorItem, details, packet };
  });
}

export async function runArsenalBundle(db: DatabaseSync, action: BundleAction, transfer: (directory: string, request: ArsenalTransfer) => Promise<ArsenalTransferReport>, restrictNewLibrary: (root: string) => void, check: () => void): Promise<BundleSummary> {
  check();
  const result: BundleSummary = { choices: [], projects: [], missing: [], bytes: 0 };
  const works: Awaited<ReturnType<typeof inspectProject>>[] = [];
  const files = new Map<string, Buffer>();
  const originals = new Map<string, Buffer>();
  let remaining = 512 * 1024 * 1024;
  if (action.op !== 'open') {
    const source = await canonicalPortableProjectRoot(action.library);
    const origin = pinDestination(action.library, source);
    const { items } = await savedShelf(db, source, undefined, check, true);
    const rows = selections(items, collectShelfKnowledge(db, source, 'bundle'));
    if (action.op === 'list') return { ...result, choices: rows.map(row => row.choice) };
    const chosen = new Set(action.selections);
    const selected = rows.filter(row => chosen.has(row.choice.id));
    if (!selected.length || selected.length !== chosen.size) throw stale();
    const destination = await canonicalPortableProjectRoot(action.destination);
    const target = pinDestination(action.destination, destination);
    for (const ref of action.projects) {
      const project = await inspectProject(ref.packagePath, ref.sha256);
      works.push(project);
      files.set(projectFile(result.projects.length), project.bytes);
      result.projects.push(project.summary);
    }
    result.links = linkedPerformances(action.links ?? [], works, selected);
    const names = new Set<string>();
    for (const row of selected) {
      const name = row.choice.source;
      result.choices.push(row.choice);
      if (originals.has(name) && sha(originals.get(name)!) === row.hash) continue;
      const data = row.hash && !names.has(name.toLowerCase()) && await original(source, name, row.hash, remaining);
      if (!data) { result.missing.push(name); continue; }
      remaining -= data.length;
      names.add(name.toLowerCase());
      originals.set(name, data);
    }
    check();
    const shelf = bundleShelfBytes({ root: source, filters: [], items: selected.flatMap(row => row.card ?? []) },
      selected.flatMap(row => row.knowledge ?? []));
    const index = Buffer.from(JSON.stringify(manifest.parse({ format: 'arsenal-collection-v1',
      projects: action.projects.map(row => row.sha256), links: action.links ?? [],
      originals: [...originals].map(([name, data]) => ({ name, hash: sha(data) })), shelf: sha(shelf) })));
    if (index.length > maxIndex) throw new ShelfNotice('清单过大，请分批交接。');
    files.set(shelfName, shelf);
    result.bytes = [...files.values(), ...originals.values(), index].reduce((n, data) => n + data.length, 0);
    if (result.missing.length) return result;
    result.digest = sha(index);
    origin.check(); target.check();
    result.preview = pin([origin.version, target.version, result.digest]);
    if (!action.confirm) return result;
    if (result.preview !== action.confirm.preview) throw stale();
    const directory = await mkdtemp(path.join(destination, 'Arsenal-'));
    target.check();
    const output = pinDestination(directory, directory);
    // Only new, exclusive files. Publish the manifest last so a partial copy
    // cannot be treated as a completed handoff.
    const put = async (parts: string[], bytes: Buffer) => {
      let parent = directory;
      for (const part of parts.slice(0,-1)) {
        parent = path.join(parent, part);
        output.check();
        await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
        if (await realpath(parent) !== parent) throw stale();
      }
      if (await realpath(parent) !== parent) throw stale();
      check(); origin.check(); target.check(); output.check();
      await writeFile(path.join(parent, parts.at(-1)!), bytes, { flag: 'wx', mode: 0o600 });
    };
    try {
      for (const [name, data] of files) await put([name], data);
      for (const [name, data] of originals) await put([media, ...name.split('/')], data);
      await put([manifestName], index);
    } catch {
      throw new ShelfNotice('打包中断，请勿交付。已写入的文件保留在 ' + directory);
    }
    return { ...result, directory };
  }

  const directory = await canonicalPortableProjectRoot(action.directory);
  const index = await readPortableFile(directory, [manifestName], maxIndex);
  if (sha(index) !== action.digest) throw stale();
  const list = manifest.parse(JSON.parse(index.toString('utf8')));
  result.digest = action.digest;
  result.bytes = index.length;
  for (const [i, hash] of list.projects.entries()) {
    const file = path.join(directory, projectFile(i));
    const project = await inspectProject(file, hash);
    works.push(project);
    result.projects.push(project.summary);
    result.bytes += project.bytes.length;
  }
  const library = path.join(directory, media);
  if (await canonicalPortableProjectRoot(library) !== library) throw stale();
  result.library = library;
  for (const item of list.originals) {
    const bytes = await original(library, item.name, item.hash, remaining);
    if (!bytes) { result.missing.push(item.name); continue; }
    remaining -= bytes.length;
    result.bytes += bytes.length;
  }
  const shelf = await readPortableFile(directory, [shelfName], 32 * 1024 * 1024 + maxIndex);
  if (sha(shelf) !== list.shelf) throw stale();
  const payload = readBundleShelf(shelf);
  const checked = selections(payload.items, payload.knowledge);
  const hashes = new Map(list.originals.map(row => [row.name, row.hash]));
  if (checked.some(row => !row.hash || hashes.get(row.choice.source) !== row.hash) ||
      new Set(checked.map(row => row.choice.source)).size !== list.originals.length ||
      checked.reduce((n,row) => n + (row.knowledge?.length ?? 0),0) !== payload.knowledge.length ||
      payload.knowledge.some(row => row.kind === 'trials' ? row.record.feedback.length :
        row.kind !== 'dossiers' || row.record.note !== redactDossier(row).record.note) ||
      payload.items.some((row,i) => {
        const approved = checked[checked.length - payload.items.length + i]?.card;
        return !approved || pin([row.card,row.history]) !== pin([approved.card,approved.history]);
      }))
    throw stale();
  result.links = linkedPerformances(list.links, works, checked);
  result.choices = checked.map(row => row.choice);
  result.bytes += shelf.length;
  const request = { type: 'restore', file: path.join(directory, shelfName), includeKnowledge: true } as const;
  const reviewed = await transfer(library, request);
  if (!reviewed.sourceVersion || !reviewed.destinationVersion ||
      splitSelectedSourceVersion(reviewed.sourceVersion).digest !== list.shelf) throw stale();
  if (!result.missing.length) result.preview = pin([directory, action.digest, reviewed]);
  check();
  if (action.confirm && action.confirm.preview !== result.preview) throw stale();
  if (action.confirm && !db.prepare('SELECT 1 FROM arsenal_receipts WHERE root=? AND digest=?').get(library, action.digest))
    restrictNewLibrary(library);
  const report = action.confirm ? await transfer(library, { ...request, apply: true,
    expectedSourceVersion: reviewed.sourceVersion, expectedDestinationVersion: reviewed.destinationVersion }) : reviewed;
  const knowledge = report.knowledge;
  const newCards = report.matched + report.detached;
  const newRecords = knowledge ? Math.max(0, knowledge.actorHistory + knowledge.trials + (knowledge.dossiers ?? 0) -
    knowledge.conflicts - knowledge.existing - knowledge.pending - knowledge.damaged) : 0;
  result.restoration = { added: action.confirm ? report.added + (knowledge?.added ?? 0) : newCards + newRecords,
    existing: report.existing + (report.knowledge?.existing ?? 0),
    conflicts: report.conflicts + (report.knowledge?.conflicts ?? 0),
    pending: (knowledge?.damaged ?? 0) + report.damaged + report.unverified + report.missing + report.changed + (report.knowledge?.pending ?? 0) };
  if (action.confirm) {
    check();
    const lookup = db.prepare('SELECT summary FROM arsenal_received_roles WHERE root=? AND source_key=? AND source_digest=? AND seal=? AND character=?');
    const save = db.prepare(`INSERT INTO arsenal_received_roles(root,source_key,source_digest,seal,character,summary) VALUES(?,?,?,?,?,?)
      ON CONFLICT(root,source_key,source_digest,seal,character) DO UPDATE SET summary=excluded.summary`);
    for (const [index, link] of list.links.entries()) {
      const row = checked.find(item => item.choice.id === link.choice)!;
      const key = JSON.stringify([row.choice.source, null, row.choice.actorItem]);
      const identity = [library, key, row.hash!, link.project, link.actor] as const;
      const saved = lookup.get(...identity);
      const earlier: unknown = saved ? JSON.parse(String(saved.summary)) : [];
      const history: unknown[] = Array.isArray(earlier) ? earlier : [earlier];
      const incoming = result.links[index]!;
      if (!history.some(item => pin(item) === pin(incoming)))
        save.run(...identity, JSON.stringify([...history, incoming]));
    }
    db.prepare('INSERT OR IGNORE INTO arsenal_receipts(root,digest) VALUES(?,?)').run(library, action.digest);
  }
  return result;
}
