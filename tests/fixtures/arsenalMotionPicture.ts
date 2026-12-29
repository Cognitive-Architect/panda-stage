/** 12 fps. One second each: walk right, background left, push in, hard cut. */
export function motionPicture(frame: number) {
  const width = 96, height = 64;
  const data = new Uint8Array(width * height * 4);
  const step = Math.min(frame, 11);
  const pan = Math.max(0, Math.min(frame - 11, 12)) * 3;
  const scale = 1.04 ** Math.max(0, frame - 23);
  for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) {
    const x = Math.round((col - 47.5) / scale + 47.5);
    const y = Math.round((row - 31.5) / scale + 31.5);
    const u = x - 14 - 3 * step, v = y - 22;
    const dot = Math.floor((x + pan) / 7) + Math.floor(y / 9);
    let colour = dot % 3 === 0 ? [98, 72, 88] : dot % 3 === 1 ? [217, 193, 159] : [119, 154, 190];
    if (u * u + v * v < 36) colour = [251, 198, 68];
    if (Math.abs(u) < 7 && v > 5 && v < 20) colour = [197, 37, 14];
    if (v >= 20 && v <= 31 && Math.abs(Math.abs(u) - 4) < 2) colour = [20, 31, 54];
    if (frame >= 36) colour = [8, 198, 15];
    data.set([...colour, 255], (row * width + col) * 4);
  }
  return { data, width, height };
}
