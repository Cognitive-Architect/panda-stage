import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { FlaLibrarySymbolSchema, type ArsenalProfile } from '../../shared/fla-library-api';
import { actorKey, type ArsenalShelf } from './arsenal-shelf';
import { stageSymbolMatcher } from '../services/fla-stage-symbols';
import { librarySymbolCode, searchDesktopLibrary, type SymbolRow, type SymbolSource } from './desktop-automation-library';
import type { createDesktopLibraryDirectoryIndex } from './desktop-automation-library-index';

type Casting = Extract<DesktopLibraryCommand, { name: 'library.cast' }>;
type Role = Casting['roles'][number];
type Named = { row: SymbolRow; code: string; label: string; source: SymbolSource; recordedAssignment?: boolean };
type Hit = Named & { matched: string[]; missing: string[]; preferred: string[]; beats: string[]; any: string[] };

// Strip only recognized pose suffixes. An outfit, number, namespace or different
// source keeps a separate group. Even an exact name is a hint about identity.
const pose = /(?:[\s_\-·]*(?:站立|正面|背面|侧面|后背|侧身|抬手|走路|走动|奔跑|跑步|坐下|打坐|受伤|重伤|握拳|拔剑|挥剑|躺下|皱眉|微笑|大笑|闭眼|眨眼|张嘴|惊讶|生气|哭泣|坐|躺))$/u;
function groupName(item: string) {
  const normalized = item.normalize('NFKC').trim();
  let label = normalized;
  while (pose.test(label)) label = label.replace(pose, '');
  const name = label.split('/').at(-1)?.trim() ?? '';
  return name.length >= 2 && !/^(?:元件|图形|symbol|graphic)\s*\d*$/iu.test(name) ? label : normalized;
}

function actorProfile(peers: Named[], selected: Named, offset = 0): ArsenalProfile {
  const { label } = selected;
  const group = [selected, ...peers.filter(peer => peer.code !== selected.code && peer.label === label)];
  const items = group.slice(offset, offset + 24).map(({ code, row, source: { relativePath, sourceVersion, archiveEntry } }) => ({
    relativePath, sourceVersion, archiveEntry, code, ...FlaLibrarySymbolSchema.parse(row),
    variant: selected.recordedAssignment ? row.libraryItemName : row.libraryItemName.normalize('NFKC').trim().slice(label.length).replace(/^[\s_\-·]+/u, ''),
    ...('dependencies' in row ? { parts: row.dependencies } : {}),
  }));
  return { kind: 'profile', label, ...(selected.recordedAssignment ? { recordedAssignment: true } : {}), total: group.length, items,
    next: offset + items.length < group.length ? offset + items.length : null };
}

