import { z } from 'zod';

export const SpeechPerformanceSchema = z.enum(['calm', 'excited', 'angry', 'nervous', 'quiet', 'thought', 'offscreen']);
export type SpeechPerformance = z.infer<typeof SpeechPerformanceSchema>;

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
export function speechPerformanceMotion(performance?: SpeechPerformance): { periodMs: number; openMs: number; headPercent: number } {
  switch (performance) {
    case 'excited': return { periodMs: 240, openMs: 160, headPercent: 145 };
    case 'angry': return { periodMs: 280, openMs: 200, headPercent: 170 };
    case 'nervous': return { periodMs: 240, openMs: 100, headPercent: 70 };
    case 'quiet': return { periodMs: 440, openMs: 100, headPercent: 35 };
    default: return { periodMs: 320, openMs: 160, headPercent: 100 };
  }
}
