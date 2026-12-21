export function posePixel(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  image: { width: number; height: number }, clientX: number, clientY: number) {
  const scale = Math.min(rect.width / image.width, rect.height / image.height);
  if (!(scale > 0)) return;
  const x = Math.floor((clientX - rect.left - (rect.width - image.width * scale) / 2) / scale);
  const y = Math.floor((clientY - rect.top - (rect.height - image.height * scale) / 2) / scale);
  return x >= 0 && x < image.width && y >= 0 && y < image.height ? { x, y } : undefined;
}
