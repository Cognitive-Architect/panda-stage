import { describe, expect, it } from 'vitest';
import { describeVideoMotion, videoMatches, videoRange, videoReference } from '../../src/renderer/features/assets/videoGuide';
import type { VideoMotionFrame } from '../../src/shared/fla-library-api';
import { readVideoPicture } from '../../src/shared/video-picture';

const fixed = { x: 0, y: 0, scale: 1 };
const steps: VideoMotionFrame[] = [
  { startMs: 0, endMs: 1000 / 12, green: 0, alpha: 0 },
  ...[1, 2].map(i => ({ startMs: i * 1000 / 12, endMs: (i + 1) * 1000 / 12, changed: i / 10,
    cut: false, background: fixed, subject: { x: i / 8, y: 0.5, dx: 0.05, dy: 0 }, green: 0, alpha: 0.12 })),
  { startMs: 250, endMs: 300, background: { ...fixed, x: -0.05 }, subject: { x: 0.45, y: 0.5, dx: 0.05, dy: 0 } },
  { startMs: 300, endMs: 333.333, background: { ...fixed, scale: 1.04 }, changed: 0.2 },
  { startMs: 333.333, endMs: 425, cut: true, changed: 1, green: 0.8, alpha: 0 },
  { startMs: 425, endMs: 500 },
];
describe('video guide', () => {
  it('combines independent filters, keeps unread attributes unknown and accounts for background drift', () => {
    expect(videoMatches(steps, { 主体: '向右', 过程: '移动', 构图: '偏左', 背景: '固定', 运镜: '疑似固定', 剪辑: '连续', 底色: '含透明' }))
      .toEqual([{ first: 2, last: 2 }]);
    expect(videoMatches(steps, { 背景: '固定' })).toEqual([{ first: 1, last: 2 }]);
    expect(describeVideoMotion(steps[3]!, steps[2])).toMatchObject({ 过程: '停下', 主体: '原位', 背景: '向左', 运镜: '疑似横移' });
    expect(videoMatches(steps, { 运镜: '疑似推近', 底色: '未知' })).toEqual([{ first: 4, last: 4 }]);
    expect(videoMatches(steps, { 剪辑: '硬切', 底色: '疑似绿幕' })).toEqual([{ first: 5, last: 5 }]);
    expect(describeVideoMotion(steps[6]!)).toEqual({});
  });
  it('rebuilds reference cues from the revised interval without adjacent frames or earlier poses', () => {
    expect(videoRange(steps, 1, 1)).toEqual({ startMs: 84, endMs: 166 });
    const seconds = { startMs: 115, endMs: 289 };
    expect(videoReference(steps, 1, 3, seconds)?.range).toEqual(seconds);
    expect(videoRange(steps, 1, 1, seconds)).toEqual({ startMs: 115, endMs: 166 });
    expect(videoRange(steps, 0, 0, seconds)).toBeUndefined();
    expect(videoRange(steps, 4, 3)).toBeUndefined();
    const initial = videoReference(steps, 1, 5)!;
    expect(initial.path).toContain('L');
    expect(initial.camera.at(-1)).toBe('硬切');
    const revised = videoReference(steps, 3, 4)!;
    expect(revised.range).toEqual({ startMs: 250, endMs: 333 });
    expect(revised.camera).toEqual(['疑似横移', '疑似推近']);
    expect(revised.poses).toEqual([3, 4]);
    expect(revised.beats.split(' ')).toHaveLength(2);
  });
  it('preserves straight alpha when cropping and removes green only on request', () => {
    const input = { width: 3, height: 1, data: new Uint8Array([7, 8, 9, 40, 4, 214, 18, 250, 144, 7, 19, 130]) };
    const crop = { left: 1 / 3, top: 0, right: 1, bottom: 1 };
    expect([...readVideoPicture(input, { crop }).data]).toEqual([4, 214, 18, 250, 144, 7, 19, 130]);
    expect([...readVideoPicture(input, { crop, removeGreen: true }).data]).toEqual([4, 214, 18, 0, 144, 7, 19, 130]);
    expect(input.data[7]).toBe(250);
  });
});
