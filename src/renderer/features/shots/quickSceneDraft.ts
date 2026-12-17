import { normalizeSceneResourceName, parseScriptPerformanceInput, parseScriptSceneInput, type StableDialogueDraftRow } from '../../../domain';
import { isScriptPerformanceEnsembleSlotOption, scriptPerformanceObjectOption } from '../../../domain/scene/scriptPerformanceInput';

export const quickSceneParseOptions = { retainInvalidHeaderDrafts: true } as const;

export interface QuickSceneDraft {
  readonly id: string;
  readonly text: string;
}

const SEPARATOR = '\n---\n';
function splitQuickSceneText(text: string) {
  const parts: string[][] = [[]];
  const separators: string[] = [];
  for (const line of text.replace(/\r\n?/gu, '\n').split('\n')) {
    if (/^[ \t]*---[ \t]*$/u.test(line)) {
      separators.push(line);
      parts.push([]);
    } else parts.at(-1)!.push(line);
  }
  return { parts, separators };
}

export function writeQuickSceneDrafts(rows: readonly QuickSceneDraft[], authoredText?: string) {
  if (authoredText === undefined) return joinQuickSceneDrafts(rows);
  if (!rows.length) return authoredText;
  const { parts, separators } = splitQuickSceneText(authoredText);
  return rows.flatMap((row, index) => [
    ...(index > 0 ? [separators[index - 1] ?? '---'] : []),
    ...(row.text || parts[index]?.length ? row.text.split('\n') : []),
  ]).join('\n');
}

/** Keep typing in the edited line when rebasing changes the length of an address. */
export function quickSceneTextOffset(before: string, after: string, offset: number) {
  const old = before.split('\n'), next = after.split('\n');
  let position = offset, prefix = 0;
  for (let i = 0; i < old.length; i++) {
    const from = old[i]!, to = next[i] ?? '';
    if (position <= from.length) {
      let left = 0, right = 0;
      while (left < from.length && left < to.length && from[left] === to[left]) left++;
      while (right < from.length - left && right < to.length - left && from.at(-right - 1) === to.at(-right - 1)) right++;
      return prefix + (position <= left ? position : position >= from.length - right
        ? to.length - (from.length - position) : Math.min(position, to.length - right));
    }
    position -= from.length + 1;
    prefix += to.length + 1;
  }
  return after.length;
}

export function joinQuickSceneDrafts(rows: readonly QuickSceneDraft[]): string {
  return rows.map(row => row.text).join(SEPARATOR);
}

