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
  const read = () => db.prepare('SELECT id,character_id,source_version,source_digest FROM actor_work_roles WHERE root=? AND source_key=? AND project_root=? AND project_id=?')
    .get(...identity) as Mapping | undefined;
  const prior = read();
  const received = director && action.type === 'actor-work' ? db.prepare(
    'SELECT seal,character,source_digest,summary FROM arsenal_received_roles WHERE root=? AND source_key=?').all(root,sourceKey) : [];
  // Resolve the single selected material, only if a link exists or is requested.
  // No scene/voice scan in any other Project and no guess from actor name.
  const signal = new AbortController().signal;
  const pin = supportsBinding && (prior || received.length || action.type === 'actor-work-bind') ? await resolveLibrarySource({ root, ...anchor,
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
  if (JSON.stringify(prior) !== JSON.stringify(live)) throw new ShelfNotice('映射已变化，请重新读取。');
  if (action.type === 'actor-work-bind') {
    if (!materialCurrent || !selectionMatches() || !project.characters.some(role => role.id === action.characterId))
      throw new ShelfNotice('请选择已经查验的素材元件和已保存角色。');
    if (live && (live.character_id !== action.characterId || live.source_digest !== digest || live.source_version !== anchor.sourceVersion))
      throw new ShelfNotice('已有映射，请先明确撤掉原映射。');
    if (!live) db.prepare('INSERT INTO actor_work_roles(id,root,source_key,project_root,project_id,character_id,source_version,source_digest) VALUES(?,?,?,?,?,?,?,?)')
      .run(randomUUID(), ...identity, action.characterId, anchor.sourceVersion, digest!);
  }
  if (action.type === 'actor-work-detach') {
    if (!live || live.id !== action.id) throw new ShelfNotice('映射已变化，请重新读取。');
    db.prepare('DELETE FROM actor_work_roles WHERE id=? AND root=? AND source_key=? AND project_root=? AND project_id=?')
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
  const mapping = read();
  const bound = mapping && role(mapping.character_id);
  return { kind: 'actor-work' as const, projectId: project.id, projectName: project.name, supportsBinding,
    ...(handoffs.length && { handoffs }),
    roles: project.characters.slice(offset, offset + 48).flatMap(character => role(character.id) ?? []),
    next: offset + 48 < project.characters.length ? offset + 48 : null,
    ...(mapping && { mapping: { id: mapping.id, characterId: mapping.character_id, role: bound,
      sourceVersion: mapping.source_version, sourceDigest: mapping.source_digest,
      status: !bound ? 'missing-role' as const : materialCurrent && mapping.source_digest === digest && mapping.source_version === anchor.sourceVersion ?
        'current' as const : 'needs-recheck' as const } }) };
}
