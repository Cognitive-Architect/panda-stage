import { z } from 'zod';

export const SpeechPerformanceSchema = z.enum(['calm', 'excited', 'angry', 'nervous', 'quiet', 'thought', 'offscreen']);
export type SpeechPerformance = z.infer<typeof SpeechPerformanceSchema>;

// Creative cadence for automatic, otherwise unspecified speech. This never
// changes playback rate, frame sampling, a recording, or an authored emotion.
export const SpeechArrangementSchema = z.enum(['classic', 'natural', 'refined']);
export type SpeechArrangement = z.infer<typeof SpeechArrangementSchema>;
export const SPEECH_ARRANGEMENT_LABELS: Record<SpeechArrangement, string> = {
  classic: '经典沙雕', natural: '自然表演', refined: '精细演出',
};

export const SPEECH_PERFORMANCE_LABELS: Record<SpeechPerformance, string> = {
  calm: '平静', excited: '激动', angry: '愤怒训斥', nervous: '心虚解释',
  quiet: '低声吐槽', thought: '内心独白', offscreen: '画外音',
};

/** A presentation choice never rewrites a recording, manual speech disable or explicit authored cue. */
export function isAutomaticSpeechDisabled(line: { autoSpeechDisabled?: boolean; voiceContext?: 'thought'; speechPerformance?: SpeechPerformance }): boolean {
  return Boolean(line.autoSpeechDisabled || line.voiceContext === 'thought' ||
    line.speechPerformance === 'thought' || line.speechPerformance === 'offscreen');
}

/** Legacy/default calm retains the existing evaluator cadence and head intensity. */
export function speechPerformanceMotion(performance?: SpeechPerformance, arrangement?: SpeechArrangement): { periodMs: number; openMs: number; headPercent: number } {
  // Explicit single-line performance always wins over the broad arrangement.
  if (performance === undefined) {
    if (arrangement === 'classic') return { periodMs: 400, openMs: 160, headPercent: 0 };
    if (arrangement === 'refined') return { periodMs: 240, openMs: 120, headPercent: 125 };
  }
  switch (performance) {
    case 'excited': return { periodMs: 240, openMs: 160, headPercent: 145 };
    case 'angry': return { periodMs: 280, openMs: 200, headPercent: 170 };
    case 'nervous': return { periodMs: 240, openMs: 100, headPercent: 70 };
    case 'quiet': return { periodMs: 440, openMs: 100, headPercent: 35 };
    default: return { periodMs: 320, openMs: 160, headPercent: 100 };
  }
}
