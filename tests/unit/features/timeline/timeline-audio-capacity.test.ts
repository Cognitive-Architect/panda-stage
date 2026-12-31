// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, type AudioClip, type Project } from '../../../../src/domain';
import { useTimelineAudio } from '../../../../src/renderer/features/timeline/useTimelineAudio';
import {
  AudioSourceCapacityError,
  AudioWorkingSetCapacityError,
  ProductPreviewAudioTransport,
  type EditorAudioClipSamples,
} from '../../../../src/renderer/shell/productPreviewAudio';
import { editorProjectStore } from '../../../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from '../../domain/testProject';

const ASSET_ID = '10000000-0000-4000-8000-000000015110';
const CLIP_ID = '70000000-0000-4000-8000-000000015110';
const SECOND_CLIP_ID = '70000000-0000-4000-8000-000000015111';
const THIRD_CLIP_ID = '70000000-0000-4000-8000-000000015112';

type HarnessProps = {
  shotId: string | null;
  clip?: AudioClip;
  enabled?: boolean;
  visible?: AudioClip[];
};

function buildAudioProject(): { project: Project; clips: AudioClip[] } {
  const project = buildProject();
  project.assets.push({
    id: ASSET_ID,
    kind: 'audio',
    name: '音频',
    relativePath: 'assets/bgm.wav',
    mimeType: 'audio/wav',
    sha256: 'a'.repeat(64),
    durationMs: 10_000,
  });
  const shot = project.shots[0]!;
  shot.durationMs = 10_000;
  const template: AudioClip = {
    id: CLIP_ID,
    role: 'bgm',
    name: '背景音乐',
    assetId: ASSET_ID,
    startMs: 0,
    endMs: 10_000,
    offsetMs: 0,
    volume: 0.5,
  };
  shot.audioClips = [
    template,
    { ...template, id: SECOND_CLIP_ID, role: 'sfx', name: '音效' },
    { ...template, id: THIRD_CLIP_ID, role: 'sfx', name: '第二音效' },
  ];
  const parsed = ProjectSchema.parse(project);
  return { project: parsed, clips: parsed.shots[0]!.audioClips };
}

