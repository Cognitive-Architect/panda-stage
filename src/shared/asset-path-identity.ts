/** Windows catalogue aliases (both separators, case, repeated separators and trailing dots/spaces).
 * Not a filesystem authorization: Main still validates the actual path before any I/O. */
export function assetPathIdentity(relativePath: string): string | undefined {
  const parts: string[] = [];
  for (const raw of relativePath.replaceAll('\\', '/').split('/')) {
    const segment = raw.trimEnd();
    if (!segment || segment === '.') continue;
    if (segment === '..') { if (!parts.length) return undefined; parts.pop(); continue; }
    const normalized = segment.replace(/[. ]+$/u, '').toLowerCase();
    if (!normalized) return undefined;
    parts.push(normalized);
  }
  return parts.join('/');
}

/** Recheck attempted files and every catalogue alias of those physical destinations,
 * not unrelated references with the same content at a different path. */
export function affectedAssetPathIds(assets: readonly { id: string; relativePath: string }[], selected: readonly string[]): string[] {
  const ids = new Set(selected);
  const paths = new Set(assets.filter(row => ids.has(row.id)).flatMap(row => {
    const path = assetPathIdentity(row.relativePath);
    return path ? [path] : [];
  }));
  return assets.filter(row => ids.has(row.id) || paths.has(assetPathIdentity(row.relativePath) ?? '')).map(row => row.id);
}
