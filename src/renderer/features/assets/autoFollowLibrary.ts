import { automaticLibraryVersion } from '../../../shared/resource-library-api';
import type { Project } from '../../../domain/models/project';
import type { ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../../shared/resource-library-api';
import type { EditorProjectStore, EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { commitCrossProjectResourceImport, isProjectResourceImportBlocked, settleProjectResourceImport, type ProjectResourceImportApi } from './projectResourceImportFlow';

type FollowSubscription = (listener: () => void) => () => void;

/** Coalesce releases into the next clean point. Do not save the user's edits
 * or lose a notification just because a save is required first. */
export function watchAutoFollowLibrary({ canFollow, follow, onProjectChange, onPublication }: {
  canFollow: () => boolean;
  follow: () => Promise<void>;
  onProjectChange: FollowSubscription;
  onPublication?: FollowSubscription;
}) {
  let active = true, running = false, pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    if (!active || !pending || running || !canFollow()) return;
    timer = setTimeout(() => {
      if (!active || !canFollow()) return;
      pending = false;
      running = true;
      void follow().catch(() => undefined).finally(() => { running = false; schedule(); });
    }, 500);
  };
  const request = () => { pending = true; schedule(); };
  const unsubscribeProject = onProjectChange(() => {
    // A user's edit can invalidate an in-flight guarded import.
    if (running && !canFollow()) pending = true;
    if (pending) schedule();
  });
  const unsubscribePublication = onPublication?.(request);
  request();
  return () => {
    active = false;
    clearTimeout(timer);
    unsubscribeProject();
    unsubscribePublication?.();
  };
}

function followed(project: Project) {
  return [
    ...project.characters.flatMap(character => {
      const link = character.importProvenance?.library;
      return link?.mode === 'follow' ? [{ id: character.id, kind: 'character' as const, ...link }] : [];
    }),
    ...(project.libraryInstallations ?? []).filter(link => link.mode === 'follow' && link.kind !== 'whole-shot'),
  ];
}

/** Use the same guarded import transaction as manual sync. Never turn a
 * library poll into a save of the person's unrelated in-progress edits. */
export async function autoFollowLibrary({
  store, library, api, synchronize, stillOpen, commit = commitCrossProjectResourceImport,
}: {
  store: EditorProjectStore;
  library: (request: ResourceLibraryNativeRequest) => Promise<ResourceLibraryNativeResponse>;
  api: ProjectResourceImportApi;
  synchronize: (snapshot: EditorProjectSnapshot) => Promise<boolean>;
  stillOpen: () => boolean;
  commit?: typeof commitCrossProjectResourceImport;
}): Promise<{ updated: number; uncertain: boolean }> {
  const result = { updated: 0, uncertain: false };
  const initial = store.getSnapshot(), instance = store.getProjectInstanceId();
  // The formal import preserves final-shot structures and signs only the
  // dependencies of each shot. An unrelated approval is not a project lock.
  const canWrite = (snapshot: EditorProjectSnapshot) => !snapshot.dirty;
  if (!initial || !canWrite(initial) || instance === null || isProjectResourceImportBlocked(store) ||
    !followed(initial.project).length || !stillOpen()) return result;
  const catalog = await library({ kind: 'resume' });
  if (catalog.status !== 'catalog') return result;
  const snapshotIfSafe = () => {
    const current = store.getSnapshot();
    return stillOpen() && !isProjectResourceImportBlocked(store) && store.getProjectInstanceId() === instance && current?.projectRoot === initial.projectRoot &&
      current.project.id === initial.project.id && canWrite(current) ? current : undefined;
  };
  for (const item of followed(initial.project)) {
    const current = snapshotIfSafe();
    if (!current) break;
    const active = followed(current.project).find(row => row.kind === item.kind && row.id === item.id);
    const source = catalog.entries.find(row => row.id === item.entryId && row.kind === item.kind);
    const latest = automaticLibraryVersion(source);
    if (!active || active.entryId !== item.entryId || !source || source.retired || !latest ||
      !source.versions.some(row => row.id === active.versionId) || source.versions.indexOf(latest) <= source.versions.findIndex(row => row.id === active.versionId)) continue;
    if (!await synchronize(current) || snapshotIfSafe() !== current) break;
    const scope = { projectRoot: current.projectRoot, project: current.project, baseRevision: current.revision, openInstanceId: instance };
    const planned = item.kind === 'character'
      ? await library({ kind: 'sync', libraryToken: catalog.libraryToken, scope, characterId: item.id, versionId: latest.id })
      : await library({ kind: 'sync-installation', libraryToken: catalog.libraryToken, scope, installationId: item.id });
    if (snapshotIfSafe() !== current) break;
    if (planned.status !== 'source' || !planned.selection.ok || planned.selection.status !== 'selected') continue;
    // The formal character synchronizer updates eligible slots and retains the baseline
    // of unresolved slots; compatible updates need not wait on manual conflict resolution.
    if (item.kind === 'character' && !planned.sync?.changes.some(change => change.status === 'update')) continue;
    const selected = planned.selection.recommendedResource ?? { kind: item.kind, id: source.definitionId };
    if (selected.kind !== item.kind || selected.id !== source.definitionId) continue;
    const applied = await commit({ store, api, sourceToken: planned.selection.sourceToken, resources: [selected],
      reuseIdenticalAssets: true, historyLabel: `跟随资源库：${source.name}` });
    if (applied.ok) result.updated++;
    else if (applied.outcomeUnknown || applied.recovery) {
      // A release notification or effect remount is not a new project session.
      settleProjectResourceImport(store, instance, applied);
      result.uncertain = true;
      break;
    }
  }
  return result;
}
