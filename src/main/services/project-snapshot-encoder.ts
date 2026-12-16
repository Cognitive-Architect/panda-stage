import type { Project } from '../../domain';

type Fragment = { readonly json: string; readonly bytes: number };

/** Reuses bounded JSON fragments of one trusted immutable snapshot. Disk bytes stay canonical. */
export class ProjectSnapshotEncoder {
  private previousFields = new WeakMap<object, Fragment>();
  private previousShots = new WeakMap<object, Fragment>();
  private static readonly maxRetainedBytes = 8 * 1024 * 1024;

  encode(project: Project): string {
    const fields = new WeakMap<object, Fragment>();
    const shots = new WeakMap<object, Fragment>();
    let retainedBytes = 0;
    const encodeValue = (value: unknown, indentation: 2 | 4): string | undefined => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      const field = indentation === 2;
      const next = field ? fields : shots;
      const reusedHere = next.get(value);
      if (reusedHere) return reusedHere.json;
      const reused = (field ? this.previousFields : this.previousShots).get(value);
      const json = reused?.json ?? JSON.stringify(value, null, 2).replaceAll('\n', `\n${' '.repeat(indentation)}`);
      const bytes = reused?.bytes ?? Buffer.byteLength(json);
      if (retainedBytes + bytes <= ProjectSnapshotEncoder.maxRetainedBytes) {
        next.set(value, { json, bytes });
        retainedBytes += bytes;
      }
      return json;
    };

    const rows: string[] = [];
    for (const [key, value] of Object.entries(project)) {
      const json = key === 'shots'
        ? project.shots.length === 0
          ? '[]'
          : `[\n${project.shots.map(shot => `    ${encodeValue(shot, 4)}`).join(',\n')}\n  ]`
        : encodeValue(value, 2);
      if (json !== undefined) rows.push(`  ${JSON.stringify(key)}: ${json}`);
    }
    this.previousFields = fields;
    this.previousShots = shots;
    return `{\n${rows.join(',\n')}\n}\n`;
  }
}
