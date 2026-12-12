import { normalizeSceneResourceName, parseScriptSceneInput } from '../../../domain';

export interface QuickSceneDraft {
  readonly id: string;
  readonly text: string;
}

const SEPARATOR = '\n---\n';

export function joinQuickSceneDrafts(rows: readonly QuickSceneDraft[]): string {
  return rows.map(row => row.text).join(SEPARATOR);
}

export function readQuickSceneDrafts(
  text: string,
  previous: readonly QuickSceneDraft[],
  createId: () => string,
): QuickSceneDraft[] {
  if (!text.trim()) return [];
  const parts = text.replace(/\r\n?/gu, '\n').split(/\n[ \t]*---[ \t]*\n/gu);
  // Identical block text is strongest. An edited named block can inherit its
  // identity only when both sides identify it uniquely, never by its ordinal.
  const identities = (value: string) => {
    const name = parseScriptSceneInput(value).blocks[0]?.shotName;
    return name ? normalizeSceneResourceName(name) : null;
  };
  const matches = new Map<number, QuickSceneDraft>();
  const used = new Set<string>();
  for (const keyOf of [(value: string) => value.trim() || null, identities]) {
    const unique = (values: readonly string[]) => {
      const result = new Map<string, number | null>();
      for (const [index, value] of values.entries()) {
        const key = keyOf(value);
        if (key) result.set(key, result.has(key) ? null : index);
      }
      return result;
    };
    const before = unique(previous.map(row => row.text));
    const after = unique(parts);
    for (const [key, index] of after) {
      if (index === null || matches.has(index)) continue;
      const oldIndex = before.get(key);
      if (oldIndex == null) continue;
      const row = previous[oldIndex]!;
      if (!used.has(row.id)) {
        matches.set(index, row);
        used.add(row.id);
      }
    }
  }
  return parts.map((part, index) => ({ id: matches.get(index)?.id ?? createId(), text: part }));
}

export function changeQuickSceneField(
  input: string,
  field: '镜头' | '时长' | '背景' | '出场' | '道具' | '站位',
  value: string,
): string {
  const lines = input.split('\n');
  const key = new RegExp(`^\\s*${field}\\s*[:：]`, 'u');
  const index = lines.findIndex(line => key.test(line));
  const replacement = `${field}：${value.replace(/[\r\n]+/gu, ' ').trim()}`;
  if (index < 0) lines.unshift(replacement);
  else lines[index] = replacement;
  return lines.join('\n');
}

export function suggestQuickSceneName(base: string, occupied: readonly string[]): string {
  const normalized = new Set(occupied.map(normalizeSceneResourceName));
  if (!normalized.has(normalizeSceneResourceName(base))) return base;
  let index = 2;
  while (normalized.has(normalizeSceneResourceName(`${base} ${index}`))) index++;
  return `${base} ${index}`;
}

export function moveQuickSceneDraft(
  rows: readonly QuickSceneDraft[],
  id: string,
  target: string,
  after: boolean,
): readonly QuickSceneDraft[] {
  const source = rows.find(row => row.id === id);
  if (!source || id === target) return rows;
  const result = rows.filter(row => row.id !== id);
  const index = result.findIndex(row => row.id === target);
  if (index < 0) return rows;
  result.splice(index + Number(after), 0, source);
  return result;
}

/** Text directives refer to global dialogue ordinals. GUI reordering rebases
 * those addresses across draft IDs, never letting a deleted cue bind a new line. */
export function rebaseQuickSceneDirectives(
  previous: readonly QuickSceneDraft[],
  next: readonly QuickSceneDraft[],
  copy?: { readonly sourceId: string; readonly draftId: string },
): readonly QuickSceneDraft[] {
  const counts = (rows: readonly QuickSceneDraft[]) => {
    let offset = 0;
    return rows.map(row => {
      const scene = parseScriptSceneInput(row.text).blocks[0];
      const count = scene?.extraSections?.对白?.length ?? 0;
      const entry = { row, scene, offset, count };
      offset += count;
      return entry;
    });
  };
  const old = counts(previous);
  const updated = counts(next);
  const oldById = new Map(old.map(entry => [entry.row.id, entry]));
  const newById = new Map(updated.map(entry => [entry.row.id, entry]));
  return updated.map(entry => {
    const prior = oldById.get(copy && entry.row.id === copy.draftId ? copy.sourceId : entry.row.id);
    const directives = entry.scene?.extraSections?.表演;
    if (!prior || !directives?.length) return entry.row;
    let changed = false;
    const lines = entry.row.text.split('\n');
    for (const line of directives) {
      const ordinal = /^\s*(\d+)\s*[|｜]/u.exec(line.text);
      if (!ordinal) continue;
      const oldIndex = Number(ordinal[1]) - 1;
      const anchor = old.find(candidate => oldIndex >= candidate.offset && oldIndex < candidate.offset + candidate.count);
      if (!anchor) continue;
      const target = copy && anchor.row.id === copy.sourceId && entry.row.id === copy.draftId ? entry : newById.get(anchor.row.id);
      const nextOrdinal = target ? String(target.offset + oldIndex - anchor.offset + 1) : `已移除对白 ${ordinal[1]}`;
      if (nextOrdinal === ordinal[1]) continue;
      const index = line.lineNumber - 1;
      lines[index] = lines[index]!.replace(/(^\s*(?:表演\s*[:：]\s*)?)\d+(?=\s*[|｜])/u, (_, prefix: string) => prefix + nextOrdinal);
      changed = true;
    }
    return changed ? { ...entry.row, text: lines.join('\n') } : entry.row;
  });
}