function readySamples(): EditorAudioClipSamples {
  return {
    buffer: {} as unknown as AudioBuffer,
    sourceStartMs: 0,
    audition: async () => undefined,
    stop: () => undefined,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

let container: HTMLElement;
let root: Root | null = null;
let latest: ReturnType<typeof useTimelineAudio> | undefined;
let clips: AudioClip[];

function Harness({ shotId, clip, enabled = true, visible = [] }: HarnessProps) {
  latest = useTimelineAudio(shotId, clip, enabled, visible);
  return null;
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
}

async function renderTimeline(props: HarnessProps): Promise<void> {
  if (!root) root = createRoot(container);
  await act(async () => root!.render(createElement(Harness, props)));
  await flush();
}

function audio(): ReturnType<typeof useTimelineAudio> {
  if (!latest) throw new Error('timeline audio hook was not rendered');
  return latest;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  const built = buildAudioProject();
  clips = built.clips;
  editorProjectStore.open('D:/ticket-1511/audio-capacity.pandastage', built.project);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  latest = undefined;
  editorProjectStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  container.remove();
});

describe('useTimelineAudio capacity degradation (P3-01)', () => {
  it('reports a full working set as capacity and a real read rejection as unavailable', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    readEditorClip.mockRejectedValueOnce(new AudioWorkingSetCapacityError());
    await renderTimeline({ shotId: IDS.shot, clip: clips[0] });
    expect(readEditorClip).toHaveBeenCalledTimes(1);
    expect(audio().status).toBe('capacity');
    expect(audio().samples).toBeNull();
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'capacity', samples: null });

    readEditorClip.mockRejectedValueOnce(new Error('Audio read failed.'));
    await renderTimeline({ shotId: IDS.shot, clip: clips[1] });
    expect(readEditorClip).toHaveBeenCalledTimes(2);
    expect(audio().status).toBe('unavailable');
    expect(audio().samples).toBeNull();
    expect(audio().waveform(clips[1]!)).toEqual({ status: 'unavailable', samples: null });
  });

  it('keeps capacity out of the permanent failure cache and retries after a lease or selection trigger', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    readEditorClip.mockRejectedValue(new AudioWorkingSetCapacityError());
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(1);
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'capacity', samples: null });

    // Settling a capacity read bumps the admission state and re-plans; that must not retry.
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(1);

    // Releasing the lease by scrolling the clip out of the visible window.
    await renderTimeline({ shotId: IDS.shot, visible: [] });
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(2);
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'capacity', samples: null });

    // Re-selection changes the selected lease key and allows one bounded retry.
    await renderTimeline({ shotId: IDS.shot, clip: clips[0], visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(3);
    expect(audio().status).toBe('capacity');
  });

  it('keeps native source-size capacity separate from decode failure and transient working-set retries', async () => {
    const read = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    read.mockImplementation(async (_input, entry) => {
      if (entry.id === clips[0]!.id) throw new AudioSourceCapacityError();
      return readySamples();
    });
    await renderTimeline({ shotId: IDS.shot, clip: clips[0] });
    expect(audio().status).toBe('source-capacity');
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'source-capacity', samples: null });
    expect(read).toHaveBeenCalledTimes(1);
    await renderTimeline({ shotId: IDS.shot, clip: clips[0], visible: [clips[1]!] });
    expect(read).toHaveBeenCalledTimes(2);
    expect(audio().status).toBe('source-capacity');
    expect(audio().waveform(clips[1]!)).toMatchObject({ status: 'ready' });
    await renderTimeline({ shotId: IDS.shot, visible: [] });
    await renderTimeline({ shotId: IDS.shot, clip: clips[0] });
    expect(read).toHaveBeenCalledTimes(3);
    expect(audio().status).toBe('source-capacity');
  });

  it('keeps a real read rejection in the bounded failure cache across viewport re-entry', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    readEditorClip.mockRejectedValue(new Error('Audio read failed.'));
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'unavailable', samples: null });
    await renderTimeline({ shotId: IDS.shot, visible: [] });
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(1);
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'unavailable', samples: null });
  });

  it('does not let a cancelled read result pollute the current clip state', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    const pending = deferred<EditorAudioClipSamples | null>();
    readEditorClip.mockReturnValueOnce(pending.promise);
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(1);
    const signal = readEditorClip.mock.calls[0]![2];

    await renderTimeline({ shotId: IDS.shot, visible: [] });
    expect(signal.aborted).toBe(true);
    pending.reject(new AudioWorkingSetCapacityError());
    await flush();
    expect(audio().waveform(clips[0]!)).toBeUndefined();
    expect(audio().status).toBeNull();

    readEditorClip.mockRejectedValueOnce(new AudioWorkingSetCapacityError());
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(2);
    expect(audio().waveform(clips[0]!)).toEqual({ status: 'capacity', samples: null });
  });

  it('aborts the previous shot lease when the shot changes and ignores its late result', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    const pending = deferred<EditorAudioClipSamples | null>();
    readEditorClip.mockReturnValueOnce(pending.promise);
    await renderTimeline({ shotId: IDS.shot, clip: clips[0] });
    const signal = readEditorClip.mock.calls[0]![2];

    await renderTimeline({ shotId: '60000000-0000-4000-8000-000000015110', clip: undefined, visible: [] });
    expect(signal.aborted).toBe(true);
    pending.reject(new AudioWorkingSetCapacityError());
    await flush();
    expect(audio().status).toBeNull();
    expect(audio().samples).toBeNull();
    expect(readEditorClip).toHaveBeenCalledTimes(1);
  });

  it('keeps permanently over-budget reads bounded across settle, re-render and candidate changes', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    readEditorClip.mockRejectedValue(new AudioWorkingSetCapacityError());
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!, clips[1]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(2);
    for (let index = 0; index < 5; index += 1) {
      await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!, clips[1]!] });
    }
    expect(readEditorClip).toHaveBeenCalledTimes(2);

    // One candidate-set change gives each still-visible clip exactly one retry.
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!, clips[1]!, clips[2]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(5);
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!, clips[1]!, clips[2]!] });
    expect(readEditorClip).toHaveBeenCalledTimes(5);
    expect(audio().waveform(clips[2]!)).toEqual({ status: 'capacity', samples: null });
  });

  it('lets ready waveforms through while one visible clip is capacity-blocked', async () => {
    const readEditorClip = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
    readEditorClip.mockImplementation(async (_input, entry) => {
      if (entry.id === clips[1]!.id) throw new AudioWorkingSetCapacityError();
      return readySamples();
    });
    await renderTimeline({ shotId: IDS.shot, visible: [clips[0]!, clips[1]!, clips[2]!] });
    expect(audio().waveform(clips[0]!)).toMatchObject({ status: 'ready' });
    expect(audio().waveform(clips[1]!)).toEqual({ status: 'capacity', samples: null });
    expect(audio().waveform(clips[2]!)).toMatchObject({ status: 'ready' });
    expect(readEditorClip).toHaveBeenCalledTimes(3);
  });
});

