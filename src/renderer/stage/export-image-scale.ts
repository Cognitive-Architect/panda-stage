/** Chromium can downsample from a previously decoded smaller image. A blob
 * fragment gives each reduction level its own image identity while retaining
 * the same frozen bytes and the stage's existing bounded image cache. */
export function exportImageSource(url: string, scale: number): string {
  if (!(scale > 0 && scale < 0.5) || !url.startsWith('blob:') || url.includes('#')) return url;
  return url + '#mip-' + Math.floor(-Math.log2(scale));
}
