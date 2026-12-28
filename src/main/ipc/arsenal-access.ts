import type { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { ArsenalAgentAccess, ArsenalAgentSourcePreferences } from '../../shared/fla-library-api';
import { openLibraryRoot } from './desktop-automation-library';
import { isLibraryDescendant } from './desktop-automation-library-index';
import type { KnowledgeGuard } from '../services/arsenal-knowledge-witness';
import { ShelfNotice } from './arsenal-shelf-records';

// This narrows existing permissions. It never grants an import or skips a
// session, revision, source-version or user-confirmation check.
export function createAgentAccess(database: () => DatabaseSync, hasStore: () => boolean, authority?: KnowledgeGuard) {
  // All sockets share this service. Only explicitly capped searches write.
  // Debit matching scopes together before decoding, including on cancellation.
  let balances: Map<string, number> | undefined;
  function budgets() {
    if (!balances) balances = new Map(hasStore()
      ? database().prepare('SELECT root,remaining FROM agent_visual_budget').all()
        .map(row => [String(row.root), Number(row.remaining)] as const) : []);
    return balances;
  }

  function takeVisual(file: string) {
    try { authority?.assertPermission?.(file); } catch { return false; }
    const applicable: string[] = [];
    for (const [root, left] of budgets()) {
      if (!isLibraryDescendant(root, file)) continue;
      if (left <= 0) return false;
      applicable.push(root);
    }
    try { authority?.assertPermission?.(file); } catch { return false; }
    if (applicable.length) {
      const db = database();
      mutatePermissions(db, applicable, () => db.prepare('UPDATE agent_visual_budget SET remaining=remaining-1 WHERE root IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(applicable)));
      for (const root of applicable) budgets().set(root, budgets().get(root)! - 1);
    }
    return true;
  }

  function rules() {
    if (!hasStore()) return [];
    return database().prepare('SELECT root,level,project FROM agent_access').all().map(row => ({
      root: String(row.root), level: Number(row.level), projectId: row.project ? String(row.project) : undefined,
    }));
  }

  // Source preferences are local, not portable shelf knowledge. An unset
  // external-analysis grant denies disclosure; a parent refusal wins.
  function preferences() {
    if (!hasStore()) return [];
    return database().prepare('SELECT root,priority,external_analysis FROM agent_source_preferences').all().map(row => ({
      root: String(row.root),
      priority: row.priority === null ? undefined : Number(row.priority),
      externalAnalysis: row.external_analysis === null ? undefined : Number(row.external_analysis) === 1,
    }));
  }

  const includes = (root: string, file: string) => !path.relative(root, file) || isLibraryDescendant(root, file);
  function mayExternalAnalyze(file: string) {
    try {
      authority?.assertPermission?.(file);
      const scopes = preferences().filter(row => includes(row.root, file) && row.externalAnalysis !== undefined);
      authority?.assertPermission?.(file);
      return scopes.some(row => row.externalAnalysis === true) && !scopes.some(row => row.externalAnalysis === false);
    } catch { return false; }
  }

  async function orderRoots(roots: readonly string[]) {
    if (roots.length < 2) return [...roots];
    const known = preferences();
    if (!known.some(row => row.priority)) return [...roots];
    const entries = await Promise.all(roots.map(async root => ({
      root, canonical: await openLibraryRoot(root).catch(() => undefined),
    })));
    const priority = (canonical?: string) => known.find(row => canonical && !path.relative(row.root, canonical))?.priority ?? 0;
    return entries.sort((a, b) => priority(b.canonical) - priority(a.canonical)).map(row => row.root);
  }

  function read(root: string) {
    authority?.assertPermission?.(root);
    let level = 5, inherited = false, projectId: string | undefined;
    for (const rule of rules()) {
      if (path.relative(rule.root, root)) {
        if (!isLibraryDescendant(rule.root, root)) continue;
        inherited = true;
      }
      level = Math.min(level, rule.level);
      if (rule.projectId && projectId && rule.projectId !== projectId) level = Math.min(level, 3);
      projectId ??= rule.projectId;
    }
    let visualRemaining: number | undefined;
    for (const [owner, left] of budgets()) {
      if (path.relative(owner, root)) {
        if (!isLibraryDescendant(owner, root)) continue;
        inherited = true;
      }
      visualRemaining = Math.min(visualRemaining ?? left, left);
    }
    authority?.assertPermission?.(root);
    const pref = preferences().filter(row => includes(row.root, root));
    const sourcePriority = pref.find(row => !path.relative(row.root, root))?.priority;
    const externalAnalysis = pref.some(row => row.externalAnalysis !== undefined) ? mayExternalAnalyze(root) : undefined;
    return { level, inherited, ...(sourcePriority === undefined ? {} : { sourcePriority }),
      ...(externalAnalysis === undefined ? {} : { externalAnalysis }), ...(visualRemaining === undefined ? {} : { visualRemaining }), ...(level >= 4 && projectId ? { projectId } : {}) };
  }

  function checkPreferences(root: string, scope: ArsenalAgentSourcePreferences) {
    if (scope.externalAnalysis === true && preferences().some(row =>
      row.externalAnalysis === false && isLibraryDescendant(row.root, root))) {
      throw new ShelfNotice('上级素材目录禁止外部分析。');
    }
  }

  function writePreferences(root: string, scope: ArsenalAgentSourcePreferences) {
    if (scope.sourcePriority === undefined && scope.externalAnalysis === undefined) return;
    const current = preferences().find(row => !path.relative(row.root, root));
    database().prepare('INSERT OR REPLACE INTO agent_source_preferences(root,priority,external_analysis) VALUES(?,?,?)').run(
      root, scope.sourcePriority ?? current?.priority ?? null,
      scope.externalAnalysis !== undefined ? Number(scope.externalAnalysis)
        : current?.externalAnalysis !== undefined ? Number(current.externalAnalysis) : null);
  }

  function mutatePermissions<T>(db: DatabaseSync, roots: string[], operation: () => T): T {
    if (!authority?.recordPermissions) return operation();
    roots.forEach(root => authority.assertPermission?.(root, true));
    db.exec('BEGIN IMMEDIATE;');
    let rollbackWitness: (() => void) | undefined;
    try {
      const result = operation();
      rollbackWitness = authority.recordPermissions(db, roots);
      db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK;'); rollbackWitness?.(); }
      catch { authority.invalidatePermissions?.(roots); }
      finally { balances = undefined; }
      throw error;
    }
  }

  async function setSourcePreferences(directory: string, scope: ArsenalAgentSourcePreferences) {
    const root = await openLibraryRoot(directory);
    checkPreferences(root, scope);
    mutatePermissions(database(), [root], () => writePreferences(root, scope));
    return read(root);
  }

  async function set(directory: string, scope: ArsenalAgentAccess) {
    const root = await openLibraryRoot(directory);
    if (read(root).inherited) throw new ShelfNotice('请在上级素材目录调整助手权限。');
    checkPreferences(root, scope);
    const db = database();
    mutatePermissions(db, [root], () => {
      if (scope.level === 5 && !scope.projectId) db.prepare('DELETE FROM agent_access WHERE root=?').run(root);
      else db.prepare('INSERT OR REPLACE INTO agent_access(root,level,project) VALUES(?,?,?)')
        .run(root, scope.level, scope.level >= 4 ? scope.projectId ?? null : null);
      if (scope.visualRemaining === null) {
        db.prepare('DELETE FROM agent_visual_budget WHERE root=?').run(root);
        budgets().delete(root);
      } else if (scope.visualRemaining !== undefined) {
        db.prepare('INSERT OR REPLACE INTO agent_visual_budget(root,remaining) VALUES(?,?)').run(root, scope.visualRemaining);
        budgets().set(root, scope.visualRemaining);
      }
      writePreferences(root, scope);
    });
    return read(root);
  }

  function canOperate(input: string, level: number, projectId?: string, subtree = false, lexicalOnly = false) {
    try {
      const file = path.resolve(input);
      authority?.assertPermission?.(file, subtree);
      const entries = rules();
      let actual = file;
      if (!lexicalOnly) {
        try { actual = realpathSync.native(file); } catch { /* Offline shelf identities still apply. */ }
      }
      authority?.assertPermission?.(actual, subtree);
      return entries.every(rule => {
        if (level <= rule.level && (level !== 4 || !rule.projectId || rule.projectId === projectId)) return true;
        return ![file, actual].some(target => !path.relative(rule.root, target) || isLibraryDescendant(rule.root, target)
          || (subtree && isLibraryDescendant(target, rule.root)));
      });
    } catch { return false; }
  }
  return { mutatePermissions, takeVisual, orderRoots, mayExternalAnalyze, setSourcePreferences, setAgentAccess: set, agentAccess: read, canOperate, canOperateLexical: (file: string, level: number, projectId?: string, subtree = false) => canOperate(file, level, projectId, subtree, true) };
}
