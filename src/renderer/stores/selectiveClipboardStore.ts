import type {
  SelectiveLayerSnapshot,
  SelectivePasteGroup,
} from '../../domain';

type Listener = () => void;

/**
 * Session-only selective attribute clipboard for Q18 / R001.
 * Never persisted into project JSON; cleared automatically on project switch.
 */
export class SelectiveClipboardStore {
  private snapshot: SelectiveLayerSnapshot | null = null;
  private groups: readonly SelectivePasteGroup[] = ['opacity', 'visualEffects'];
  private projectInstanceId: number | null = null;
  private readonly listeners = new Set<Listener>();

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SelectiveLayerSnapshot | null => this.snapshot;

  readonly getGroups = (): readonly SelectivePasteGroup[] => this.groups;

  readonly getProjectInstanceId = (): number | null => this.projectInstanceId;

  capture(
    snapshot: SelectiveLayerSnapshot,
    groups: readonly SelectivePasteGroup[],
    projectInstanceId: number | null,
  ): void {
    this.snapshot = snapshot;
    this.groups = [...groups];
    this.projectInstanceId = projectInstanceId;
    this.emit();
  }

  clear(): void {
    if (!this.snapshot) return;
    this.snapshot = null;
    this.projectInstanceId = null;
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const selectiveClipboardStore = new SelectiveClipboardStore();
