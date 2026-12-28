import type { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { ArsenalAgentAccess } from '../../shared/fla-library-api';
import { openLibraryRoot } from './desktop-automation-library';
import { isLibraryDescendant } from './desktop-automation-library-index';
import { ShelfNotice } from './arsenal-shelf-records';

// This narrows existing permissions. It never grants an import or skips a
// session, revision, source-version or user-confirmation check.
export function createAgentAccess(database: () => DatabaseSync, hasStore: () => boolean) {
  function rules() {
    if (!hasStore()) return [];
    return database().prepare('SELECT root,level,project FROM agent_access').all().map(row => ({
      root: String(row.root), level: Number(row.level), projectId: row.project ? String(row.project) : undefined,
    }));
  }

  function read(root: string) {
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
    return { level, inherited, ...(level >= 4 && projectId ? { projectId } : {}) };
  }

  async function set(directory: string, scope: ArsenalAgentAccess) {
    const root = await openLibraryRoot(directory);
    if (read(root).inherited) throw new ShelfNotice('请在上级素材目录调整助手权限。');
    const db = database();
    if (scope.level === 5 && !scope.projectId) db.prepare('DELETE FROM agent_access WHERE root=?').run(root);
    else db.prepare('INSERT OR REPLACE INTO agent_access(root,level,project) VALUES(?,?,?)')
      .run(root, scope.level, scope.level >= 4 ? scope.projectId ?? null : null);
    return read(root);
  }

  function canOperate(input: string, level: number, projectId?: string, subtree = false) {
    try {
      const entries = rules();
      if (!entries.length) return true;
      const file = path.resolve(input);
      let actual = file;
      try { actual = realpathSync.native(file); } catch { /* Offline shelf identities still apply. */ }
      return entries.every(rule => {
        if (level <= rule.level && (level !== 4 || !rule.projectId || rule.projectId === projectId)) return true;
        return ![file, actual].some(target => !path.relative(rule.root, target) || isLibraryDescendant(rule.root, target)
          || (subtree && isLibraryDescendant(target, rule.root)));
      });
    } catch { return false; }
  }
  return { setAgentAccess: set, agentAccess: read, canOperate };
}
