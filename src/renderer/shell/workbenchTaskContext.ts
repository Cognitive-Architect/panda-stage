import { stagePickEditingScope, type Project } from '../../domain';
import { RecoveryEditingContextSchema, type RecoveryEditingContext } from '../../shared/recovery-api';
import { z } from 'zod';
import { editorProjectStore, type EditorProjectStore } from '../stores/EditorProjectStore';
import { shotStore, type ShotStore } from '../stores/shotStore';
import { selectionStore, isTimelineTimeItemValidInShot, timelineTimeSelectionKey, type LayerSelectionStore } from '../stores/selectionStore';
import { canvasViewportStore, type CanvasViewportStore } from '../stores/canvasViewportStore';
import { timelineUiStore, type TimelineUiStore } from '../features/timeline/timelineUiStore';

interface ContextOwners {
  editor: EditorProjectStore;
  shots: ShotStore;
  selection: LayerSelectionStore;
  timeline: TimelineUiStore;
  viewport: CanvasViewportStore;
}

export function focusWorkbenchAudioTimeline() { timelineUiStore.setExpanded(true); }

const owners: ContextOwners = {
  editor: editorProjectStore, shots: shotStore, selection: selectionStore,
  timeline: timelineUiStore, viewport: canvasViewportStore,
};

/** Park a read-only return address, not a second active selection or Project. */
export function captureWorkbenchStagingContext({ editor, shots, selection, timeline, viewport }: ContextOwners = owners) {
  const snapshot = editor.getEditingSnapshot();
  const shotId = shots.getCurrentShotId();
  if (!snapshot || !shotId) return null;
  const instance = editor.getProjectInstanceId();
  const scopeKey = stagePickEditingScope(snapshot.project, shotId).key;
  let primary = selection.getSelectedLayerId();
  const scopeBound = selection.isLayerSelectionScopeBound();
  let anchor = selection.getSelectionAnchorLayerId();
  let layers = selection.getSelectedLayerIds().slice();
  let timeItems = selection.getSelectedTimeItems().slice();
  const timeAnchor = selection.getTimeSelectionAnchorId();
  const time = timeline.getSnapshot();
  const view = viewport.getSnapshot();
  let focusedTrackLayerId = time.focusedTrackLayerId;
  let valid = true;
  function currentShot() {
    const current = editor.getEditingSnapshot();
    const shot = current?.project.shots.find(row => row.id === shotId);
    return current && shot && editor.getProjectInstanceId() === instance &&
      shots.getCurrentShotId() === shotId && stagePickEditingScope(current.project, shot.id).key === scopeKey ? shot : null;
  }
  const invalidate = () => {
    const shot = currentShot();
    if (!shot) { valid = false; return; }
    const removed = layers.filter(id => !shot.layers.some(layer => layer.id === id));
    if (removed.length) {
      layers = layers.filter(id => !removed.includes(id));
      if (primary && !layers.includes(primary)) primary = layers.at(-1) ?? null;
      timeItems = timeItems.filter(item => !('layerId' in item && item.layerId && removed.includes(item.layerId)));
    }
    if (anchor && (shot.backgroundLayerId === anchor || !shot.layers.some(layer => layer.id === anchor))) anchor = null;
    if (focusedTrackLayerId && !shot.layers.some(layer => layer.id === focusedTrackLayerId)) focusedTrackLayerId = null;
    timeItems = timeItems.filter(item => isTimelineTimeItemValidInShot(shot, item));
  };
  const unsubscribeEditor = editor.subscribe(invalidate);
  const unsubscribeShot = shots.subscribe(invalidate);
  function dispose() {
    unsubscribeEditor();
    unsubscribeShot();
    valid = false;
  }
  return {
    dispose,
    restore() {
      if (valid) invalidate();
      const shot = valid ? currentShot() : null;
      dispose();
      if (!shot) return false;
      if (primary && (selection.getSelectedLayerId() !== primary ||
        layers.join() !== selection.getSelectedLayerIds().join() || anchor !== selection.getSelectionAnchorLayerId() ||
        scopeBound !== selection.isLayerSelectionScopeBound())) {
        selection.restoreLayerSelection(layers, primary, anchor, scopeBound);
      }
      if (!primary) selection.clear();
      selection.selectTimeItems(timeItems, {
        anchorId: timeItems.some(item => timelineTimeSelectionKey(item) === timeAnchor) ? timeAnchor : null,
      });
      timeline.seek(time.currentTimeMs, shot.durationMs);
      timeline.setZoom(time.zoom, time.scrollPx);
      timeline.setExpanded(time.expanded);
      timeline.setTrackFilter(time.trackFilter);
      timeline.setTrackSearchQuery(time.trackSearchQuery);
      timeline.setFocusedTrackLayerId(shot.layers.some(layer => layer.id === focusedTrackLayerId) ? focusedTrackLayerId : null);
      if (viewport.getSnapshot().mode !== view.mode) viewport.setMode(view.mode);
      viewport.navigate(view.navigation.zoom, view.navigation.pan);
      return true;
    },
  };
}

