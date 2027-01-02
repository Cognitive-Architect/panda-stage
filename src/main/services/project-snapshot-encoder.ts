import type { Project } from '../../domain';

type Fragment = { readonly json: string; readonly bytes: number };

/** Reuses bounded JSON fragments of one trusted immutable snapshot. Disk bytes stay canonical. */
export class ProjectSnapshotEncoder {
  private previousFields = new WeakMap<object, Fragment>();
  private previousRecords = new WeakMap<object, Fragment>();
  private static readonly maxRetainedBytes = 8 * 1024 * 1024;

  private compact = false;

  encode(project: Project): string {
    const compact = Object.hasOwn(project, 'structureFiles');
    if (compact !== this.compact) {
      this.previousFields = new WeakMap();
      this.previousRecords = new WeakMap();
      this.compact = compact;
    }
    const fields = new WeakMap<object, Fragment>();
    const records = new WeakMap<object, Fragment>();
    let retainedBytes = 0;
    const encodeValue = (value: unknown, indentation: 2 | 4): string | undefined => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      const field = indentation === 2;
      const next = field ? fields : records;
      const reusedHere = next.get(value);
      if (reusedHere) return reusedHere.json;
      const reused = (field ? this.previousFields : this.previousRecords).get(value);
      const json = reused?.json ?? (compact ? JSON.stringify(value) :
        JSON.stringify(value, null, 2).replaceAll('\n', `\n${' '.repeat(indentation)}`));
      const bytes = reused?.bytes ?? Buffer.byteLength(json);
      if (retainedBytes + bytes <= ProjectSnapshotEncoder.maxRetainedBytes) {
        next.set(value, { json, bytes });
        retainedBytes += bytes;
      }
      return json;
    };

    const rows: string[] = [];
    for (const [key, value] of Object.entries(project)) {
      const list = key === 'shots' || key === 'assets' ? project[key] : undefined;
      const json = !list ? encodeValue(value, 2) : !list.length ? '[]' : compact
        ? `[${list.map(record => encodeValue(record, 4)).join(',')}]`
        : `[\n${list.map(record => `    ${encodeValue(record, 4)}`).join(',\n')}\n  ]`;
      if (json !== undefined) rows.push(compact ? `${JSON.stringify(key)}:${json}` : `  ${JSON.stringify(key)}: ${json}`);
    }
    this.previousFields = fields;
    this.previousRecords = records;
    if (compact) return `{${rows.join(',')}}\n`;
    return `{\n${rows.join(',\n')}\n}\n`;
  }
}
