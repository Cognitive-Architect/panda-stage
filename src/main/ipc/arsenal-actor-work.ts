import { BundleLinkSummary } from '../../shared/arsenal-bundle';
import { readPortableReceiveReceipt } from '../services/portable-project-seal';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArsenalShelfAction } from '../../shared/fla-library-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import { openLibraryRoot, resolveLibrarySource } from './desktop-automation-library';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { HashService } from '../services/HashService';
import { matchesSelectedSourceSync, selectedSourceVersion, splitSelectedSourceVersion } from '../services/selected-source-version';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import type { ArsenalProjectVerifier } from './arsenal-related-use';
import { ShelfNotice, supportsSingleContainerActorProof } from './arsenal-shelf-records';

type Action = Extract<ArsenalShelfAction, { type: 'actor-work' | 'actor-work-bind' | 'actor-work-detach' }>;
type Select = ReturnType<typeof createDesktopFlaInspectionJobs>['shelfSelection'];
type Mapping = { id: string; character_id: string; source_version: string; source_digest: string };
type LocatedMapping = Mapping & { root: string; source_key: string };

// One Main-owned reversal for the exact mapping and saved work, never an
// arbitrary caller-supplied version or a replacement of the actor's artwork.
const undo = new WeakMap<DatabaseSync, { token: string; identity: string; before: LocatedMapping; after: LocatedMapping }>();

/** Actor material is merely the director's casting reference. Identity,
 * injuries, wardrobe and voices remain the real saved Project/series owners. */