function roleMatcher(role: Role) {
  const predicates = new Map([...role.must ?? [], ...role.any ?? [], ...role.exclude ?? [],
    ...role.prefer ?? [], ...role.beats ?? []].map(term => [term, stageSymbolMatcher(term)]));
  const lock = role.lock?.replace(/^#/u, '').toUpperCase();
  return (item: Named): Hit | undefined => {
    const test = (term: string) => predicates.get(term)!(item.row) || (!!item.recordedAssignment &&
      predicates.get(term)!({ ...item.row, libraryItemName: item.label }));
    if (role.exclude?.some(test)) return;
    const matched = role.must?.filter(test) ?? [], any = role.any?.filter(test) ?? [];
    const beats = role.beats?.filter(term => predicates.get(term)!(item.row)) ?? [];
    if (!matched.length && !any.length && !beats.length && item.code !== lock) return;
    const missing = (role.must ?? []).filter(term => !matched.includes(term));
    if (role.any && !any.length) missing.push(role.any.join(' / '));
    return { ...item, matched, missing, any, beats, preferred: role.prefer?.filter(test) ?? [] };
  };
}

function rankGroup(peers: Named[], hits: Hit[], role: Role, detail: Casting['detail']) {
  const lock = role.lock?.replace(/^#/u, '').toUpperCase();
  const locked = lock && hits.find(hit => hit.code === lock);
  if (lock && !locked) return;
  const sameItem = hits.filter(hit => !hit.missing.length);
  const split = !sameItem.length && !!role.must?.every(term => hits.some(hit => hit.matched.includes(term))) &&
    (!role.any || hits.some(hit => hit.any.length));
  if (!sameItem.length && !split && !locked) return;
  const ranked = (split ? hits : sameItem).sort((a, b) => Number(b.code === lock) - Number(a.code === lock) ||
    b.preferred.length - a.preferred.length || b.beats.length - a.beats.length ||
    a.missing.length - b.missing.length);
  const chosen = new Set<Hit>();
  if (locked) chosen.add(locked);
  const beats = (role.beats ?? []).map(phrase => {
    const match = ranked.find(item => item.beats.includes(phrase) && !item.missing.length);
    if (match) chosen.add(match);
    return { phrase, code: match?.code ?? null };
  });
  const missingBeats = beats.filter(beat => !beat.code).map(beat => beat.phrase);
  const missingItem = !!locked && locked.missing.length > 0;
  const status = split ? 'split' : missingBeats.length || missingItem ? 'partial' : 'name-match';
  if (split) {
    for (const term of role.must ?? []) {
      const match = ranked.find(item => item.matched.includes(term));
      if (match) chosen.add(match);
    }
    const alternative = ranked.find(item => item.any.length);
    if (alternative) chosen.add(alternative);
  }
  for (const item of ranked) {
    if (chosen.size >= (detail === 'full' ? 24 : detail === 'summary' ? 1 : 4)) break;
    chosen.add(item);
  }
  const { root, relativePath, archiveEntry } = (locked || hits[0]!).source;
  const choices = Array.from(chosen, hit => {
    const { row, code, preferred, matched, missing, any } = hit;
    const { root, relativePath, archiveEntry, sourceVersion } = hit.source;
    const libraryItemName = row.libraryItemName;
    return { code, libraryItemName, preferred, missing, ...(detail === 'full' ? { matched, any, symbol: row } : {}),
      ...(detail === 'summary' ? {} : { nextCommand: { name: 'library.inspect', params: {
        root, relativePath, archiveEntry, expectedSource: sourceVersion, libraryItemName,
      } } }),
    };
  });
  return {
    label: hits[0]!.label, status, basis: hits[0]!.recordedAssignment ? 'recorded-assignment-unverified' : 'source-and-name', continuity: 'unverified',
    ...(locked && detail === 'full' ? { profile: actorProfile(peers, locked, role.profileOffset) } : {}),
    root, relativePath, archiveEntry, choices, beats, missingBeats, matchingItems: sameItem.length,
    score: (status === 'name-match' ? 100 : status === 'split' ? 10 : 40) +
      2 * (beats.length - missingBeats.length) + (ranked[0]?.preferred.length ?? 0),
  };
}

export async function castDesktopLibrary(command: Casting, signal: AbortSignal,
  directoryIndex?: ReturnType<typeof createDesktopLibraryDirectoryIndex>, shelf?: ArsenalShelf,
  profileFiles?: ReadonlySet<string>): Promise<DesktopAutomationResult> {
  const limit = command.limit ?? 4;
  const roles = command.roles.map(role => ({ role, match: roleMatcher(role), groupCount: 0,
    groups: [] as NonNullable<ReturnType<typeof rankGroup>>[] }));
  let symbolsScanned = 0;
  const assigned = new Map<string, Named[]>();
  const byRoot = new Map<string, ReturnType<ArsenalShelf['actors']>>();
  function rank(candidates: Named[]) {
    for (const request of roles) {
      const matches = new Map<string, Hit[]>();
      for (const candidate of candidates) {
        const hit = request.match(candidate);
        if (!hit) continue;
        const peers = matches.get(hit.label) ?? [];
        peers.push(hit);
        matches.set(hit.label, peers);
      }
      for (const hits of matches.values()) {
        const group = rankGroup(candidates, hits, request.role, command.detail);
        if (!group) continue;
        request.groupCount++;
        request.groups.push(group);
        request.groups.sort((a, b) => b.score - a.score);
        if (request.groups.length > limit) request.groups.pop();
      }
    }
  }
  const search = await searchDesktopLibrary({ name: 'library.search', roots: command.roots,
    file: command.file, scope: command.scope ?? 'fla-stage', fileOffset: command.fileOffset, fileLimit: command.fileLimit },
  signal, directoryIndex, (source, rows) => {
    symbolsScanned += rows.length;
    if (shelf && !byRoot.has(source.root)) byRoot.set(source.root, shelf.actors(source.root));
    const actors = byRoot.get(source.root);
    const automatic: Named[] = [];
    for (const row of rows) {
      const code = librarySymbolCode(source.sourcePath, source.sourceVersion, row.libraryItemName);
      const match = actors?.size ? actors.get(actorKey(source, row.libraryItemName)) : undefined;
      if (!match) { automatic.push({ source, row, label: groupName(row.libraryItemName), code }); continue; }
      const key = JSON.stringify([source.root, match.label]);
      const peers = assigned.get(key) ?? [];
      peers.push({ source, row, label: match.label, code, recordedAssignment: true });
      assigned.set(key, peers);
    }
    rank(automatic);
  }, profileFiles);
  for (const members of assigned.values()) rank(members);
  if (!search.ok) return search;
  const { scan, diagnosticCount, diagnostics } = search.data;
  const partial = !!command.fileOffset || (scan as { nextFileOffset: number | null }).nextFileOffset !== null || !!diagnosticCount;
  return { ok: true, data: {
    scan, symbolsScanned, diagnosticCount, diagnostics, scope: command.scope ?? 'fla-stage',
    coverage: { names: partial ? 'partial' : 'scanned', visual: 'unverified', performance: 'unverified' },
    roles: roles.map(({ role, groupCount, groups }) => ({
      id: role.id, groupCount, status: groups[0]?.status ?? (partial ? 'unsearched' : 'no-name-match'), groups,
    })),
  } };
}
