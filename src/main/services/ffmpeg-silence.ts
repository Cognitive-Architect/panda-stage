/** Parse FFmpeg silencedetect diagnostics in the input filter's clock. */
export function detectedSilences(stderr: string) {
  const seconds = (pattern: RegExp) => Array.from(stderr.matchAll(pattern), match => Number(match[1]));
  return {
    silenceStartsSeconds: seconds(/silence_start:\s*([0-9]+(?:\.[0-9]+)?)/giu),
    silenceEndsSeconds: seconds(/silence_end:\s*([0-9]+(?:\.[0-9]+)?)/giu),
  };
}