export async function runActorWork(db: DatabaseSync, directory: string, action: Action,
  allowed: (file: string) => boolean, verify?: ArsenalProjectVerifier, select?: Select, director = false) {
  const { anchor, scope } = action;
  if (!verify || !allowed(path.resolve(directory))) throw new ShelfNotice('当前作品或素材不可读取。');
  const root = await openLibraryRoot(directory);
  if (anchor.relativePath.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part)))
    throw new ShelfNotice('素材路径无效。');
  const requested = path.join(root, anchor.relativePath);
  const supportsBinding = supportsSingleContainerActorProof(anchor);
  if (!supportsBinding && action.type === 'actor-work-bind')
    throw new ShelfNotice('展开的 XFL 暂不能固定完整映射版本，请明确选用 FLA 原件。');
  const access = () => allowed(path.resolve(directory)) && allowed(requested);
  if (!isLibraryDescendant(root, requested) || !access()) throw new ShelfNotice('当前素材不可读取。');
  const target = await verify(scope);
  if (!target || !access()) throw new ShelfNotice('请先保存并重新打开当前作品。');
  const { project, root: projectRoot } = target;
  const sourceKey = JSON.stringify([anchor.relativePath, anchor.archiveEntry ?? null, anchor.libraryItemName]);
  const identity = [root, sourceKey, projectRoot, project.id] as const;
  const read = () => db.prepare('SELECT id,character_id,source_version,source_digest,root,source_key FROM actor_work_roles WHERE root=? AND source_key=? AND project_root=? AND project_id=?')
    .get(...identity) as LocatedMapping | undefined;
  // A changed archive moved to a different directory does not have a row
  // under the new key yet. Offer only an unambiguous previous role for the
  // same saved work, basename and symbol; never read the previous archive.
  const movedPrior = () => {
    if (!director || !supportsBinding || anchor.archiveEntry || !/\.fla$/iu.test(anchor.relativePath)) return;
    const rows = db.prepare('SELECT id,character_id,source_version,source_digest,root,source_key FROM actor_work_roles WHERE project_root=? AND project_id=? ORDER BY id LIMIT 4097')
      .all(projectRoot, project.id) as LocatedMapping[];
    if (rows.length > 4096) return;
    const matches = rows.filter(row => {
      const [relative, archive, symbol] = JSON.parse(row.source_key);
      return !archive && typeof relative === 'string' && symbol === anchor.libraryItemName &&
        path.basename(relative).toLowerCase() === path.basename(anchor.relativePath).toLowerCase();
    });
    return matches.length === 1 ? matches[0] : undefined;
  };
  const prior = read();
  const moved = !prior ? movedPrior() : undefined;
  const received = director && action.type === 'actor-work' ? db.prepare(
    'SELECT seal,character,source_digest,summary FROM arsenal_received_roles WHERE root=? AND source_key=?').all(root,sourceKey) : [];
  // Resolve the single selected material, only if a link exists or is requested.
  // No scene/voice scan in any other Project and no guess from actor name.
  const signal = new AbortController().signal;
  const pin = supportsBinding && (prior || moved || received.length || action.type === 'actor-work-bind') ? await resolveLibrarySource({ root, ...anchor,
    expectedSource: anchor.sourceVersion }, true, new HashService(), signal, allowed).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }) : undefined;
  if (!access() || pin?.reason === 'AGENT_PREVIEW_DISABLED' || pin && !pin.reason && !allowed(pin.source))
    throw new ShelfNotice('当前素材不可读取。');
  const digest = pin && !pin.reason && pin.kind === 'fla' ? splitSelectedSourceVersion(pin.selectedVersion).digest : undefined;
  const selectionMatches = () => {
    if (action.type !== 'actor-work-bind' || !select || !pin || pin.reason) return false;
    const item = select(action.jobId, action.previewId);
    return !!item && item.sourceTimelineIndex === undefined && item.sourcePath === pin.source &&
      item.sourceVersion === anchor.sourceVersion && item.archiveEntry === anchor.archiveEntry &&
      item.libraryItemName === anchor.libraryItemName && item.sourceDigest === digest;
  };
  // Last await checks the selected Project document and material availability
  // together; final synchronous metadata, authorization, selection and DB row
  // consistency checks precede the write/report.
  const [projectLocal, materialAvailability] = await Promise.all([target.localNow(), pin && !pin.reason ?
    queryWindowsFileAvailability(pin.source, signal) : undefined]);
  if (!projectLocal || !target.stillCurrent() || !access() || pin && !pin.reason && !allowed(pin.source))
    throw new ShelfNotice('作品或授权已变化，请重新选择。');
  const materialCurrent = !!digest && materialAvailability === 'local' && pin && !pin.reason &&
    matchesSelectedSourceSync(requested, selectedSourceVersion(pin.before), pin.source);
  const handoffs = [];
  if (materialCurrent && received.length) {
    for (const row of received) {
      if (row.source_digest !== digest || !project.characters.some(role => role.id === row.character)) continue;
      const receipt = await readPortableReceiveReceipt(projectRoot,project.id,String(row.seal)).catch(() => undefined);
      if (!receipt) continue;
      const stored: unknown = JSON.parse(String(row.summary));
      for (const value of Array.isArray(stored) ? stored : [stored]) {
        const summary = BundleLinkSummary.safeParse(value);
        if (summary.success) handoffs.push(summary.data);
      }
    }
    if (!target.stillCurrent() || !access() || !matchesSelectedSourceSync(requested, selectedSourceVersion(pin.before), pin.source))
      throw new ShelfNotice('接收工程或演员素材已变化，请重新打开。');
  }
  const live = read();
  if (JSON.stringify(prior) !== JSON.stringify(live) || !live && JSON.stringify(moved) !== JSON.stringify(movedPrior())) throw new ShelfNotice('映射已变化，请重新读取。');
  if (action.type === 'actor-work-bind') {
    if (!materialCurrent || !selectionMatches() || !project.characters.some(role => role.id === action.characterId))
      throw new ShelfNotice('请选择已经查验的素材元件和已保存角色。');
    if (action.replaceMapping) {
      const previous = live ?? moved;
      if (!director || !previous || previous.id !== action.replaceMapping || previous.character_id !== action.characterId ||
          live && live.source_digest === digest && live.source_version === anchor.sourceVersion) throw new ShelfNotice('演员映射已变化。');
      const after = randomUUID();
      db.prepare('UPDATE actor_work_roles SET id=?,root=?,source_key=?,source_version=?,source_digest=? WHERE id=?')
        .run(after, root, sourceKey, anchor.sourceVersion, digest!, previous.id);
      undo.set(db, { token: randomUUID(), identity: JSON.stringify(identity), before: previous, after: read()! });
    } else if (live && (live.character_id !== action.characterId || live.source_digest !== digest || live.source_version !== anchor.sourceVersion))
      throw new ShelfNotice('已有映射，请先明确撤掉原映射。');
    if (!live && !action.replaceMapping) db.prepare('INSERT INTO actor_work_roles(id,root,source_key,project_root,project_id,character_id,source_version,source_digest) VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(), ...identity, action.characterId, anchor.sourceVersion, digest!);
  }
  if (action.type === 'actor-work-detach') {
    if (!live || live.id !== action.id) throw new ShelfNotice('映射已变化，请重新读取。');
    if (action.undoUpdate) {
      const held = undo.get(db);
      if (!director || !held || held.token !== action.undoUpdate || JSON.stringify(held.after) !== JSON.stringify(live) ||
          held.identity !== JSON.stringify(identity) || held.before.character_id !== live.character_id)
        throw new ShelfNotice('本次更新已失效，请重新检查。');
      if (held.before.root !== root || held.before.source_key !== sourceKey) {
        const occupied = db.prepare('SELECT id FROM actor_work_roles WHERE root=? AND source_key=? AND project_root=? AND project_id=?')
          .get(held.before.root, held.before.source_key, projectRoot, project.id);
        if (occupied) throw new ShelfNotice('原映射位置已被重新使用。');
      }
      db.prepare('UPDATE actor_work_roles SET id=?,root=?,source_key=?,source_version=?,source_digest=? WHERE id=?')
        .run(held.before.id, held.before.root, held.before.source_key, held.before.source_version, held.before.source_digest, live.id);
      undo.delete(db);
    } else db.prepare('DELETE FROM actor_work_roles WHERE id=? AND root=? AND source_key=? AND project_root=? AND project_id=?')
      .run(action.id, ...identity);
  }
  const role = (id: string) => {
    const character = project.characters.find(row => row.id === id);
    if (!character) return;
    const voices = project.voiceProfiles.filter(voice => voice.characterId === id);
    return { id, name: character.name, voiceCount: voices.length, voices: voices.slice(0,24)
      .map(voice => ({ id: voice.id, name: voice.name })) };
  };
  const offset = action.type === 'actor-work' ? action.offset ?? 0 : 0;
  const actual = read();
  const mapping = actual ?? movedPrior();
  const bound = mapping && role(mapping.character_id);
  const held = director && undo.get(db);
  return { kind: 'actor-work' as const, projectId: project.id, projectName: project.name, supportsBinding,
    ...(digest && { selectedSourceDigest: digest }),
    ...(handoffs.length && { handoffs }),
    ...(held && actual && JSON.stringify(actual) === JSON.stringify(held.after) && held.identity === JSON.stringify(identity) && { undoMapping: held.token }),
    roles: project.characters.slice(offset, offset + 48).flatMap(character => role(character.id) ?? []),
    next: offset + 48 < project.characters.length ? offset + 48 : null,
    ...(!actual && mapping && { relocatedMapping: true as const }),
    ...(mapping && { mapping: { id: mapping.id, characterId: mapping.character_id, role: bound,
      sourceVersion: mapping.source_version, sourceDigest: mapping.source_digest,
      status: !bound ? 'missing-role' as const : actual && materialCurrent && mapping.source_digest === digest && mapping.source_version === anchor.sourceVersion ?
        'current' as const : 'needs-recheck' as const } }) };
}

