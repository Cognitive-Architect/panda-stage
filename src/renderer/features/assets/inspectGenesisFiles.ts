import { completionSourceAssetIds, planGenesisCompletion, type CompletionChoice, type CompletionHealth } from '../../../domain/services/GenesisCompletionService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export async function inspectGenesisFiles(snapshot: EditorProjectSnapshot, instance: number, ids: readonly string[]) {
  const health: CompletionHealth = {};
  const ready = new Set<string>();
  for (let start = 0; start < ids.length; start += 40) {
    const response = await window.pandaStage.assets.genesisHealth({
      projectRoot: snapshot.projectRoot, projectId: snapshot.project.id, openInstanceId: instance, assetIds: ids.slice(start, start + 40),
    });
    if (!response.ok) throw new Error(response.message);
    for (const [id, state] of Object.entries(response.health)) {
      if (state === 'ready') ready.add(id);
      else health[id] = state;
    }
    if (editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance) {
      throw new Error('工程内容已变化，请重新检查。');
    }
  }
  return { health, ready };
}

/** Stage the reviewed sources once while retaining the caller's original choice order. */
export async function inspectGenesisCompletionSources(
  snapshot: EditorProjectSnapshot, instance: number, choices: readonly CompletionChoice[],
) {
  const sources = choices.map(choice => completionSourceAssetIds(snapshot.project, choice));
  const { ready } = await inspectGenesisFiles(snapshot, instance, [...new Set(sources.flat())]);
  const available: { choice: CompletionChoice; index: number }[] = [];
  const unavailable: number[] = [];
  choices.forEach((choice, index) => {
    if (sources[index]!.every(id => ready.has(id))) available.push({ choice, index });
    else unavailable.push(index);
  });
  return { available, unavailable };
}

export function planAvailableGenesisCompletion(
  project: EditorProjectSnapshot['project'], available: readonly { choice: CompletionChoice; index: number }[],
): ReturnType<typeof planGenesisCompletion> {
  const plan = planGenesisCompletion(project, available.map(item => item.choice));
  const fromFilteredIndex = <T extends { index: number }>(item: T): T =>
    ({ ...item, index: available[item.index]!.index });
  return {
    ...plan,
    included: plan.included.map(fromFilteredIndex),
    skipped: plan.skipped.map(fromFilteredIndex),
    retained: plan.retained.map(fromFilteredIndex),
  };
}
