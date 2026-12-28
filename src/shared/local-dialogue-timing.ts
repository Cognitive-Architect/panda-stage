import { z } from 'zod';
import { AssetDialogueSilenceRequestSchema } from './asset-preview-audio-api';
import { DialogueSilenceIntervalsSchema } from './dialogue-silence';

export const LocalDialogueRequestSchema = z.discriminatedUnion('kind', [
  AssetDialogueSilenceRequestSchema.omit({ purpose: true }).extend({
    kind: z.literal('recognize'), requestId: z.uuid(), projectId: z.uuid(), instanceId: z.int().nonnegative(),
    revision: z.int().nonnegative(), shotId: z.uuid(), recordingEpisodeStartMs: z.int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal('cancel'), requestId: z.uuid() }),
]);
export const LocalDialogueResponseSchema = z.union([
  z.strictObject({ status: z.enum(['cancelled', 'busy', 'unavailable', 'failed', 'recording-changed', 'unsupported-window-or-format']) }),
  z.strictObject({
    status: z.literal('recognized'), engine: z.literal('sherpa-onnx'), version: z.string().min(1).max(64),
    modelRelease: z.literal('sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03'), modelSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    aligned: z.array(z.strictObject({ text: z.string().min(2).max(300),
      startMs: z.int().nonnegative(), endMs: z.int().positive() })).min(1).max(8).optional(),
    text: z.string().max(4000), pauses: DialogueSilenceIntervalsSchema,
    tokenStarts: z.array(z.strictObject({ token: z.string().max(128), startMs: z.int().nonnegative() })).max(2000),
  }),
]);
export type LocalDialogueResponse = z.infer<typeof LocalDialogueResponseSchema>;
export type LocalDialogueResult = Extract<LocalDialogueResponse, { status: 'recognized' }>;
export const localDialogueFailure = {
  unavailable: '本机未安装已核验的识别模型，可粘贴 SRT 或手工校对。',
  busy: '正在识别另一段录音，请稍后重试。',
  failed: '识别未完成，可粘贴 SRT 或手工校对。',
  'unsupported-window-or-format': '本机识别支持 64 MiB 以内的 WAV 和 30 秒以内的镜头，可手工校对。',
  'recording-changed': '录音或工程已变化，请重新选择。',
  cancelled: '已取消本机识别。',
};
type Timing = Pick<LocalDialogueResult, 'text' | 'tokenStarts' | 'pauses'>;

// Byte order from sherpa-onnx scripts/bbpe/generate_bbpe_table.py (Apache-2.0).
const alphabet = ([[256, 287], [32, 126], [288, 305], [308, 318], [321, 328],
  [330, 382], [384, 422]] as const).flatMap(([a, b]) =>
    Array.from({ length: b - a + 1 }, (_, i) => String.fromCharCode(a + i)));

/** Only whole phrases ending at a measured pause. Token starts are never
 * interpreted as word ends. Uncertain windows stay available for listening. */
export function localDialogueCues({ text, tokenStarts, pauses }: Timing, from: number, to: number) {
  const cues: { text: string; startMs: number; endMs: number }[] = [];
  if (!text || !tokenStarts.length || !pauses.length) return cues;
  // Zipformer may emit several byte-BPE pieces per character. Verify the
  // assembled pieces against the engine's own decoded text.
  const grouped: Timing['tokenStarts'] = [];
  const encoded = tokenStarts[0]!.token.startsWith('▁');
  for (const { token, startMs } of tokenStarts) {
    if (!token || startMs < from || startMs >= to) return [];
    if (encoded && !token.startsWith('▁')) grouped.at(-1)!.token += token;
    else grouped.push({ token: encoded ? token.slice(1) : token, startMs });
  }
  const letters = Array.from(text);
  const encoder = new TextEncoder();
  if (letters.length !== grouped.length || letters.some((letter, i) =>
    grouped[i]!.token !== (encoded ? Array.from(encoder.encode(letter), byte => alphabet[byte]).join('') : letter))) return [];

  let first = 0;
  let onset = from;
  for (const [index, [start, end]] of pauses.entries()) {
    if (start < onset || end > to || end <= start) return [];
    let after = first;
    while (after < grouped.length && grouped[after]!.startMs < start) after++;
    // In the publisher's Chinese samples the first CTC piece can precede
    // audible onset by a few analysis frames. Require evidence after that rest.
    const next = grouped[after];
    if (next && next.startMs < end && (end - next.startMs > 320 || !pauses[index + 1])) return [];
    const phrase = grouped.slice(first, after);
    // Avoid bridging unaccounted gaps, simultaneous starts or a lone token.
    if (phrase.length > 1 && phrase.at(-1)!.startMs >= onset && phrase[0]!.startMs - onset < 1000 &&
        phrase.every(({ startMs }, i) => {
          const gap = (phrase[i + 1]?.startMs ?? start) - startMs;
          return gap > 0 && gap < 1000;
        })) {
      cues.push({ text: letters.slice(first, after).join(''), startMs: phrase[0]!.startMs, endMs: start });
    }
    first = after;
    onset = end;
  }
  return cues;
}