// Mirror only an existing, explicitly bound source-backed role in this saved
// work. A moved archive is not a new cast, nor permission to inspect the old
// directory. Retaining the prior row keeps another live copy independent.
export async function actorFolderBindings(database: () => DatabaseSync, verify: ArsenalProjectVerifier | undefined,
  scope: Action['scope']) {
  const target = await verify?.(scope);
  if (!target) return [];
  const db = database();
  const rows = () => db.prepare('SELECT * FROM actor_work_roles WHERE project_root=? AND project_id=? ORDER BY id LIMIT 4097')
    .all(target.root, scope.projectId) as (Mapping & { root: string; source_key: string })[];
  const original = rows();
  if (original.length > 4096) throw new ShelfNotice('演员映射较多，请逐个检查。');
  const grouped = new Map<string, { role: string; name: string; basename: string; digest: string; symbol: string } | null>();
  for (const row of original) {
    const [relative, archive, symbol] = JSON.parse(row.source_key);
    if (archive || typeof relative !== 'string' || !/\.fla$/iu.test(relative) || !symbol || typeof symbol !== 'string') continue;
    const actor = target.project.characters.find(character => character.id === row.character_id);
    if (!actor) continue;
    const key = JSON.stringify([row.source_digest, symbol]);
    const old = grouped.get(key);
    if (old === null || old && old.role !== actor.id) grouped.set(key, null);
    else grouped.set(key, { role: actor.id, name: actor.name, basename: path.basename(relative),
      digest: row.source_digest, symbol });
  }
  return [...grouped.values()].flatMap(group => !group ? [] : [{
    id: randomUUID(), name: group.name + ' · ' + group.symbol, basename: group.basename, digest: group.digest,
    apply: async (root: string, relativePath: string, version: string, current: () => boolean) => {
      const file = path.join(root, relativePath);
      const sourceKey = JSON.stringify([relativePath, null, group.symbol]);
      const expected = original.find(row => row.root === root && row.source_key === sourceKey);
      if (expected && (expected.source_digest !== group.digest || expected.character_id !== group.role)) return false;
      const local = await target.localNow() && await queryWindowsFileAvailability(file) === 'local';
      if (!local || !target.stillCurrent() || database() !== db || !current() ||
          !matchesSelectedSourceSync(file, version) || JSON.stringify(rows()) !== JSON.stringify(original)) return false;
      if (expected) {
        if (expected.source_version !== version) db.prepare('UPDATE actor_work_roles SET id=?,source_version=? WHERE id=?').run(randomUUID(), version, expected.id);
      } else db.prepare('INSERT INTO actor_work_roles(id,root,source_key,project_root,project_id,character_id,source_version,source_digest) VALUES(?,?,?,?,?,?,?,?)')
        .run(randomUUID(), root, sourceKey, target.root, scope.projectId, group.role, version, group.digest);
      original.splice(0, original.length, ...rows());
      return true;
    },
  }]);
}
