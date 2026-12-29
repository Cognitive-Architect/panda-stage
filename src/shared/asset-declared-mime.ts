export function declaredMimeTypeForAssetPath(
  filePath: string,
): string | null {
  const normalized = filePath.trim().toLowerCase();
  if (normalized.endsWith('.png')) return 'image/png';
  if (
    normalized.endsWith('.jpg') ||
    normalized.endsWith('.jpeg')
  ) {
    return 'image/jpeg';
  }
  if (normalized.endsWith('.webp')) return 'image/webp';
  if (normalized.endsWith('.svg')) return 'image/svg+xml';
  if (normalized.endsWith('.mp3')) return 'audio/mpeg';
  if (normalized.endsWith('.wav')) return 'audio/wav';
  if (normalized.endsWith('.mp4') || normalized.endsWith('.mov')) return 'video/mp4';
  if (normalized.endsWith('.webm')) return 'video/webm';
  if (normalized.endsWith('.gif')) return 'image/gif';
  return null;
}
