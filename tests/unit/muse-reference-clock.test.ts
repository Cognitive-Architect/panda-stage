import { readFlaNativeVideoFrames, readFlaNativeVideoStream } from '../../src/main/services/fla-native-video-probe';
import { describe, expect, it } from 'vitest';
import { resolveImageSequenceReferenceFrame, resolveVideoReferenceFrame } from '../../src/shared/fla-video-clock';

describe('the Muse reference clock', () => {
  it('returns display-order frames at true time and preserves duplicate ordinals and the end boundary', () => {
    const timing = { timeBase: { numerator: 1, denominator: 1000 }, startTick: -10,
      endTick: 114, presentationTicks: [10, 50, 50, 95] };
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: 40 })).toMatchObject({
      sampleIndex: 2, presentationTick: 50, originTick: 10, streamStartTick: -10, durationMs: 45,
    });
    expect(resolveVideoReferenceFrame(timing, { sampleIndex: 1 })).toMatchObject({
      sampleIndex: 1, presentationTick: 50, durationMs: 0,
    });
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: 103.9 })).toMatchObject({ sampleIndex: 3, durationMs: 19 });
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: 104 })).toBeNull();
  });

  it('round-trips 90 kHz display-frame boundaries without losing the next frame', () => {
    const timing = { timeBase: { numerator: 1, denominator: 90000 }, startTick: -1000,
      endTick: 92000, presentationTicks: [-1000, -993, 1003, 1003, 4001, 90001] };
    const edge = resolveVideoReferenceFrame(timing, { sampleIndex: 2 })!.sourceTimeMs;
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: edge })?.sampleIndex).toBe(3);
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: edge - 1e-9 })?.sampleIndex).toBe(1);
  });

  it('includes the frame already displayed at selection start and clips its display interval', () => {
    const stream = readFlaNativeVideoStream({ streams: [{ index: 0, codec_type: 'video', codec_name: 'h264',
      width: 16, height: 16, time_base: '1/1000', start_pts: 0 }] }, true, { startMs: 50, endMs: 90 });
    const timing = readFlaNativeVideoFrames({ frames: [0, 40, 100].map(best_effort_timestamp => ({ best_effort_timestamp })) }, stream);
    expect(timing).toMatchObject({ startTick: 50, endTick: 90, presentationTicks: [40] });
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: 0 })).toMatchObject({
      presentationTick: 40, sourceTimeMs: 0, sourceElapsedMs: 40, durationMs: 40,
    });
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: 40 })).toBeNull();
  });

  it('uses exact rational boundaries for NTSC PTS during the approved-window probe', () => {
    const stream = readFlaNativeVideoStream({ streams: [{ index: 0, codec_type: 'video', codec_name: 'h264',
      width: 16, height: 16, time_base: '1001/30000', start_pts: 0 }] }, true, { startMs: 17017, endMs: 17051 });
    const timing = readFlaNativeVideoFrames({ frames: [508, 509, 510, 511, 512]
      .map(best_effort_timestamp => ({ best_effort_timestamp })) }, stream);
    expect(timing).toMatchObject({ startTick: 510, endTick: 512, presentationTicks: [510, 511] });
    expect(resolveVideoReferenceFrame(timing, { sourceTimeMs: 34 })).toBeNull();
  });

  it('keeps ordered still frames on the chosen clock without assuming filename timing', () => {
    expect(resolveImageSequenceReferenceFrame(3, 25, { sourceTimeMs: 80 })).toMatchObject({
      sampleIndex: 2, sourceTimeMs: 80, durationMs: 40,
    });
    expect(resolveImageSequenceReferenceFrame(3, 25, { sourceTimeMs: 120 })).toBeNull();
    expect(resolveImageSequenceReferenceFrame(3, 0, { sampleIndex: 0 })).toBeNull();
  });
});
