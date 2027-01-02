import { ProjectCommand } from './commands/ProjectCommand';
import { ProjectSchema, tryParseProjectEdit, type Project } from '../domain/models/project';
import { sameSerializedValue } from '../shared/json-value-equality';
import type {
  ExecuteHistoryOptions,
  HistoryCoalescing,
  HistoryCommand,
} from './HistoryCommand';

interface HistoryEntry {
  readonly automated?: boolean;
  readonly automationId?: string;
  readonly command: HistoryCommand;
  readonly coalescing?: HistoryCoalescing;
}

export interface HistorySnapshot {
  readonly undoCount: number;
  readonly redoCount: number;
  readonly nextUndoLabel: string | null;
  readonly nextRedoLabel: string | null;
}

type Listener = () => void;

export class HistoryStore {
  private readonly undoStack: HistoryEntry[] = [];
  private readonly redoStack: HistoryEntry[] = [];
  private readonly listeners = new Set<Listener>();
  private snapshot: HistorySnapshot = {
    undoCount: 0,
    redoCount: 0,
    nextUndoLabel: null,
    nextRedoLabel: null,
  };

  constructor(readonly maxDepth = 50) {
    if (!Number.isInteger(maxDepth) || maxDepth < 20) {
      throw new Error('History depth must be an integer of at least 20.');
    }
  }

  readonly getSnapshot = (): HistorySnapshot => this.snapshot;

  private automation?: { id: string; approved?: Project; check: (before: Project, after: Project) => void };
  private correctable?: HistoryEntry;
  private comparing = false;

  /** Only a director history turn or a correction opens a protected comparison.
   * Ordinary script Undo is an explicit editing operation, not UI browsing. */
  protectsRedo(): boolean { return this.comparing && this.redoStack.length > 0; }

  // Synchronous dispatch only. No origin flag survives into a later UI turn.
  beginAutomation(id: string, check: (before: Project, after: Project) => void): () => void {
    const previous = this.automation;
    this.automation = { id, check };
    return () => { this.automation = previous; };
  }

  checkPendingEdit(before: Project, after: Project): void {
    if (!this.automation) return;
    this.automation.check(before, after);
    this.automation.approved = after;
  }

  preservesDraft(project: Project): boolean { return this.automation?.approved === project; }

  canCorrect(id: string): boolean {
    return this.correctable?.automationId === id && this.correctable === this.undoStack.at(-1);
  }

  origin(direction: 'undo' | 'redo'): string {
    const entry = (direction === 'undo' ? this.undoStack : this.redoStack).at(-1);
    return entry?.automated ? '自动化' : '导演';
  }

  private transition?: 'edit' | 'undo' | 'redo';

  /** Only an adjacent, already-applied formal history step can accompany a
   * shot delta. Never transport callbacks or infer actions from equal content. */
  describeTransition(before: Project, after: Project) {
    const action = this.transition;
    if (!action) return;
    const command = (action === 'undo' ? this.redoStack : this.undoStack).at(-1)?.command;
    if (!(command instanceof ProjectCommand) || command.label.length > 1024 ||
        command.before !== (action === 'undo' ? after : before) ||
        command.after !== (action === 'undo' ? before : after)) return;
    const automated = this.origin(action === 'undo' ? 'redo' : 'undo') === '自动化';
    return { action, label: command.label, automated };
  }

  /** Validate the actual edge before moving the retained history cursor. */
  replayAccepted(action: 'undo' | 'redo', before: Project, after: Project): boolean {
    const command = (action === 'undo' ? this.undoStack : this.redoStack).at(-1)?.command;
    if (!(command instanceof ProjectCommand) ||
        !sameSerializedValue(before, action === 'undo' ? command.after : command.before) ||
        !sameSerializedValue(after, action === 'undo' ? command.before : command.after)) return false;
    return action === 'undo' ? this.undo() : this.redo();
  }

  /** Read a potential Undo result without replaying any command or selection effects. */
  projectBeforeUndo(depth: number): ProjectCommand['before'] | undefined {
    if (!Number.isInteger(depth) || depth < 1) return;
    const command = this.undoStack.at(-depth)?.command;
    return command instanceof ProjectCommand ? command.before : undefined;
  }

  projectAfterRedo(): Project | undefined {
    const command = this.redoStack.at(-1)?.command;
    return command instanceof ProjectCommand ? command.after : undefined;
  }

