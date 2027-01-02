import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { runArsenalBundle } from './arsenal-bundle';
import { permissionRecords, type KnowledgeGuard, type StoreProof } from '../services/arsenal-knowledge-witness';
import { ActorTrialRecordSchema, ArsenalCardSchema, ArsenalMaterialActionSchema, shelfApproval, type ArsenalCard, type ArsenalFilter, type ArsenalShelfAction, type FlaLibraryResult, type ArsenalRelatedScope } from '../../shared/fla-library-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import { libraryTargetCode, openLibraryRoot, resolveLibrarySource, type SymbolSource, type LibrarySourceEvidence } from './desktop-automation-library';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import { isLibraryDescendant } from './desktop-automation-library-index';

import { actorKey, actorIdentity, actorIdentityKey, actorTargetExpression, actorTargetKey, actorHistory, appendActorHistory, compareRecordedFrames, compareSimilarRecordedFrames, recordedVariantKey, keyFor, sameActorSource, sameSymbol, savedDigest, ShelfNotice, symbolExpression, supportsSingleContainerActorProof } from './arsenal-shelf-records';
import { outerZipVersion } from '../services/fla-library-zip';
import { runArsenalCollections, literalShelfFilter } from './arsenal-collections';
import { createAgentAccess } from './arsenal-access';
import { transferShelf } from './arsenal-shelf-transfer';
import { taxonomyMappings, changeTaxonomy, taxonomyExpansions } from './arsenal-taxonomy';
import type { ArsenalProjectVerifier, ArsenalRelatedUseProof } from './arsenal-related-use';
import { actorFolderBindings, runActorWork } from './arsenal-actor-work';
import { recordActorTrial, runActorTrials } from './arsenal-actor-trials';
import { materialDetached, runMaterialLinks } from './arsenal-material-links';
export { actorKey, ShelfNotice };

type Selector = ReturnType<typeof createDesktopFlaInspectionJobs>['shelfSelection'];
type Response = Extract<FlaLibraryResult, { kind: 'shelf' | 'collections' | 'thumbnail' | 'material-links' | 'material-description' | 'material-author' | 'material-author-recorded' | 'material-related' | 'material-related-target' | 'material-related-recorded' | 'material-dossier' | 'material-dossier-recorded' | 'actor-trials' | 'actor-work' }>;
export type ArsenalShelf = ReturnType<typeof createArsenalShelf>;
export function storeOwner(db: DatabaseSync): string {
  const owner = db.prepare('SELECT owner FROM arsenal_store_identity WHERE singleton=1').get()?.owner;
  if (typeof owner !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(owner))
    throw Error('本机知识资料归属凭证无效。');
  return owner;
}


function approvalChange(current: ArsenalCard, source: ArsenalCard['source'], approved?: boolean) {
  if (approved == null) return {};
  const other = source === 'agent' ? 'director' : 'agent';
  const keepOther = shelfApproval(current, other);
  // A pre-attribution card retains its unknown mark when a new vote is undone.
  const legacy = current.legacyApproval || (current.approved && !current.approvedBy);
  return {
    approved: approved || keepOther || legacy,
    approvedBy: approved ? (keepOther ? 'both' : source) : keepOther ? other : undefined,
    legacyApproval: legacy || undefined,
  };
}

async function reduce(pngBase64: string) {
  const { nativeImage } = await import('electron');
  const image = nativeImage.createFromBuffer(Buffer.from(pngBase64, 'base64'));
  if (image.isEmpty()) throw Error('未取得这张图，请重选。');
  const { width, height } = image.getSize();
  if (Math.max(width, height) <= 384) return image.toPNG();
  return image.resize(width > height ? { width: 384 } : { height: 384 }).toPNG();
}

