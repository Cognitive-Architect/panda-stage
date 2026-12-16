import type { Project } from '../../domain';

/**
 * Reuse JSON fragments from the preceding immutable autosave snapshot. Both the
 * initial write and the replacement are still complete v1 recovery envelopes,
 * so a copied project does not depend on a previous autosave or process.
 */
export class RecoverySnapshotEncoder {
  private previous = new WeakMap<object, { json: string; size: number }>();
  private static readonly maxRetainedBytes = 8 * 1024 * 1024;

  encode(header: {
    schemaVersion: number;
    projectId: string;
    savedAtMs: number;
    baseFormalModifiedAtMs?: number;
  }, project: Project): string {
    const next = new WeakMap<object, { json: string; size: number }>();
    let retainedBytes = 0;
    const encodeValue = (value: unknown): string | undefined => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      const existing = next.get(value);
      if (existing) return existing.json;
      const reused = this.previous.get(value);
      const json = reused?.json ?? JSON.stringify(value);
      const size = reused?.size ?? Buffer.byteLength(json);
      if (retainedBytes + size <= RecoverySnapshotEncoder.maxRetainedBytes) {
        next.set(value, { json, size });
        retainedBytes += size;
      }
      return json;
    };
    const fields: string[] = [];
    for (const [key, value] of Object.entries(project)) {
      // Hashing or serializing the whole Shots array would read unchanged
      // heavy Shots again on each small autosave. Keys and order stay formal.
      const json = key === 'shots'
        ? `[${project.shots.map(shot => encodeValue(shot)).join(',')}]`
        : encodeValue(value);
      if (json !== undefined) fields.push(`${JSON.stringify(key)}:${json}`);
    }
    this.previous = next;
    return `${JSON.stringify(header).slice(0, -1)},"project":{${fields.join(',')}}}\n`;
  }
}