  /** For pre-upgrade drafts and renderer handoff. Capture data, never command callbacks or another project file. */
  trialHistory(project: Project, saved?: Project): string | undefined {
    const collect = (stack: HistoryEntry[], undo: boolean) => {
      const steps: string[] = [];
      let current = project;
      let budget = 8 * 1024 * 1024 - 64;
      for (const { command, automated } of [...stack].reverse()) {
        if (!(command instanceof ProjectCommand) ||
            !sameSerializedValue(current, undo ? command.after : command.before)) break;
        const next = undo ? command.before : command.after;
        const changed = Object.keys(ProjectSchema.shape).filter(key =>
          !sameSerializedValue(current[key as keyof Project], next[key as keyof Project]));
        // Large sequences usually change one item, not the whole array. Preserve
        // its exact order and unaffected siblings without serializing them again.
        const values = changed.map(key => {
          // Renames may touch a graphic larger than the entire history budget.
          // Pin the ordered identities and preimage; never drop a simultaneous
          // structural edit to make the step fit.
          if (key === 'animations' && current.animations.length === next.animations.length) {
            const names: [number, string, string, string][] = [];
            const namesOnly = current.animations.every((animation, index) => {
              const target = next.animations[index]!;
              if (animation === target) return true;
              if (!sameSerializedValue({ ...animation, name: target.name }, target)) return false;
              if (animation.name !== target.name) names.push([index, animation.id, animation.name, target.name]);
              return true;
            });
            if (namesOnly) return [key, 'names', names];
          }
          const from = current[key as keyof Project], to = next[key as keyof Project];
          if (!Array.isArray(from) || !Array.isArray(to)) return to === undefined ? [key] : [key, to];
          let first = 0, last = 0;
          while (first < Math.min(from.length, to.length) && sameSerializedValue(from[first], to[first])) first++;
          while (last < Math.min(from.length, to.length) - first &&
            sameSerializedValue(from[from.length - last - 1], to[to.length - last - 1])) last++;
          return [key, first, from.length - first - last, to.slice(first, to.length - last)];
        });
        let step = JSON.stringify({ label: command.label, automated, values });
        // A first change to a large animation can exceed the whole history
        // budget. Trial recovery is already pinned to the exact source version:
        // refer to unchanged baseline fields rather than copying their bytes.
        if (step.length + 1 > budget && saved && saved.id === project.id && saved.createdAt === project.createdAt) {
          const compact = values.map((value, i) => {
            const key = changed[i] as keyof Project;
            return sameSerializedValue(next[key], saved[key]) ? [key, 'saved', true] : value;
          });
          step = JSON.stringify({ label: command.label, automated, values: compact });
        }
        budget -= step.length + 1;
        if (budget < 0) break;
        steps.push(step);
        current = next;
      }
      return steps;
    };
    const undo = collect(this.undoStack, true), redo = collect(this.redoStack, false);
    const retained = (steps: string[]) => steps.reduce((size, step) => size + step.length + 1, 0);
    let size = retained(undo) + retained(redo);
    const limit = 8 * 1024 * 1024 - 64;
    // Retain nearest Undo/Redo first where both fit. The budget is shared so a
    // larger single edit does not lose Undo merely because Redo has no entries.
    while (size > limit && (undo.length || redo.length)) {
      const from = undo.length > redo.length ? undo : redo;
      size -= from.pop()!.length + 1;
    }
    return undo.length || redo.length ? '{"undo":[' + undo.join(',') + '],"redo":[' + redo.join(',') + ']}' : undefined;
  }