/** Serialize only a return address in the existing recovery envelope. */
export function captureRecoveryEditingContext(project: Project, { shots, selection, timeline }: ContextOwners = owners): RecoveryEditingContext | undefined {
  const shotId = shots.getCurrentShotId();
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) return undefined;
  const scopeKey = stagePickEditingScope(project, shot.id).key;
  const selectedLayerIds = selection.getSelectedLayerIds().filter(id => shot.layers.some(layer => layer.id === id));
  if (scopeKey.length > 65536 || selectedLayerIds.length > 1000) return undefined;
  const selectedTimeItems = selection.getSelectedTimeItems()
    .filter(item => item.kind !== 'character-source-key' && isTimelineTimeItemValidInShot(shot, item));
  const context = RecoveryEditingContextSchema.safeParse({
    shotId: shot.id, scopeKey, timeMs: timeline.getSnapshot().currentTimeMs,
    selectedLayerIds, primaryLayerId: selection.getSelectedLayerId(),
    anchorLayerId: selection.getSelectionAnchorLayerId(),
    selectedTimeItems, timeAnchorId: selection.getTimeSelectionAnchorId(),
  });
  return context.success ? context.data : undefined;
}

/** Restore the matching shot/time; never apply an old selection to another Take. */
export function restoreRecoveryEditingContext(project: Project, context: RecoveryEditingContext, { shots, selection, timeline }: ContextOwners = owners): void {
  const shot = project.shots.find(row => row.id === context.shotId);
  if (!shot) { selection.clear(); return; }
  shots.select(shot.id);
  timeline.seek(context.timeMs, shot.durationMs);
  const matches = stagePickEditingScope(project, shot.id).key === context.scopeKey;
  const valid = matches ? context.selectedLayerIds.filter(id => id !== shot.backgroundLayerId && shot.layers.some(layer => layer.id === id)) : [];
  const primary = context.primaryLayerId && valid.includes(context.primaryLayerId) ? context.primaryLayerId : valid.at(-1);
  selection.clear();
  const anchor = context.anchorLayerId && valid.includes(context.anchorLayerId) ? context.anchorLayerId : primary;
  if (primary) selection.restoreLayerSelection(valid, primary, anchor ?? null, true);
  const timeItems = matches ? (context.selectedTimeItems ?? []).filter(item => isTimelineTimeItemValidInShot(shot, item)) : [];
  selection.selectTimeItems(timeItems, {
    anchorId: timeItems.some(item => timelineTimeSelectionKey(item) === context.timeAnchorId) ? context.timeAnchorId ?? null : null,
  });
}

// Same renderer preference owner and storage pattern as workbench layout.
// A local return address is not a saved Project, a recovery draft, or a task.
const RETURN_ADDRESS_KEY = 'panda-stage:workbench-return-address-v1';
// Local navigation belongs to this workstation, never to the shared Project
// or its recovery envelope. An invalid view must not discard a valid playhead.
const LocalViewSchema = z.strictObject({
  focusedTrackLayerId: z.uuid().nullable(),
  zoom: z.number().positive(), scrollPx: z.number().nonnegative(), expanded: z.boolean(),
  viewMode: z.enum(['dopesheet', 'graph']),
  mode: z.enum(['fit', 'actual']), canvasZoom: z.number().min(0.125).max(16),
  pan: z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
});
const ReturnAddressSchema = z.strictObject({
  projectRoot: z.string().min(1).max(32767), projectId: z.uuid(),
  savedAtMs: z.number().int().nonnegative(), context: RecoveryEditingContextSchema,
  view: LocalViewSchema.optional().catch(undefined),
});
type ReturnAddress = z.infer<typeof ReturnAddressSchema>;
type ReturnAddressStorage = Pick<Storage, 'getItem' | 'setItem'>;

function readReturnAddresses(storage: ReturnAddressStorage): ReturnAddress[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(RETURN_ADDRESS_KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, 12).flatMap(value => {
      const record = ReturnAddressSchema.safeParse(value);
      return record.success ? [record.data] : [];
    });
  } catch { return []; }
}

/** Use the previous local navigation only when it still names the exact
 * recovered Take/occurrence scope. A copied Project at another root is distinct. */
export function latestRecoveryReturnAddress(projectRoot: string, project: Project, recoverySavedAtMs: number,
  storage: ReturnAddressStorage): RecoveryEditingContext | undefined {
  const record = readReturnAddresses(storage).find(row => row.projectRoot === projectRoot && row.projectId === project.id);
  const context = record?.context;
  if (!record || record.savedAtMs < recoverySavedAtMs || !context?.shotId ||
      !project.shots.some(shot => shot.id === context.shotId) ||
      stagePickEditingScope(project, context.shotId).key !== context.scopeKey) return undefined;
  return context;
}

