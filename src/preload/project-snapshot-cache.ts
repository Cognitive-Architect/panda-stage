const DEFAULT_MAX_SNAPSHOT_JSON_BYTES = 16 * 1024 * 1024;

function isPlainJsonTree(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null) return true;
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') return true;
  if (kind === 'number') return Number.isFinite(value);
  if (kind !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isPlainJsonTree(value[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const child = record[key];
    if (child === undefined) return false;
    if (!isPlainJsonTree(child, depth + 1)) return false;
  }
  return true;
}

/**
 * Sandboxed preload validator cache for repeated immutable Project snapshots.
 * Never skips validation on modified or non-plain payloads: exact JSON equality
 * against a previously schema-validated payload is required to reuse the cloned output.
 */
export class ProjectSnapshotValidatorCache<T> {
  private last?: { readonly json: string; readonly parsed: T };

  constructor(
    private readonly parser: (raw: unknown) => T,
    private readonly maxJsonBytes = DEFAULT_MAX_SNAPSHOT_JSON_BYTES,
  ) {}

  parse(raw: unknown): T {
    let key: string | undefined;
    if (raw !== null && typeof raw === 'object' && isPlainJsonTree(raw)) {
      try {
        const serialized = JSON.stringify(raw);
        if (serialized.length <= this.maxJsonBytes) {
          key = serialized;
        }
      } catch {
        key = undefined;
      }
    }
    if (key !== undefined && this.last && this.last.json === key) {
      return structuredClone(this.last.parsed);
    }
    const validated = this.parser(raw);
    if (key !== undefined) {
      this.last = { json: key, parsed: structuredClone(validated) };
    }
    return validated;
  }

  clear(): void {
    this.last = undefined;
  }
}