  restoreTrial(project: Project, encoded: string, apply: (next: Project) => void, saved?: Project): void {
    if (this.undoStack.length || this.redoStack.length || encoded.length > 8 * 1024 * 1024) return;
    try {
      const parsed = JSON.parse(encoded);
      const decode = (steps: unknown[], undo: boolean) => {
        if (!Array.isArray(steps) || steps.length > this.maxDepth) throw Error();
        let current = project;
        return steps.map(step => {
          if (!step || typeof step !== 'object' || !('label' in step) || !('values' in step) ||
              typeof step.label !== 'string' || !Array.isArray(step.values)) throw Error();
          const draft = { ...current };
          for (const value of step.values) {
            if (!Array.isArray(value) || ![1, 2, 3, 4].includes(value.length) || typeof value[0] !== 'string' ||
                !Object.hasOwn(ProjectSchema.shape, value[0])) throw Error();
            if (value.length === 1) delete draft[value[0] as keyof Project];
            else if (value.length === 3 && value[0] === 'animations' && value[1] === 'names') {
              if (!Array.isArray(value[2]) || !value[2].length) throw Error();
              const animations = draft.animations.slice();
              let last = -1;
              for (const rename of value[2]) {
                if (!Array.isArray(rename) || rename.length !== 4) throw Error();
                const [index, id, from, to] = rename;
                if (!Number.isInteger(index) || index <= last || index >= animations.length ||
                    typeof to !== 'string' || from === to) throw Error();
                const animation = animations[index]!;
                if (animation.id !== id || animation.name !== from) throw Error();
                animations[index] = { ...animation, name: to };
                last = index;
              }
              draft.animations = animations;
            } else if (value.length === 3) {
              if (value[1] !== 'saved' || value[2] !== true || !saved ||
                  saved.id !== project.id || saved.createdAt !== project.createdAt) throw Error();
              const key = value[0] as keyof Project;
              if (saved[key] === undefined) delete draft[key];
              else Object.assign(draft, { [key]: saved[key] });
            } else if (value.length === 4) {
              const array = draft[value[0] as keyof Project];
              const [, start, count, replacement] = value;
              if (!Array.isArray(array) || !Number.isInteger(start) || start < 0 || start > array.length ||
                  !Number.isInteger(count) || count < 0 || count > array.length - start || !Array.isArray(replacement)) throw Error();
              Object.assign(draft, { [value[0]]: [...array.slice(0, start), ...replacement, ...array.slice(start + count)] });
            } else Object.assign(draft, { [value[0]]: value[1] });
          }
          const next = tryParseProjectEdit(current, draft) ?? ProjectSchema.parse(draft);
          if (next.id !== project.id || next.createdAt !== project.createdAt) throw Error();
          const command = new ProjectCommand(step.label, undo ? next : current, undo ? current : next, apply);
          current = next;
          return { command, automated: 'automated' in step && step.automated === true };
        }).reverse();
      };
      const undo = decode(parsed.undo, true), redo = decode(parsed.redo, false);
      this.undoStack.push(...undo);
      this.redoStack.push(...redo);
      // Restored histories do not have a trustworthy live turn origin.
      this.comparing = redo.length > 0;
      this.emit();
    } catch { /* Invalid history must not prevent recovery of the validated trial. */ }
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  execute(
    command: HistoryCommand,
    options: ExecuteHistoryOptions = {},
  ): void {
    command.redo();
    this.pushExecuted(command, options);
  }

  /** Records a command whose first application was committed atomically elsewhere. */
  recordApplied(
    command: HistoryCommand,
    options: ExecuteHistoryOptions = {},
  ): void {
    this.pushExecuted(command, options);
  }

  private pushExecuted(
    command: HistoryCommand,
    options: ExecuteHistoryOptions,
  ): void {
    const previous = this.undoStack.at(-1);
    const merged =
      previous && !previous.automated && !this.automation &&
      options.coalescing &&
      this.sameGesture(previous.coalescing, options.coalescing)
        ? previous.command.mergeWith?.(command) ?? null
        : null;
    if (merged) {
      this.undoStack[this.undoStack.length - 1] = {
        command: merged,
        coalescing: options.coalescing,
      };
    } else {
      this.undoStack.push({
        ...(this.automation && { automated: true, automationId: this.automation.id }),
        command,
        coalescing: options.coalescing,
      });
      if (this.undoStack.length > this.maxDepth) {
        this.undoStack.splice(0, this.undoStack.length - this.maxDepth);
      }
    }
    this.redoStack.length = 0;
    this.comparing = false;
    this.correctable = this.automation ? this.undoStack.at(-1) : undefined;
    this.transition = 'edit';
    this.emit();
  }

  undo(protectRedo = false): boolean {
    const entry = this.undoStack.at(-1);
    if (!entry) return false;
    entry.command.undo();
    this.undoStack.pop();
    this.redoStack.push(entry);
    this.comparing ||= protectRedo;
    this.correctable = undefined;
    this.transition = 'undo';
    this.emit();
    return true;
  }

  redo(): boolean {
    const entry = this.redoStack.at(-1);
    if (!entry) return false;
    entry.command.redo();
    this.redoStack.pop();
    if (!this.redoStack.length) this.comparing = false;
    this.undoStack.push(entry);
    this.transition = 'redo';
    this.emit();
    return true;
  }

  clear(): void {
    if (this.undoStack.length === 0 && this.redoStack.length === 0) {
      return;
    }
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.comparing = false;
    this.correctable = undefined;
    this.transition = undefined;
    this.emit();
  }

  private sameGesture(
    left: HistoryCoalescing | undefined,
    right: HistoryCoalescing,
  ): boolean {
    return (
      left?.key === right.key && left.gestureId === right.gestureId
    );
  }

  private emit(): void {
    this.snapshot = {
      undoCount: this.undoStack.length,
      redoCount: this.redoStack.length,
      nextUndoLabel: this.undoStack.at(-1)?.command.label ?? null,
      nextRedoLabel: this.redoStack.at(-1)?.command.label ?? null,
    };
    for (const listener of this.listeners) listener();
  }
}