// Unlike the search indexes these records are user choices. Keep them in a
// separate, durable database. No directory is created alongside source files.
export function createArsenalShelf(userData: string, thumbnail = reduce,
  relatedUse?: (scope: ArsenalRelatedScope, sourceDigest: string, targetDigest: string) => Promise<ArsenalRelatedUseProof | undefined>, verifyProject?: ArsenalProjectVerifier, assertDirectory: KnowledgeGuard = () => undefined) {
  let handle: DatabaseSync | undefined;
  // Capture the actual SQLite file after initialization. Directory/marker
  // ownership alone cannot authorize a detached or replaced native handle.
  let handleFileIdentity: string | undefined, permissionFileVersion: string | undefined, handleStoreOwner: string | undefined;
  const databaseFile = path.join(userData, 'arsenal-choices-v1.sqlite');
  const databaseWitness = () => {
    const info = lstatSync(databaseFile, { bigint: true, throwIfNoEntry: false });
    if (!info?.isFile() || info.nlink !== 1n || info.size < 100n) throw Error('本机知识资料不完整。');
    return { identity: [info.dev, info.ino, info.birthtimeNs].join(':'), size: info.size, version: [info.size, info.mtimeNs, info.ctimeNs].join(':') };
  };
  // The existing single-step shelf Undo needs only a short-lived Main-owned
  // receipt of the exact peer labels. Never accept caller-supplied old labels.
  // Actor history remains the durable record of every forward/reverse change.
  function actorPeers(db: DatabaseSync, root: string, target: string, identity: string) {
    return db.prepare('SELECT id,card,identity,actor_history FROM choices WHERE ' + sameActorSource + ' ORDER BY id')
      .all(root, target, identity).map(row => ({
        card: ArsenalCardSchema.parse(JSON.parse(String(row.card))), identity: String(row.identity),
        history: typeof row.actor_history === 'string' ? row.actor_history : null,
      }));
  }
  type Peer = ReturnType<typeof actorPeers>[number];
  const actorState = (peers: Peer[]) => {
    const digest = createHash('sha256');
    for (const { card, identity, history } of peers)
      digest.update(JSON.stringify([card.id, identity, card.actor ?? null, history]) + '\n');
    return digest.digest('hex');
  };
  type ActorChange = { target: string; identity: string; before: (string | null)[]; after: string };
  const actorUndo = new Map<string, { root: string; groups: ActorChange[] }>();

  function database(expectedOwner?: string) {
    assertDirectory();
    if (handle) {
      if (expectedOwner && storeOwner(handle) !== expectedOwner) throw Error('本机知识资料归属不符。');
      if (assertDirectory.verifyPermissions) {
        const current = databaseWitness();
        if (current.identity !== handleFileIdentity) throw Error('本机知识资料归属不符。');
        if (permissionFileVersion !== current.version) {
          if (storeOwner(handle) !== handleStoreOwner) throw Error('本机知识资料归属不符。');
          assertDirectory.verifyPermissions(handle);
          permissionFileVersion = current.version;
        }
      }
      return handle;
    }
    const file = path.join(userData, 'arsenal-choices-v1.sqlite');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    const sqlite = process.getBuiltinModule('node:sqlite');
    if (!sqlite || (stat && !stat.isFile())) throw Error('本机选集暂不可用。');
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
      if (expectedOwner && storeOwner(db) !== expectedOwner) throw Error('本机知识资料归属不符。');
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='arsenal_store_identity'").get()) {
        db.exec('BEGIN IMMEDIATE;');
        try {
          db.exec('CREATE TABLE arsenal_store_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), owner TEXT NOT NULL) STRICT;');
          db.prepare('INSERT INTO arsenal_store_identity(singleton,owner) VALUES(1,?)').run(randomUUID());
          db.exec('COMMIT;');
        } catch (error) { db.exec('ROLLBACK;'); throw error; }
      }
      const owner = storeOwner(db);
      // Keep full commit durability for director choices. A local WAL avoids
      // creating and deleting a rollback journal for each retained frame.
      if (!file.startsWith('\\\\')) {
        try { db.exec('PRAGMA journal_mode=WAL;'); }
        catch { /* A redirected or locked profile can keep its current journal. */ }
      }
      db.exec(`CREATE TABLE IF NOT EXISTS choices (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, identity TEXT NOT NULL, card TEXT NOT NULL,
          image BLOB NOT NULL, actor_history TEXT, UNIQUE(root,identity)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS variant_separations (
          root TEXT NOT NULL, first_id TEXT NOT NULL, second_id TEXT NOT NULL,
          first_identity TEXT NOT NULL, second_identity TEXT NOT NULL,
          PRIMARY KEY(root,first_id,second_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_visual_budget (root TEXT PRIMARY KEY, remaining INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS agent_access (root TEXT PRIMARY KEY, level INTEGER NOT NULL, project TEXT) STRICT;
        CREATE TABLE IF NOT EXISTS agent_preview_blocks (root TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS agent_source_preferences (
          root TEXT PRIMARY KEY, priority INTEGER, external_analysis INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS material_links (
          root TEXT NOT NULL, source TEXT NOT NULL, companion TEXT NOT NULL, source_digest TEXT NOT NULL, companion_digest TEXT NOT NULL,
          detached INTEGER NOT NULL, notes TEXT NOT NULL, PRIMARY KEY(root,source,companion,source_digest,companion_digest)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS taxonomy_mappings (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, category TEXT NOT NULL, term TEXT NOT NULL, relation TEXT NOT NULL,
          UNIQUE(root,category,term,relation)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS material_author_notes (
          root TEXT NOT NULL, source TEXT NOT NULL, source_digest TEXT NOT NULL, document TEXT NOT NULL,
          document_digest TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY(root,source,source_digest,document,document_digest,field,value)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS material_related (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, source TEXT NOT NULL, source_digest TEXT NOT NULL,
          target TEXT NOT NULL, target_digest TEXT NOT NULL, origin TEXT NOT NULL, evidence TEXT NOT NULL,
          rejected INTEGER NOT NULL, UNIQUE(root,source,source_digest,target,target_digest,origin,evidence)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS material_dossiers (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, source_key TEXT NOT NULL, source TEXT NOT NULL, source_digest TEXT NOT NULL,
          category TEXT NOT NULL, field TEXT NOT NULL, record TEXT NOT NULL,
          related_use_id TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS actor_work_roles (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, source_key TEXT NOT NULL, project_root TEXT NOT NULL,
          project_id TEXT NOT NULL, character_id TEXT NOT NULL, source_version TEXT NOT NULL, source_digest TEXT NOT NULL,
          UNIQUE(root,source_key,project_root,project_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS arsenal_receipts (
          root TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(root,digest)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS arsenal_received_roles (
          root TEXT NOT NULL, source_key TEXT NOT NULL, source_digest TEXT NOT NULL,
          seal TEXT NOT NULL, character TEXT NOT NULL, summary TEXT NOT NULL,
          PRIMARY KEY(root,source_key,source_digest,seal,character)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS actor_trials (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, source_key TEXT NOT NULL, record TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS actor_trials_source ON actor_trials(root,source_key);
        CREATE TABLE IF NOT EXISTS cross_collections (
          id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, query TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS cross_collection_members (
          collection TEXT NOT NULL, root TEXT NOT NULL, card TEXT NOT NULL,
          PRIMARY KEY(collection,root,card)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS saved_filters (
          id TEXT PRIMARY KEY, root TEXT NOT NULL, category TEXT NOT NULL, query TEXT NOT NULL,
          UNIQUE(root,category,query)
        ) STRICT;`);
      if (!db.prepare('PRAGMA table_info(choices)').all().some(row => row.name === 'actor_history'))
        db.exec('ALTER TABLE choices ADD COLUMN actor_history TEXT');
      // New frames inherit only this symbol's assigned actor, even on a
      // shelf with thousands of cards. Browsing still works without the index.
      try { db.exec(`CREATE INDEX IF NOT EXISTS choices_actor ON choices(root, ${symbolExpression}, json_type(card,'$.actor')); CREATE INDEX IF NOT EXISTS choices_actor_source ON choices(root, ${actorTargetExpression}, ${actorIdentity});`); }
      catch { /* Fall back to scanning existing records. */ }
      const fileWitness = databaseWitness();
      handleFileIdentity = fileWitness.identity;
      permissionFileVersion = fileWitness.version;
      handleStoreOwner = owner;
      assertDirectory.verifyPermissions?.(db);
      handle = db;
      return db;
    } catch (e) { db.close(); throw e; }
  }

  const hasStore = () => {
    assertDirectory();
    return !!handle || !!lstatSync(path.join(userData, 'arsenal-choices-v1.sqlite'), { throwIfNoEntry: false });
  };
  const access = createAgentAccess(database, hasStore, assertDirectory);
  // Local director settings stay outside portable cards and backups. Roots are
  // canonical; a nested directory cannot grant access denied by its parent.
  function previewBlocks() {
    if (!hasStore()) return [];
    return database().prepare('SELECT root FROM agent_preview_blocks').all().map(row => String(row.root));
  }
  function previewAccess(file: string) {
    assertDirectory.assertPermission?.(file);
    const blocked = previewBlocks();
    assertDirectory.assertPermission?.(file);
    if (blocked.some(root => isLibraryDescendant(root, file))) return 'inherited' as const;
    return blocked.some(root => !path.relative(root, file)) ? 'blocked' as const : 'allowed' as const;
  }
  function mayPreview(file: string) {
    try { return previewAccess(file) === 'allowed'; }
    catch { return false; }
  }
  async function setAgentPreview(directory: string, allowed: boolean) {
    const root = await openLibraryRoot(directory);
    if (previewAccess(root) === 'inherited') throw new ShelfNotice('请在上级素材目录调整助手预览。');
    const db = database();
    access.mutatePermissions(db, [root], () => db.prepare(allowed ? 'DELETE FROM agent_preview_blocks WHERE root=?'
      : 'INSERT OR IGNORE INTO agent_preview_blocks(root) VALUES(?)').run(root));
    return previewAccess(root);
  }
  function mayPreviewPath(input: string, includeDescendants = false, lexicalOnly = false) {
    try {
      assertDirectory.assertPermission?.(path.resolve(input), includeDescendants);
      const blocks = previewBlocks();
      let file = path.resolve(input);
      if (!lexicalOnly) try { file = realpathSync.native(file); } catch { /* Check the stored path when offline. */ }
      assertDirectory.assertPermission?.(file, includeDescendants);
      if (!blocks.length) return true;
      return !blocks.some(root => !path.relative(root, file) || isLibraryDescendant(root, file)
        || (includeDescendants && isLibraryDescendant(file, root)));
    } catch { return false; }
  }

  /** Bounded, read-only receipt lookup for an already walked source. Never
   * hash/open a media leaf or infer actor identity from a similar name. */
  function sourceEvidence(source: SymbolSource, enteredBy: 'agent' | 'director', deadline = performance.now() + 100): LibrarySourceEvidence | undefined {
    const { root, relativePath, sourcePath, sourceVersion, archiveEntry } = source;
    try {
      if (performance.now() >= deadline || !isLibraryDescendant(root, sourcePath) || !supportsSingleContainerActorProof(source) ||
          (enteredBy === 'agent' && [root, sourcePath].some(file => !mayPreview(file) || !access.canOperateLexical(file, 2))) ||
          !matchesSelectedSourceSync(sourcePath, archiveEntry ? outerZipVersion(sourceVersion) : sourceVersion, sourcePath)) return;
      const evidence = { visualObserved: false, recognized: false, actorTrialRecorded: false };
      if (!hasStore()) return performance.now() < deadline ? evidence : undefined;
      // Both existing identity indexes begin with root and the encoded
      // relative path. Restrict reads to just this source, without loading
      // cover blobs, other directory records or private annotations.
      const prefix = JSON.stringify([relativePath]).slice(0, -1);
      const start = prefix + ',', end = prefix + '-';
      const db = database();
      const actorGroups = new Map<string, Set<string>>();
      const rowLimit = 256;
      let checked = 0;
      const cards = db.prepare('SELECT identity,card,length(image) AS imageBytes FROM choices WHERE root=? AND identity>=? AND identity<? LIMIT ?')
        .iterate(root, start, end, rowLimit + 1);
      for (const row of cards) {
        if (++checked > rowLimit || performance.now() >= deadline) return;
        const card = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
        if (card.candidate.relativePath !== relativePath || card.candidate.archiveEntry !== archiveEntry ||
            card.candidate.sourceVersion !== sourceVersion) continue;
        const digest = savedDigest(card, String(row.identity));
        if (digest && Number(row.imageBytes)) evidence.visualObserved = true;
        if (card.candidate.sourceTimelineIndex !== undefined) continue;
        const key = actorTargetKey(card.candidate);
        const group = actorGroups.get(key) ?? new Set<string>();
        group.add(JSON.stringify([digest ?? null, card.actor ?? null]));
        actorGroups.set(key, group);
      }
      // Multiple frames must agree about the assigned actor and byte identity.
      evidence.recognized = [...actorGroups.values()].some(group => {
        if (group.size !== 1) return false;
        const [digest, actor] = JSON.parse(group.values().next().value!);
        return typeof digest === 'string' && typeof actor === 'string';
      });
      if (performance.now() >= deadline) return;
      const trials = db.prepare('SELECT record FROM actor_trials WHERE root=? AND source_key>=? AND source_key<? LIMIT ?')
        .iterate(root, start, end, rowLimit - checked + 1);
      for (const row of trials) {
        if (++checked > rowLimit || performance.now() >= deadline) return;
        const trial = ActorTrialRecordSchema.parse(JSON.parse(String(row.record)));
        if (trial.source.relativePath !== relativePath || trial.source.archiveEntry !== archiveEntry ||
            trial.source.sourceVersion !== sourceVersion || trial.importedFrom || trial.outcome !== 'rendered') continue;
        evidence.actorTrialRecorded = true;
        evidence.visualObserved = true;
        break;
      }
      return performance.now() < deadline ? evidence : undefined;
    } catch {
      // Missing/malformed private evidence is not absence of verification.
      return undefined;
    }
  }

  function actors(root: string) {
    const links = new Map<string, { label: string; file: string; digest?: string }>();
    // A name-only lookup cannot safely choose between distinct inspected
    // digests or conflicting manual decisions under the same metadata key.
    const rows = database().prepare(`SELECT MIN(card) AS card, ${actorIdentity} AS actorIdentity FROM choices WHERE root=? GROUP BY ${symbolExpression}
      HAVING COUNT(DISTINCT ${actorIdentity})=1 AND COUNT(DISTINCT coalesce(json_extract(card,'$.actor'),''))=1
      AND MAX(json_extract(card,'$.actor')) IS NOT NULL`).all(root);
    for (const row of rows) {
      const { candidate, actor } = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
      if (actor) links.set(actorKey(candidate, candidate.libraryItemName), { label: actor, file: candidate.relativePath,
        digest: /^sha256:([0-9a-f]{64})$/u.exec(String(row.actorIdentity))?.[1] });
    }
    return links;
  }

  function historicalActorCounts(root: string) {
    const rows = database().prepare(`SELECT json_extract(card,'$.actor') AS label FROM choices
      WHERE root=? AND json_type(card,'$.actor')='text'
      GROUP BY ${actorTargetExpression}, ${actorIdentity}, json_extract(card,'$.actor')`).all(root);
    const names = new Map<string, number>();
    for (const row of rows) names.set(String(row.label), (names.get(String(row.label)) ?? 0) + 1);
    return names;
  }

  async function run(directory: string, action: ArsenalShelfAction, source: ArsenalCard['source'],
    select?: Selector, keepAllowed?: (file: string) => boolean): Promise<Response> {
    if (!path.isAbsolute(directory)) throw new ShelfNotice('请选择完整的素材目录。');
    const db = database();
    if (action.type === 'collections' || action.type === 'collection-create' || action.type === 'collection-add' || action.type === 'collection-read')
      return runArsenalCollections(db, directory, action, file => source === 'director' || (mayPreview(file) && access.canOperateLexical(file, 2)));
    if (action.type === 'actor-work' || action.type === 'actor-work-bind' || action.type === 'actor-work-detach')
      return runActorWork(db, directory, action, file => source === 'director' ||
        (access.canOperateLexical(file, 4, action.scope.projectId) && mayPreview(file)), verifyProject, select, source === 'director');
    if (action.type === 'actor-trials' || action.type === 'actor-trial-feedback') return runActorTrials(db, directory, action, source,
      file => source === 'director' || (access.canOperateLexical(file, 2) && mayPreview(file)));
    if (action.type === 'material-links' || action.type === 'material-description' || action.type === 'material-note' ||
        action.type === 'material-detach' || action.type === 'material-attach' ||
        action.type === 'material-author' || action.type === 'material-author-record' ||
        action.type === 'material-related' || action.type === 'material-related-discover' || action.type === 'material-related-target' ||
        action.type === 'material-related-add' || action.type === 'material-related-reject' ||
        action.type === 'material-dossier' || action.type === 'material-dossier-record') {
      return runMaterialLinks(db, await openLibraryRoot(directory), ArsenalMaterialActionSchema.parse(action),
        file => source === 'director' || (access.canOperate(file, 2) && mayPreview(file)), select, undefined,
        file => source === 'director' || (access.canOperateLexical(file, 2) && mayPreview(file)),
        (scope, first, second, files) => (source === 'director' || files.every(file => access.canOperate(file, 4, scope.projectId))) ?
          relatedUse?.(scope, first, second) : undefined,
        (projectId, files, local) => source === 'director' || (local && files.every(file => access.canOperate(file, 4, projectId))), source);
    }
    const remembered = path.resolve(directory);
    const saved = () => db.prepare('SELECT 1 FROM choices WHERE root=? UNION ALL SELECT 1 FROM saved_filters WHERE root=? UNION ALL SELECT 1 FROM taxonomy_mappings WHERE root=? LIMIT 1')
      .get(remembered, remembered, remembered);
    // A shelf cover and feedback belong to the local database. Avoid touching
    // a disconnected drive for every visible card when the canonical key matches.
    const local = action.type !== 'list' && action.type !== 'keep' && action.type !== 'reconnect';
    let root: string;
    let offline = false;
    if (local && saved()) root = remembered;
    else {
      try { root = await openLibraryRoot(directory); }
      catch (error) {
        if (!saved()) throw error;
        if (!local && action.type !== 'list') throw new ShelfNotice('素材目录离线，请接回原目录后再试。');
        root = remembered;
        offline = true;
      }
    }
    if (action.type === 'access') return { kind: 'shelf', items: [], next: null,
      agentPreview: previewAccess(root), agentAccess: access.agentAccess(root) };
    const required = action.type === 'batch' || action.type === 'taxonomy-add' || action.type === 'taxonomy-remove' || (action.type === 'edit' && action.change.actor !== undefined) ? 5 : 2;
    const checkWrite = (file: string) => {
      if (source === 'agent' && !(keepAllowed && action.type === 'keep' ? access.canOperateLexical(file, required) : access.canOperate(file, required)))
        throw new ShelfNotice('AGENT_ACCESS_REQUIRED_L' + required);
    };
    if (!['list', 'actor-impact', 'variant-groups', 'cover'].includes(action.type)) checkWrite(root);
    const filters = () => db.prepare('SELECT id,category,query FROM saved_filters WHERE root=? ORDER BY rowid DESC')
      .all(root).map(row => ({ id: String(row.id), group: row.category as ArsenalFilter['group'], query: String(row.query) }));
    if (action.type === 'taxonomy-add' || action.type === 'taxonomy-remove') {
      return { kind: 'shelf', items: [], next: null, taxonomy: changeTaxonomy(db, root, action) };
    }
    if (action.type === 'save-filter' || action.type === 'remove-filter') {
      if (action.type === 'save-filter') {
        db.prepare('INSERT OR IGNORE INTO saved_filters(id,root,category,query) VALUES(?,?,?,?)')
          .run(randomUUID(), root, action.group, action.query.trim());
      } else db.prepare('DELETE FROM saved_filters WHERE root=? AND id=?').run(root, action.id);
      return { kind: 'shelf', items: [], next: null, filters: filters() };
    }
    if (action.type === 'list') {
      const offset = action.offset ?? 0;
      const { group, match, args } = literalShelfFilter(action.group, action.query);
      const taxonomy = taxonomyMappings(db, root);
      const lookup = action.lookup ?? 'literal';
      const expansions = lookup === 'literal' ? [] : taxonomyExpansions(taxonomy, action.query ?? '', lookup);
      // Mapped lookups use exact saved classification labels only, not free-text
      // guesses. This preserves original categories and permits one-hop lookup.
      const mapped = lookup !== 'literal';
      const expansionMatch = ` AND EXISTS (SELECT 1 FROM json_each(card,'$.tags') tag
        WHERE lower(trim(tag.value)) IN (SELECT value FROM json_each(?)))`;
      const rows = db.prepare('SELECT card FROM choices WHERE root=?' + group + (mapped ? expansionMatch : match) +
        ' ORDER BY rowid DESC LIMIT 49 OFFSET ?')
        .all(root, ...(mapped ? [JSON.stringify(expansions.map(x => x.replace(/[A-Z]/gu, c => c.toLowerCase())))] : args), offset);
      const names = offset ? new Map<string, number>() : historicalActorCounts(root);
      return { kind: 'shelf', ...(offline ? { offline: true } : {}), items: rows.slice(0, 48).map(r => ArsenalCardSchema.parse(JSON.parse(String(r.card)))),
        ...(offset ? {} : { agentPreview: previewAccess(root), agentAccess: access.agentAccess(root), filters: filters(), taxonomy, actors: Array.from(names, ([label, count]) => ({ label, count })) }), ...(mapped ? { expansions } : {}), next: rows.length > 48 ? offset + 48 : null };
    }
    if (action.type === 'variant-groups' || action.type === 'variant-separate') {
      const lookup = db.prepare('SELECT card,identity,length(image) AS image_bytes FROM choices WHERE root=? AND id=?');
      const image = db.prepare('SELECT image FROM choices WHERE root=? AND id=? AND card=? AND identity=?');
      const skipped: string[] = [];
      const records = [...new Set(action.ids)].flatMap(id => {
        const row = lookup.get(root, id);
        if (!row) { skipped.push(id); return []; }
        const card = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
        const canonical = path.resolve(root, card.candidate.relativePath), lexical = path.resolve(directory, card.candidate.relativePath);
        // Stored cover read: no original source read or model invocation.
        if (!isLibraryDescendant(root, canonical) || (source === 'agent' &&
            (!mayPreview(canonical) || !mayPreview(lexical) || !access.canOperateLexical(canonical, 2) || !access.canOperateLexical(lexical, 2)))) {
          skipped.push(id); return [];
        }
        const identity = String(row.identity), digest = savedDigest(card, identity);
        const cover = action.type === 'variant-groups' && digest && Number(row.image_bytes) <= 1024 * 1024
          ? image.get(root, id, row.card!, row.identity!)?.image : undefined;
        return [{ card, identity, digest, cover: cover instanceof Uint8Array ? cover : undefined }];
      });
      if (action.type === 'variant-separate') {
        if (source !== 'director') throw new ShelfNotice('相似版本拆组由导演确认。');
        if (records.length !== 2 || records.some(record => !record.digest)) throw new ShelfNotice('版本已变化，请刷新选集。');
        if (recordedVariantKey(records[0]!) === recordedVariantKey(records[1]!)) throw new ShelfNotice('只能拆分不同原件或帧的相似候选。');
        const [first, second] = [...records].sort((a, b) => a.card.id < b.card.id ? -1 : 1);
        if (action.separated) db.prepare('INSERT OR REPLACE INTO variant_separations VALUES(?,?,?,?,?)')
          .run(root, first!.card.id, second!.card.id, first!.identity, second!.identity);
        else db.prepare('DELETE FROM variant_separations WHERE root=? AND first_id=? AND second_id=? AND first_identity=? AND second_identity=?')
          .run(root, first!.card.id, second!.card.id, first!.identity, second!.identity);
        return { kind: 'shelf', items: [], next: null };
      }
      const separated: [string, string][] = [];
      const selected = new Map(records.map(record => [record.card.id, record.identity]));
      // Bounded lookup restricted to selected, permitted cards.
      const pairRows = db.prepare('SELECT * FROM variant_separations WHERE root=? AND first_id IN (SELECT value FROM json_each(?)) AND second_id IN (SELECT value FROM json_each(?))')
        .all(root, JSON.stringify([...selected.keys()]), JSON.stringify([...selected.keys()]));
      for (const row of pairRows) {
        const first = String(row.first_id), second = String(row.second_id);
        if (selected.get(first) === row.first_identity && selected.get(second) === row.second_identity)
          separated.push([first, second]);
      }
      const variants = { ...compareRecordedFrames(records, action.purpose),
        ...compareSimilarRecordedFrames(records, action.purpose, new Set(separated.map(pair => JSON.stringify(pair)))),
        separated };
      return { kind: 'shelf', items: [], next: null, variants, skipped };
    }
    if (action.type === 'actor-impact') {
      const lookup = db.prepare('SELECT card,identity,actor_history FROM choices WHERE root=? AND id=?');
      const counts = db.prepare(`SELECT count(*) AS cards, count(*) FILTER (WHERE json_extract(card,'$.decision')='locked'
        OR (json_extract(card,'$.approved')=1 AND json_extract(card,'$.approvedBy') IN ('director','both'))) AS confirmed
        FROM choices WHERE ` + sameActorSource);
      const kinds = db.prepare(`SELECT count(DISTINCT ${actorIdentity}) AS n FROM choices WHERE ` + sameSymbol);
      const allowed = (relativePath: string) => {
        const canonical = path.resolve(root, relativePath), lexical = path.resolve(directory, relativePath);
        return isLibraryDescendant(root, canonical) && (source === 'director' ||
          (mayPreview(canonical) && mayPreview(lexical) && access.canOperateLexical(canonical, 2) && access.canOperateLexical(lexical, 2)));
      };
      if (action.includeHistory && action.ids.length > 4) throw new ShelfNotice('每次最多核对四件演员修正记录。');
      const seen = new Set<string>(), skipped: string[] = [];
      let remainingHistoryBytes = 256 * 1024;
      const impact = action.ids.flatMap(id => {
        const row = lookup.get(root, id);
        if (!row) { skipped.push(id); return []; }
        const card = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
        if (!allowed(card.candidate.relativePath)) { skipped.push(id); return []; }
        const key = actorKey(card.candidate, card.candidate.libraryItemName), identityKey = actorIdentityKey(card, String(row.identity));
        const target = actorTargetKey(card.candidate), group = JSON.stringify([target, identityKey]);
        if (seen.has(group)) return [];
        seen.add(group);
        const totals = counts.get(root, target, identityKey)!;
        const history = action.includeHistory ? actorHistory(row.actor_history) : { entries: [], omitted: 0 };
        const visible = [...history.entries].reverse().filter(entry => {
          if (!allowed(entry.candidate.relativePath)) return false;
          const bytes = Buffer.byteLength(JSON.stringify(entry));
          if (bytes > remainingHistoryBytes) return false;
          remainingHistoryBytes -= bytes;
          return true;
        }).reverse();
        return [{ id, cards: Number(totals.cards), confirmed: Number(totals.confirmed),
          sourceSha256: savedDigest(card, String(row.identity)),
          ...(Number(kinds.get(root, key)?.n) > 1 ? { identityConflict: true as const } : {}),
          ...(visible.length ? { actorHistory: visible } : {}),
          ...(history.omitted + history.entries.length - visible.length ? { actorHistoryOmitted: history.omitted + history.entries.length - visible.length } : {}) }];
      });
      return { kind: 'shelf', items: [], next: null, impact, skipped };
    }
    if (action.type === 'reconnect') {
      const lookup = db.prepare('SELECT card,identity FROM choices WHERE root=? AND id=?');
      const row = lookup.get(root, action.id);
      if (!row) throw new ShelfNotice('请刷新选集。');
      const card = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
      const old = card.candidate;
      checkWrite(path.join(root, old.relativePath));
      if (action.relativePath) checkWrite(path.join(root, action.relativePath));
      const relativePath = action.relativePath ?? old.relativePath;
      const detached = old.sourceVersion.startsWith('shelf:');
      const source = { root, relativePath, archiveEntry: old.archiveEntry,
        expectedSource: action.sourceVersion ?? (!detached && old.archiveEntry ? old.sourceVersion : undefined) };
      const hashes = new HashService(), signal = new AbortController().signal;
      const current = await resolveLibrarySource(source, detached ? 'relocate' : false, hashes, signal).catch(() => null);
      if (!current || current.reason || current.kind !== 'fla') throw new ShelfNotice('找不到原版本，请重新精查。');
      if (relativePath === old.relativePath && current.sourceVersion === old.sourceVersion) {
        return { kind: 'shelf', items: [card], next: null };
      }
      const digest = savedDigest(card, String(row.identity));
      if (!digest) throw new ShelfNotice('旧选集缺少核对信息，请重新精查。');
      const selected = detached ? current : await resolveLibrarySource({ ...source, expectedSource: current.sourceVersion }, true, hashes, signal);
      if (selected.reason || !selected.selectedVersion || splitSelectedSourceVersion(selected.selectedVersion).digest !== digest) {
        throw new ShelfNotice('文件内容已变化，原选集已保留。请重新精查。');
      }
      const latest = lookup.get(root, action.id);
      if (!latest || latest.identity !== row.identity) throw new ShelfNotice('选集已变化，请刷新。');
      // A director may have edited the note or decision while the file was read.
      const updated = ArsenalCardSchema.parse(JSON.parse(String(latest.card)));
      const code = libraryTargetCode(current.source, current.sourceVersion, old.libraryItemName, old.sourceTimelineIndex);
      updated.candidate = { ...old, relativePath, sourceVersion: current.sourceVersion, code };
      const identity = keyFor(updated.candidate, card.frameIndex, digest);
      const changed = db.prepare('UPDATE OR IGNORE choices SET card=?,identity=? WHERE root=? AND id=?')
        .run(JSON.stringify(updated), identity, root, action.id);
      if (!changed.changes) throw new ShelfNotice('同一位置已有候选，原记录已保留。');
      return { kind: 'shelf', items: [updated], next: null };
    }
    if (action.type === 'cover') return { kind: 'thumbnail', pngBase64: readRetainedCover(root, action.id, source) };
    if (action.type === 'actor-undo') {
      if (source !== 'director') throw new ShelfNotice('演员归组撤销仅由导演操作。');
      const receipt = actorUndo.get(action.receipt);
      if (!receipt || receipt.root !== root) throw new ShelfNotice('本次归组已变化，请刷新选集。');
      const update = db.prepare("UPDATE choices SET card=json_set(card,'$.actor',?),actor_history=? WHERE root=? AND id=?");
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const group of receipt.groups) {
          const peers = actorPeers(db, root, group.target, group.identity);
          if (actorState(peers) !== group.after) throw new ShelfNotice('演员归组已变化，请刷新选集。');
          for (const [index, peer] of peers.entries()) {
            const before = group.before[index] ?? null;
            if ((peer.card.actor ?? null) === before) continue;
            const history = appendActorHistory(peer.history, peer.card, peer.identity, before, source, '撤销归组修改');
            update.run(before, JSON.stringify(history), root, peer.card.id);
          }
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      actorUndo.delete(action.receipt);
      return { kind: 'shelf', items: [], next: null };
    }
    if (action.type === 'edit' || action.type === 'batch') {
      const read = db.prepare('SELECT card,identity,actor_history FROM choices WHERE root=? AND id=?');
      const save = db.prepare('UPDATE choices SET card=? WHERE root=? AND id=?');
      const items: ArsenalCard[] = [], skipped: string[] = [];
      const snapshots = new Map<string, Omit<ActorChange, 'after'> & { beforeState: string }>();
      const groups: ActorChange[] = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const { id, expected, change, actorReason } of action.type === 'edit' ? [action] : action.edits) {
          if (change.preference !== undefined && source !== 'director') {
            if (action.type === 'edit') throw new ShelfNotice('长期偏好由导演在选集内设置。');
            skipped.push(id);
            continue;
          }
          const row = read.get(root, id);
          const current = row && ArsenalCardSchema.parse(JSON.parse(String(row.card)));
          if (!current || Object.entries(expected ?? {}).some(([key, value]) =>
            JSON.stringify(key === 'approved' ? shelfApproval(current, source)
              : key === 'actor' || key === 'preference' ? current[key] ?? null : current[key as keyof ArsenalCard]) !== JSON.stringify(value))) {
            if (action.type === 'edit') throw new ShelfNotice('候选已变化，请刷新选集。');
            skipped.push(id);
            continue;
          }
          checkWrite(path.join(root, current.candidate.relativePath));
          const card = ArsenalCardSchema.parse({ ...current, ...change, ...approvalChange(current, source, change.approved) });
          if (change.actor !== undefined) {
            const key = actorTargetKey(card.candidate), identityKey = actorIdentityKey(current, String(row!.identity));
            const peers = actorPeers(db, root, key, identityKey);
            const group = JSON.stringify([key, identityKey]);
            if (source === 'director' && !snapshots.has(group)) snapshots.set(group, { target: key, identity: identityKey, before: peers.map(peer => peer.card.actor ?? null), beforeState: actorState(peers) });
            const update = db.prepare("UPDATE choices SET card=json_set(card,'$.actor',?),actor_history=? WHERE root=? AND id=?");
            for (const peer of peers) {
              const prior = peer.card;
              if ((prior.actor ?? null) === (card.actor ?? null)) continue;
              const history = appendActorHistory(peer.history, prior, peer.identity, card.actor ?? null, source, actorReason);
              update.run(card.actor ?? null, JSON.stringify(history), root, prior.id);
            }
          }
          save.run(JSON.stringify(card), root, id);
          items.push(card);
        }
        for (const group of snapshots.values()) {
          const after = actorState(actorPeers(db, root, group.target, group.identity));
          if (group.beforeState !== after) groups.push({ target: group.target, identity: group.identity, before: group.before, after });
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      let receipt: string | undefined;
      if (groups.length) {
        // UI batches page by 48. Keep a small bounded set of recent pages.
        while (actorUndo.size >= 64) actorUndo.delete(actorUndo.keys().next().value!);
        receipt = randomUUID(); actorUndo.set(receipt, { root, groups });
      }
      return { kind: 'shelf', items, next: null, ...(receipt ? { actorUndo: receipt } : {}), ...(skipped.length ? { skipped } : {}) };
    }
    const item = select?.(action.jobId, action.previewId);
    if (!item || !isLibraryDescendant(root, item.sourcePath)) throw Error('请先预览当前目录中的元件。');
    if (source === 'agent' && (!mayPreview(item.sourcePath) || (keepAllowed && !keepAllowed(item.sourcePath)))) throw new ShelfNotice('AGENT_PREVIEW_DISABLED');
    checkWrite(item.sourcePath);
    const relativePath = path.relative(root, item.sourcePath).split(path.sep).join('/');
    const { sourceVersion, archiveEntry, libraryItemName, code, frameIndex, frameCount, originalSize, partEvidence } = item;
    const candidate = { relativePath, sourceVersion, archiveEntry, libraryItemName, code,
      ...(item.sourceTimelineIndex !== undefined ? { sourceTimelineIndex: item.sourceTimelineIndex } : {}) };
    const identity = keyFor(candidate, frameIndex, item.sourceDigest);
    const lookup = db.prepare('SELECT card FROM choices WHERE root=? AND identity=?');
    let row = lookup.get(root, identity);
    if (!row && item.sourceDigest && !db.prepare(`SELECT 1 FROM choices WHERE ${sameSymbol}
      AND ${actorIdentity} LIKE 'sha256:%' AND ${actorIdentity}!=? LIMIT 1`)
      .get(root, actorKey(candidate, libraryItemName), 'sha256:' + item.sourceDigest)) {
      // Upgrade only the exact pre-digest frame on a fresh explicit keep.
      // Different versions, source files, symbols and frames stay separate.
      const upgraded = db.prepare('UPDATE OR IGNORE choices SET identity=? WHERE root=? AND identity=?')
        .run(identity, root, keyFor(candidate, frameIndex));
      if (upgraded.changes) row = lookup.get(root, identity);
    }
    if (!row) {
      const image = await thumbnail(item.pngBase64);
      if (source === 'agent' && (!mayPreview(item.sourcePath) || (keepAllowed && !keepAllowed(item.sourcePath)))) throw new ShelfNotice('AGENT_PREVIEW_DISABLED');
      checkWrite(item.sourcePath);
      // Look up the latest assignment only after the awaited thumbnail.
      const siblings = db.prepare(`SELECT card,actor_history FROM choices WHERE ` + sameActorSource)
        .all(root, actorTargetKey(candidate), item.sourceDigest ? 'sha256:' + item.sourceDigest : sourceVersion);
      const labels = new Set(siblings.map(row => ArsenalCardSchema.parse(JSON.parse(String(row.card))).actor ?? null));
      const existing = labels.size === 1 ? siblings[0] : undefined;
      const actor = existing ? ArsenalCardSchema.parse(JSON.parse(String(existing.card))).actor : undefined;
      const card = ArsenalCardSchema.parse({ id: randomUUID(), source, frameIndex, frameCount, originalSize, ...(item.sourceDigest && partEvidence ? { partEvidence } : {}), actor, decision: 'keep',
        favorite: false, approved: false, note: '', tags: [], candidate });
      db.prepare('INSERT INTO choices(id,root,identity,card,image,actor_history) VALUES(?,?,?,?,?,?) ON CONFLICT(root,identity) DO NOTHING')
        .run(card.id, root, identity, JSON.stringify(card), image, typeof existing?.actor_history === 'string' ? existing.actor_history : null);
      row = lookup.get(root, identity);
    }
    const card = ArsenalCardSchema.parse(JSON.parse(String(row?.card)));
    // A repeated recommendation must not reverse the director's decision.
    const restore = source === 'director' && card.decision === 'none';
    if (restore || !card.originalSize || card.candidate.sourceVersion !== sourceVersion || (item.sourceDigest && partEvidence && card.partEvidence !== partEvidence)) {
      card.originalSize = originalSize;
      if (item.sourceDigest && partEvidence) card.partEvidence = partEvidence;
      if (restore) card.decision = 'keep';
      card.candidate = candidate;
      db.prepare('UPDATE choices SET card=? WHERE root=? AND id=?').run(JSON.stringify(card), root, card.id);
    }
    return { kind: 'shelf', items: [card], next: null };
  }
  /** Read-only recovery of a previously retained exact source/frame. The
   * caller must have independently reselected and pinned the current bytes. */
  async function retainedInspection(directory: string, sourcePath: string, selectedVersion: string,
    selection: { libraryItemName?: string; sourceTimelineIndex?: number; archiveEntry?: string; frameIndex?: number }) {
    // The exact card might already be saved. Only an authorized, actual
    // no-row lookup proves absence; an unavailable lookup is still unknown.
    const allowed = () => mayPreview(path.resolve(directory)) && mayPreview(sourcePath) && access.canOperateLexical(sourcePath, 2);
    if (!allowed()) throw new ShelfNotice('AGENT_PREVIEW_DISABLED');
    const root = await openLibraryRoot(directory);
    if (!allowed() || !isLibraryDescendant(root, sourcePath)) throw new ShelfNotice('RETAIN_LOOKUP_UNAVAILABLE');
    return currentRetainedInspection(root, sourcePath, selectedVersion, selection);
  }
  function currentRetainedInspection(root: string, sourcePath: string, selectedVersion: string,
    selection: { libraryItemName?: string; sourceTimelineIndex?: number; archiveEntry?: string; frameIndex?: number }) {
    if (!mayPreview(root) || !mayPreview(sourcePath) || !access.canOperateLexical(sourcePath, 2) || !isLibraryDescendant(root, sourcePath))
      throw new ShelfNotice('RETAIN_LOOKUP_UNAVAILABLE');
    const { metadata, digest } = splitSelectedSourceVersion(selectedVersion);
    if (!digest) throw new ShelfNotice('RETAIN_LOOKUP_UNAVAILABLE');
    const libraryItemName = selection.libraryItemName ?? '第 ' + (selection.sourceTimelineIndex! + 1) + ' 场';
    const candidate = { relativePath: path.relative(root, sourcePath).split(path.sep).join('/'),
      sourceVersion: metadata, archiveEntry: selection.archiveEntry, libraryItemName,
      code: libraryTargetCode(sourcePath, metadata, libraryItemName, selection.sourceTimelineIndex),
      ...(selection.sourceTimelineIndex !== undefined && { sourceTimelineIndex: selection.sourceTimelineIndex }) };
    const identity = keyFor(candidate, selection.frameIndex ?? 0, digest);
    const row = database().prepare('SELECT card,length(image) AS imageBytes FROM choices WHERE root=? AND identity=?').get(root, identity);
    if (!row) return undefined;
    const card = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
    if (!Number(row.imageBytes) || card.candidate.sourceVersion !== metadata ||
        keyFor(card.candidate, card.frameIndex, digest) !== identity) throw new ShelfNotice('RETAIN_LOOKUP_UNAVAILABLE');
    return card;
  }
  // The handoff caller has independently revalidated the exact retained
  // identity and source in the same synchronous publication sweep.
  function readRetainedCover(root: string, id: string, source: 'agent' | 'director') {
    const row = database().prepare('SELECT card,image FROM choices WHERE root=? AND id=?').get(root, id);
    if (source === 'agent' && row) {
      const { candidate } = ArsenalCardSchema.parse(JSON.parse(String(row.card)));
      if (!mayPreview(path.join(root, candidate.relativePath))) throw new ShelfNotice('AGENT_PREVIEW_DISABLED');
    }
    if (!(row?.image instanceof Uint8Array)) throw Error('未找到候选图。');
    return Buffer.from(row.image).toString('base64');
  }
  const transfer = async (root: string, action: Parameters<typeof transferShelf>[2], signal?: AbortSignal,
    source: 'agent' | 'director' = 'director') => {
    const db = database();
    let minimumBytes = 0n;
    const assertStore = () => {
      try {
        assertDirectory();
        const current = databaseWitness();
        if (handle !== db || handleFileIdentity !== current.identity || current.size < minimumBytes)
          throw Error('本机知识资料已变化。');
        minimumBytes = current.size;
      } catch { throw new ShelfNotice('本机知识资料位置或文件已变化，操作停止；请找回原资料后重新核对。'); }
    };
    assertStore();
    return transferShelf(db, root, action, signal, source === 'agent' && (action.apply || action.includeKnowledge)
      ? (file, covers, subtree) => {
        // Check the lexical and separately resolved canonical names supplied
        // by the transfer owner; never resolve a cloud leaf just for permission.
        if (!access.canOperateLexical(file, 5, undefined, subtree) ||
            covers && !mayPreviewPath(file, subtree, true))
          throw new ShelfNotice('助手迁移权限已变化，操作停止；已完成的独立记录保留，请重新核对。');
      } : undefined, assertStore);
  };
  const bundle = (action: Parameters<typeof runArsenalBundle>[1]) => {
    const db = database();
    return runArsenalBundle(db, action, transfer, root => {
      // A new receiving library has no cross-work grant. Keep any narrower
      // local restriction or explicit project binding, never copy the sender's.
      const prior = access.agentAccess(root);
      if (prior.level > 3 && !prior.projectId) access.mutatePermissions(db, [root], () =>
        db.prepare('INSERT OR IGNORE INTO agent_access(root,level,project) VALUES(?,3,NULL)').run(root));
    }, () => {
      if (database() !== db) throw new ShelfNotice('资料库已变化，请重新预览。');
    });
  };
  return { ...access, bundle,
    actorBindings: (scope: Parameters<typeof actorFolderBindings>[2]) => actorFolderBindings(database, verifyProject, scope),
    openDatabase: (expectedOwner?: string, additionalRoots: string[] = []): StoreProof => { const db = database(expectedOwner); return { owner: storeOwner(db), permissions: permissionRecords(db, additionalRoots) }; }, run, actors, sourceEvidence, transfer, retainedInspection, currentRetainedInspection, readRetainedCover, mayPreview, setAgentPreview, mayPreviewPath,
    recordActorTrial: (directory: string, selection: Parameters<typeof recordActorTrial>[2], evidence: Parameters<typeof recordActorTrial>[3], signal: AbortSignal) =>
      recordActorTrial(database(), directory, selection, evidence, signal),
    materialDetached: async (directory: string, source: Parameters<typeof materialDetached>[2], companion: Parameters<typeof materialDetached>[3]) =>
      materialDetached(database(), await openLibraryRoot(directory), source, companion),
    mayTransferCovers: (root: string) => mayPreviewPath(root, true), close() { actorUndo.clear(); handle?.close(); handle = undefined; handleFileIdentity = undefined; } };
}