it('scrubs only ready leases on one short clock and revokes the previous intent without re-decoding', async () => {
  const read = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
  read.mockResolvedValue({ ...readySamples(), scheduleCandidate: () => true });
  const play = vi.spyOn(ProductPreviewAudioTransport.prototype, 'auditionEditorWindow').mockResolvedValue(true);
  await renderTimeline({ shotId: IDS.shot, clip: clips[0], visible: [clips[1]!, clips[2]!] });
  const reads = read.mock.calls.length;
  audio().auditionScrub(1000, 10000);
  expect(play).toHaveBeenCalledTimes(1);
  const first = play.mock.calls[0]!;
  expect(first[0].map(row => row.clip.id)).toEqual(clips.map(clip => clip.id));
  expect(first[1]).toEqual({ startMs: 1000, endMs: 1120 });
  expect(first[2].aborted).toBe(false);
  audio().auditionScrub(9990, 10000);
  expect(first[2].aborted).toBe(true);
  const current = play.mock.calls[1]!;
  expect(current[1]).toEqual({ startMs: 9990, endMs: 10000 });
  audio().stopScrubAudition();
  expect(current[2].aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(reads);
});

it('revokes awaiting scrub audio for nonselected position, gain and mute changes without touching its decoder lease', async () => {
  const read = vi.spyOn(ProductPreviewAudioTransport.prototype, 'readEditorClip');
  read.mockResolvedValue({ ...readySamples(), scheduleCandidate: () => true });
  const play = vi.spyOn(ProductPreviewAudioTransport.prototype, 'auditionEditorWindow').mockResolvedValue(true);
  let visible = { ...clips[1]!, endMs: 9000 };
  await renderTimeline({ shotId: IDS.shot, clip: clips[0], visible: [visible] });
  const reads = read.mock.calls.length;
  for (const update of [{ startMs: 25, endMs: 9025 }, { volume: 0.2 }, { muted: true as const }]) {
    audio().auditionScrub(1000, 10000);
    const previous = play.mock.calls.at(-1)!;
    expect(previous[2].aborted).toBe(false);
    expect(previous[0].some(row => row.clip.id === visible.id)).toBe(true);
    visible = { ...visible, ...update };
    await renderTimeline({ shotId: IDS.shot, clip: clips[0], visible: [visible] });
    expect(previous[2].aborted).toBe(true);
    expect(read).toHaveBeenCalledTimes(reads);
  }
  audio().auditionScrub(1000, 10000);
  expect(play.mock.calls.at(-1)![0].some(row => row.clip.id === visible.id)).toBe(false);
});