/** Observe existing UI owners, coalesce scrubbing, and flush the last captured
 * value on close/switch. Never reevaluate an old address against a new project. */
export function bindWorkbenchReturnAddresses(storage: ReturnAddressStorage, contextOwners: ContextOwners = owners) {
  const { editor, shots, selection, timeline, viewport } = contextOwners;
  let instance: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: ReturnAddress | undefined;
  let lastSignature = '';
  let restoring = false;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    const record = pending;
    pending = undefined;
    try {
      const rest = readReturnAddresses(storage).filter(row => row.projectRoot !== record.projectRoot || row.projectId !== record.projectId);
      storage.setItem(RETURN_ADDRESS_KEY, JSON.stringify([record, ...rest].slice(0, 12)));
    } catch { /* Local preferences may be unavailable. Project remains editable. */ }
  };
  const changed = () => {
    const snapshot = editor.getSnapshot();
    if (restoring || !snapshot || instance === null || editor.getProjectInstanceId() !== instance) return;
    const context = captureRecoveryEditingContext(snapshot.project, contextOwners);
    if (!context) return;
    const { focusedTrackLayerId, zoom, scrollPx, expanded, viewMode } = timeline.getSnapshot();
    const { mode, navigation } = viewport.getSnapshot();
    const view = { focusedTrackLayerId, zoom, scrollPx, expanded, viewMode, mode,
      canvasZoom: navigation.zoom, pan: navigation.pan };
    const signature = JSON.stringify([context, view]);
    if (signature === lastSignature) return;
    lastSignature = signature;
    pending = { projectRoot: snapshot.projectRoot, projectId: snapshot.project.id, savedAtMs: Date.now(), context, view };
    // One scheduled write at most per interval, even during continuous playback.
    if (timer === undefined) timer = setTimeout(flush, 750);
  };
  const reconcile = (alreadyOpen = false) => {
    const next = editor.getProjectInstanceId();
    if (instance === next) { changed(); return; }
    flush();
    instance = next;
    lastSignature = '';
    const snapshot = editor.getSnapshot();
    if (!snapshot || next === null) return;
    const record = readReturnAddresses(storage).find(row => row.projectRoot === snapshot.projectRoot && row.projectId === snapshot.project.id);
    restoring = true;
    try {
      if (record) restoreRecoveryEditingContext(snapshot.project, record.context, contextOwners);
      const shot = record && snapshot.project.shots.find(row => row.id === record.context.shotId);
      if (record?.view && shot && stagePickEditingScope(snapshot.project, shot.id).key === record.context.scopeKey) {
        const { view } = record;
        timeline.setZoom(view.zoom, view.scrollPx);
        timeline.setExpanded(view.expanded);
        timeline.setViewMode(view.viewMode);
        timeline.setFocusedTrackLayerId(shot.layers.some(l => l.id === view.focusedTrackLayerId) ? view.focusedTrackLayerId : null);
        if (viewport.getSnapshot().mode !== view.mode) viewport.setMode(view.mode);
        viewport.navigate(view.canvasZoom, view.pan);
      } else if (!alreadyOpen) {
        // These stores outlive a Project. Do not checkpoint the last editor's
        // zoom and pan under a new root, even across an intervening close.
        viewport.reset();
        timeline.resetProjectView();
      }
    } finally { restoring = false; }
    changed();
  };
  let previousViewport = viewport.getSnapshot();
  const unsubscribe = [editor.subscribe(reconcile), shots.subscribe(changed), selection.subscribe(changed), timeline.subscribe(changed),
    viewport.subscribe(() => {
      const next = viewport.getSnapshot();
      if (next.mode === previousViewport.mode && next.navigation === previousViewport.navigation) return;
      previousViewport = next;
      changed();
    })];
  reconcile(true);
  return { flush, dispose() { unsubscribe.forEach(off => off()); flush(); } };
}

/** Browser adapter for the existing preference owner. Keep storage and
 * window lifecycle details out of the composition shell. */
export function latestBrowserRecoveryReturnAddress(projectRoot: string, project: Project, recoverySavedAtMs: number) {
  try { return latestRecoveryReturnAddress(projectRoot, project, recoverySavedAtMs, window.localStorage); }
  catch { return undefined; }
}

export function bindBrowserWorkbenchReturnAddresses(contextOwners: ContextOwners = owners) {
  try {
    const addresses = bindWorkbenchReturnAddresses(window.localStorage, contextOwners);
    // Flush the last navigation on clean window close, without waiting for
    // the debounce. Abrupt process loss retains the last bounded checkpoint.
    window.addEventListener('pagehide', addresses.flush);
    return () => {
      window.removeEventListener('pagehide', addresses.flush);
      addresses.dispose();
    };
  } catch { return undefined; }
}