export function readQuickSceneDrafts(
  text: string,
  previous: readonly QuickSceneDraft[],
  createId: () => string,
): QuickSceneDraft[] {
  if (!text.trim()) return [];
  const parts = splitQuickSceneText(text).parts.map(lines => lines.join('\n'));
  // Identical block text is strongest. An edited named block can inherit its
  // identity only when both sides identify it uniquely, never by its ordinal.
  const identities = (value: string) => {
    const name = parseScriptSceneInput(value, quickSceneParseOptions).blocks[0]?.shotName;
    return name ? normalizeSceneResourceName(name) : null;
  };
  const matches = new Map<number, QuickSceneDraft>();
  const used = new Set<string>();
  const withoutName = (value: string) => value.replace(/^[ \t]*镜头[ \t]*(?:[:：][^\n]*)?$/mu, '').trim() || null;
  for (const keyOf of [(value: string) => value.trim() || null, identities, withoutName]) {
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
  // A single in-place header edit is identifiable even when other drafts
  // have the same body. Never use position alone for a delete, paste or reorder.
  if (previous.length === parts.length) {
    const changed = parts.flatMap((part, index) => part === previous[index]!.text ? [] : [index]);
    if (changed.length === 1) {
      const index = changed[0]!;
      const prior = previous[index]!;
      const next = parts[index]!;
      const headerless = withoutName(prior.text);
      const hadBlankName = [prior.text, next].some(text => /^[ \t]*镜头[ \t]*(?:[:：][ \t]*)?$/mu.test(text));
      if (!matches.has(index) && !used.has(prior.id) && headerless === withoutName(next) && (headerless || hadBlankName)) {
        matches.set(index, prior);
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

type DraftCopy = { readonly sourceId: string; readonly draftId: string };
type SectionLine = { readonly lineNumber: number; readonly text: string };
type SlotMap = ReadonlyMap<number, number>;

function matchUnique<T>(before: readonly T[], after: readonly T[], key: (item: T) => string): Map<number, number> {
  const oldKeys = before.map(key), newKeys = after.map(key);
  const result = new Map<number, number>();
  if (oldKeys.length === newKeys.length && oldKeys.every((value, index) => value === newKeys[index])) {
    oldKeys.forEach((_, index) => result.set(index, index));
    return result;
  }
  for (const [index, value] of oldKeys.entries()) {
    const next = newKeys.indexOf(value);
    if (next !== -1 && next === newKeys.lastIndexOf(value) && index === oldKeys.lastIndexOf(value)) result.set(index, next);
  }
  return result;
}

function describeRows(rows: readonly QuickSceneDraft[]) {
  let offset = 0;
  return rows.map(row => {
    const scene = parseScriptSceneInput(row.text, quickSceneParseOptions).blocks[0];
    const cues = scene?.extraSections?.对白 ?? [];
    const entry = { row, cues, actions: scene?.extraSections?.表演 ?? [], offset };
    offset += cues.length;
    return entry;
  });
}

const cueKey = (line: SectionLine) => line.text.trim().replace(/^([^：:]+)[:：]\s*/u, '$1：');
const actionTokens = (line: SectionLine) => line.text.split(/[|｜]/u).map(value => value.trim());
const actionKey = (line: SectionLine) => actionTokens(line).join('|');

function matchActions(before: readonly SectionLine[], after: readonly SectionLine[]) {
  const matches = matchUnique(before, after, actionKey);
  const occupied = new Set(matches.values());
  // A one-to-one in-place action edit retains its row, but a deliberately
  // changed target/cue token below is authored input, not a retained binding.
  if (before.length === after.length && matches.size === before.length - 1 &&
      before.every((_, index) => matches.has(index) === occupied.has(index))) {
    const index = before.findIndex((_, i) => !matches.has(i));
    const action = actionTokens(before[index]!)[1];
    if (action && action === actionTokens(after[index]!)[1]) matches.set(index, index);
  }
  return matches;
}

function matchCues(before: readonly SectionLine[], after: readonly SectionLine[]) {
  const matches = matchUnique(before, after, cueKey);
  // A lone in-place copyedit with the same speaker and unchanged neighbors
  // keeps the cue. Never infer identity merely from an ordinal after deletion.
  if (before.length === after.length && matches.size === before.length - 1 &&
      [...matches].every(([a, b]) => a === b)) {
    const index = before.findIndex((_, i) => !matches.has(i));
    const oldSpeaker = cueKey(before[index]!).split('：', 1)[0];
    if (oldSpeaker && oldSpeaker === cueKey(after[index]!).split('：', 1)[0]) matches.set(index, index);
  }
  return matches;
}

export function quickSceneSlotMap<T extends { readonly name: string }>(
  before: readonly T[], after: readonly T[], beforeTemplateIds: readonly string[], afterTemplateIds: readonly string[],
): SlotMap {
  const items = (inherited: readonly string[], added: readonly T[]) =>
    [...inherited.map(id => `template:${id}`), ...added.map(item => `text:${normalizeSceneResourceName(item.name)}`)];
  return matchUnique(items(beforeTemplateIds, before), items(afterTemplateIds, after), id => id);
}

/** Serializes semantic associations back into the existing text/plan contract.
 * Ordinals are addresses, never identities. New or deliberately rewritten
 * directives use the new text; existing directives follow their original cue. */
export function reconcileQuickSceneDirectives(
  previous: readonly QuickSceneDraft[],
  next: readonly QuickSceneDraft[],
  copy?: DraftCopy,
  slotsByDraft?: ReadonlyMap<string, { cast: SlotMap; prop: SlotMap; draftCast?: SlotMap; draftProps?: SlotMap }>,
) {
  const before = describeRows(previous);
  const after = describeRows(next);
  const byId = new Map(before.map(row => [row.row.id, row]));
  const afterById = new Map(after.map(row => [row.row.id, row]));
  const cueMaps = new Map(after.map(row => {
    const prior = byId.get(row.row.id === copy?.draftId ? copy.sourceId : row.row.id);
    return [row.row.id, matchCues(prior?.cues ?? [], row.cues)] as const;
  }));
  const cues = new Map<number, number>();
  const copiedCues = new Map<number, number>();
  const actions: Array<{ oldId: string; newId: string; oldIndex: number; newIndex: number }> = [];
  const rows = after.map(entry => {
    const cloned = entry.row.id === copy?.draftId;
    const prior = byId.get(cloned ? copy.sourceId : entry.row.id);
    if (!prior) return entry.row;
    for (const [oldIndex, newIndex] of cueMaps.get(entry.row.id)!) {
      (cloned ? copiedCues : cues).set(prior.offset + oldIndex + 1, entry.offset + newIndex + 1);
    }
    const lines = entry.row.text.split('\n');
    const slots = slotsByDraft?.get(entry.row.id);
    for (const [oldIndex, newIndex] of matchActions(prior.actions, entry.actions)) {
      actions.push({ oldId: prior.row.id, newId: entry.row.id, oldIndex, newIndex });
      const line = entry.actions[newIndex]!;
      const index = line.lineNumber - 1;
      let value = lines[index]!;
      const priorTokens = actionTokens(prior.actions[oldIndex]!);
      const ordinal = /^\s*(\d+)\s*[|｜]/u.exec(line.text);
      if (ordinal && ordinal[1] === priorTokens[0]) {
        const oldOrdinal = Number(ordinal[1]);
        const anchor = before.find(candidate => oldOrdinal > candidate.offset && oldOrdinal <= candidate.offset + candidate.cues.length);
        const target = anchor && (cloned && anchor.row.id === prior.row.id ? entry : afterById.get(anchor.row.id));
        const targetIndex = target && anchor && cueMaps.get(target.row.id)?.get(oldOrdinal - anchor.offset - 1);
        const nextOrdinal = target && targetIndex !== undefined
          ? String(target.offset + targetIndex + 1) : `已移除对白 ${ordinal[1]}`;
        value = value.replace(/(^\s*(?:表演\s*[:：]\s*)?)\d+(?=\s*[|｜])/u, (_, prefix: string) => prefix + nextOrdinal);
      }
      if (slots) value = value.replace(/([|｜]\s*([\p{L}]+)\s*=\s*([a-z][a-z0-9_-]{0,31}:\s*)?)((?:草稿)?(?:角色|道具))([1-9]\d*)(?=\s*(?:[|｜]|$))/gu,
        (match, prefix: string, key: string, role: string | undefined, kind: string, number: string) => {
          if (role ? !isScriptPerformanceEnsembleSlotOption(key) : !scriptPerformanceObjectOption(key)) return match;
          const normalize = (token: string) => token.replace(/\s+/gu, '').replace(/^[a-zA-Z]+(?==)/u, name => name.toLowerCase());
          const authored = normalize(prefix.slice(1) + kind + number);
          if (!priorTokens.some(token => normalize(token) === authored)) return match;
          const map = kind === '草稿角色' ? slots.draftCast : kind === '草稿道具' ? slots.draftProps
            : kind === '角色' ? slots.cast : slots.prop;
          if (!map) return prefix + kind + number;
          const nextIndex = map.get(Number(number) - 1);
          return prefix + (nextIndex === undefined ? `已移除${kind}${number}` : `${kind}${nextIndex + 1}`);
        });
      lines[index] = value;
    }
    const text = lines.join('\n');
    return text === entry.row.text ? entry.row : { ...entry.row, text };
  });
  return { rows, cues, copiedCues, actions };
}

export function rebaseQuickSceneDirectives(previous: readonly QuickSceneDraft[], next: readonly QuickSceneDraft[], copy?: DraftCopy) {
  return reconcileQuickSceneDirectives(previous, next, copy).rows;
}

export function carryQuickSceneBindings(
  previous: readonly QuickSceneDraft[], change: ReturnType<typeof reconcileQuickSceneDirectives>,
  excluded: readonly string[], dialogueRows: readonly StableDialogueDraftRow[], createDraftRowId: () => string,
  previousText: string, revisedText: string,
) {
  const before = parseScriptPerformanceInput(previousText, [], quickSceneParseOptions);
  const after = parseScriptPerformanceInput(revisedText, [], quickSceneParseOptions);
  const oldIndex = new Map(previous.map((row, index) => [row.id, index + 1]));
  const newIndex = new Map(change.rows.map((row, index) => [row.id, index + 1]));
  const byBlock = (parsed: typeof before) => new Map(parsed.blocks.map(row => [row.scene.index, row]));
  const oldBlocks = byBlock(before), newBlocks = byBlock(after);
  const excludedSet = new Set(excluded);
  const nextExcluded = change.actions.flatMap(row => {
    const old = oldBlocks.get(oldIndex.get(row.oldId)!)?.performances[row.oldIndex];
    const next = newBlocks.get(newIndex.get(row.newId)!)?.performances[row.newIndex];
    return old && next && excludedSet.has(old.directiveId) ? [next.directiveId] : [];
  });
  const copiedDialogueIds = new Map<string, string>();
  const nextDialogues = dialogueRows.flatMap(row => {
    if (row.logicalOrdinal === undefined) return [];
    const remap = (ordinal: number | undefined) => ordinal === undefined ? undefined : after.dialogues[ordinal - 1];
    const target = remap(change.cues.get(row.logicalOrdinal));
    const copy = remap(change.copiedCues.get(row.logicalOrdinal));
    const results: StableDialogueDraftRow[] = [];
    if (target) results.push({ ...row, logicalOrdinal: target.ordinal, sourceLineNumber: target.sourceLineNumber,
      text: target.text || target.raw });
    if (copy) {
      const draftRowId = createDraftRowId();
      copiedDialogueIds.set(row.draftRowId, draftRowId);
      results.push({ ...row, draftRowId, logicalOrdinal: copy.ordinal, sourceLineNumber: copy.sourceLineNumber,
        text: copy.text || copy.raw, existingDialogueId: undefined, lineKey: undefined });
    }
    return results;
  });
  return { excluded: nextExcluded, dialogueRows: nextDialogues, copiedDialogueIds };
}
