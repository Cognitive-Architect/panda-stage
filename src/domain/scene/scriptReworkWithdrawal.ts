import { ScriptDialogueBaselineSchema, ScriptPerformanceBaselineSchema } from '../models/genesisScriptSource';
import { ProjectSchema, type Project } from '../models/project';
import { applyRehearsalChanges, type RehearsalSelector } from '../services/RehearsalChanges';

const stable = (value: unknown) => JSON.stringify(value, (_key, entry: unknown) =>
  entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
    : entry);

export function withdrawScriptRework(project: Project, sourceId: string, receiptId: string) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  const receipt = source?.reworkReceipts?.find(row => row.id === receiptId);
  if (!source || !receipt) throw new Error('没有找到这次局部返工。');
  let next = project;
  const reverted = new Set(receipt.reverted ?? []);
  const conflicts: RehearsalSelector[][] = [];
  const skippedShots = new Set<string>();
  let applied = 0;
  const groups = new Map<string, number[]>();
  receipt.changes.forEach((change, index) => {
    if (reverted.has(index)) return;
    const [, owner, collection, member] = change.path;
    const shot = owner && 'id' in owner ? project.shots.find(row => row.id === owner.id) : undefined;
    const name = collection && 'field' in collection ? collection.field : '';
    const id = member && 'id' in member ? member.id : undefined;
    const anchor = name === 'dialogueAnchors' ? shot?.dialogueAnchors?.find(row => row.id === id) : undefined;
    const eventId = name === 'timelineEvents' ? id : anchor?.target.kind === 'event' ? anchor.target.eventId : undefined;
    const key = JSON.stringify([shot?.id, eventId ? 'event' : name, eventId ?? id]);
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  for (const indexes of [...groups.values()].reverse()) {
    const reversed = [...indexes].reverse().map(index => {
      const change = receipt.changes[index]!;
      return { path: change.path, before: change.after, after: change.before,
        ...(change.semantics ? { semantics: { before: change.semantics.after, after: change.semantics.before } } : {}) };
    });
    const [, owner] = reversed[0]!.path;
    const shot = owner && 'id' in owner ? next.shots.find(row => row.id === owner.id) : undefined;
    const touchesLockedLayer = reversed.some(({ path }) => {
      const [, , collection, member] = path;
      if (!collection || !('field' in collection) || !member || !('id' in member)) return false;
      const event = collection.field === 'timelineEvents' ? shot?.timelineEvents.find(row => row.id === member.id) : undefined;
      const dialogue = collection.field === 'dialogues' ? shot?.dialogues.find(row => row.id === member.id) : undefined;
      const layerId = event?.layerId ?? dialogue?.speakerLayerId;
      return !!shot?.layers.some(layer => layer.id === layerId && layer.locked);
    });
    if (!shot || next.shotFinals?.some(row => row.shotId === shot.id) || touchesLockedLayer) {
      if (shot) skippedShots.add(shot.id);
      conflicts.push(...reversed.map(change => change.path));
      continue;
    }
    const patch = applyRehearsalChanges(next, reversed, { requireSemanticBaseline: true });
    if (patch.conflicts.length) { conflicts.push(...patch.conflicts); skippedShots.add(shot.id); continue; }
    next = patch.project;
    indexes.forEach(index => reverted.add(index));
    applied += indexes.length;
  }
  if (!applied) return { project, applied, conflicts };
  const shots = source.shots.map(shot => {
    if (skippedShots.has(shot.shotId)) return shot;
    const rows = receipt.previousRows?.filter(row => row.shotId === shot.shotId) ?? [];
    return { ...shot,
      dialogues: shot.dialogues.map(entry => {
        const row = rows.find(item => item.kind === 'dialogue' && item.id === entry.dialogueId);
        return row?.before !== undefined && stable(row.after) === stable(entry) ? ScriptDialogueBaselineSchema.parse(row.before) : entry;
      }),
      performances: shot.performances.map(entry => {
        const row = rows.find(item => item.kind === 'performance' && item.id === entry.id);
        return row?.before !== undefined && stable(row.after) === stable(entry) ? ScriptPerformanceBaselineSchema.parse(row.before) : entry;
      }) };
  });
  const updated = ProjectSchema.safeParse({ ...next, updatedAt: new Date().toISOString(),
    genesisScriptSources: next.genesisScriptSources?.map(row => row.id !== sourceId ? row : { ...row, shots,
      reworkReceipts: row.reworkReceipts?.map(item => item.id === receiptId ? { ...item, reverted: [...reverted] } : item) }) });
  if (!updated.success) throw new Error('局部撤回会使当前工程引用无效，保持现状。');
  return { project: updated.data, applied, conflicts };
}
