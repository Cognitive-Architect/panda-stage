import { recordingPermission } from '../models/eventSound';
import { validateProjectEdit } from '../editor-project-edit';
import { planAudioClipTrimWithCueSync, setAudioClipSyncPoint } from './EffectCueService';
import { type Project } from '../models/project';
import type { AudioClip } from '../models/audio';
import type { Shot } from '../models/shot';
import { audioClipDurationMs, audioClipGain } from '../audio-contract';

export type StandaloneAudioRole = 'bgm' | 'sfx';
export interface AudioClipTarget {
  shotId: string;
  clipId: string;
}
export interface CreateAudioClipInput {
  shotId: string;
  assetId: string;
  role: StandaloneAudioRole;
  startMs: number;
  endMs?: number;
  offsetMs?: number;
  name?: string;
  volume?: number;
}

export class ImpactTrimConflict extends Error {
  constructor(readonly offsetMs: number, readonly durationMs: number, message: string) {
    super(message);
  }
}

/** Pure Shot-local standalone authoring. Dialogue audio remains DialogueService-owned. */
export class AudioClipService {
  constructor(private readonly options: {
    createId?: () => string;
    now?: () => Date;
  } = {}) {}

  create(project: Project, input: CreateAudioClipInput): Project {
    const shot = this.shot(project, input.shotId);
    const clip = this.buildClip(project, shot, input);
    return this.commit(project, shot, [...shot.audioClips, clip]);
  }

  createMany(project: Project, shotId: string, inputs: readonly Omit<CreateAudioClipInput, 'shotId'>[]): Project {
    if (inputs.length === 0) return project;
    const shot = this.shot(project, shotId);
    const clips = inputs.map((input) => this.buildClip(project, shot, { ...input, shotId }));
    return this.commit(project, shot, [...shot.audioClips, ...clips]);
  }

  private buildClip(project: Project, shot: Shot, input: CreateAudioClipInput): AudioClip {
    if (input.role !== 'bgm' && input.role !== 'sfx') {
      throw new Error('Standalone audio requires bgm or sfx role.');
    }
    const asset = this.readyAsset(project, input.assetId);
    if (recordingPermission(project,asset)==='restricted') throw Error('此版录音已限制在本工程使用。');
    this.integer(input.startMs);
    const offsetMs = input.offsetMs ?? 0;
    this.integer(offsetMs);
    if (offsetMs < 0 || offsetMs >= asset.durationMs!) {
      throw new Error('Audio source offset must be within the audio asset duration.');
    }
    const startMs = Math.max(0, Math.min(input.startMs, shot.durationMs));
    const maxEndMs = Math.min(startMs + asset.durationMs! - offsetMs, shot.durationMs);
    let endMs = maxEndMs;
    if (input.endMs !== undefined) {
      this.integer(input.endMs);
      endMs = Math.min(input.endMs, maxEndMs);
    }
    if (endMs <= startMs) {
      throw new Error('No positive audio duration is available at this Shot time.');
    }
    const volume = input.volume !== undefined ? audioClipGain(input.volume) : 1;
    const name = input.name?.trim() || asset.name;
    return {
      id: (this.options.createId ?? (() => crypto.randomUUID()))(),
      name,
      assetId: asset.id,
      role: input.role,
      startMs,
      endMs,
      offsetMs,
      volume,
    };
  }

  move(project: Project, input: AudioClipTarget & { startMs: number }): Project {
    const { shot, clip } = this.target(project, input);
    this.integer(input.startMs);
    const duration = audioClipDurationMs(clip);
    const startMs = Math.max(0, Math.min(input.startMs, shot.durationMs - duration));
    return this.replace(project, shot, clip, {
      ...clip,
      startMs,
      endMs: startMs + duration,
    });
  }

  trimImpact(project: Project, input: AudioClipTarget & { offsetMs: number; durationMs: number; replacementMs?: number }): Project {
    const { shot, clip } = this.target(project, input);
    const selected = input.replacementMs === undefined ? project
      : setAudioClipSyncPoint(project, shot.id, clip.id, input.replacementMs);
    const plan = planAudioClipTrimWithCueSync(selected, shot.id, clip.id, input);
    if (plan.status === 'aligned') return plan.project;
    if (clip.syncPointSourceMs !== undefined && (clip.syncPointSourceMs < input.offsetMs ||
        clip.syncPointSourceMs >= input.offsetMs + input.durationMs) && input.replacementMs === undefined) {
      throw new ImpactTrimConflict(input.offsetMs, input.durationMs, plan.reason ?? '请重新选择响点。');
    }
    throw new Error(plan.reason ?? '无法对准响点。');
  }

  trimStart(project: Project, input: AudioClipTarget & { startMs: number }): Project {
    const { shot, clip } = this.target(project, input);
    this.integer(input.startMs);
    const startMs = Math.max(
      Math.max(0, clip.startMs - clip.offsetMs),
      Math.min(input.startMs, clip.endMs - 1),
    );
    if (clip.syncPointSourceMs !== undefined) return this.trimImpact(project, {
      ...input, offsetMs: clip.offsetMs + startMs - clip.startMs, durationMs: clip.endMs - startMs,
    });
    return this.replace(project, shot, clip, {
      ...clip,
      startMs,
      offsetMs: clip.offsetMs + startMs - clip.startMs,
    });
  }

  trimEnd(project: Project, input: AudioClipTarget & { endMs: number }): Project {
    const { shot, clip } = this.target(project, input);
    this.integer(input.endMs);
    const asset = this.readyAsset(project, clip.assetId);
    const maxEnd = Math.min(
      shot.durationMs,
      clip.startMs + asset.durationMs! - clip.offsetMs,
    );
    const endMs = Math.max(clip.startMs + 1, Math.min(input.endMs, maxEnd));
    if (clip.syncPointSourceMs !== undefined) return this.trimImpact(project, {
      ...input, offsetMs: clip.offsetMs, durationMs: endMs - clip.startMs,
    });
    return this.replace(project, shot, clip, { ...clip, endMs });
  }

  /** Swap a standalone clip's source without retiming or stretching its authored source range. */
  replaceSource(project: Project, input: AudioClipTarget & { assetId: string }): Project {
    const { shot, clip } = this.target(project, input);
    if (clip.assetId === input.assetId) return project;
    const replacement = this.readyAsset(project, input.assetId);
    if (recordingPermission(project,replacement)==='restricted') throw Error('此版录音已限制在本工程使用。');
    if (clip.offsetMs + audioClipDurationMs(clip) > replacement.durationMs!) {
      throw new Error('Replacement audio does not cover the complete authored source range.');
    }
    return this.replace(project, shot, clip, { ...clip, assetId: replacement.id });
  }

  setVolume(project: Project, input: AudioClipTarget & { volume: number }): Project {
    const { shot, clip } = this.target(project, input);
    return this.replace(project, shot, clip, {
      ...clip,
      volume: audioClipGain(input.volume),
    });
  }

  setMuted(project: Project, input: AudioClipTarget & { muted: boolean }): Project {
    const { shot, clip } = this.target(project, input);
    if ((clip.muted ?? false) === input.muted) return project;
    return this.replace(project, shot, clip, { ...clip, muted: input.muted ? true : undefined });
  }

  rename(project: Project, input: AudioClipTarget & { name: string }): Project {
    const { shot, clip } = this.target(project, input);
    const trimmed = input.name.trim();
    if (!trimmed) throw new Error('音频片段名称不能为空。');
    if (trimmed === clip.name) return project;
    return this.replace(project, shot, clip, { ...clip, name: trimmed });
  }

  resetTrim(project: Project, input: AudioClipTarget): Project {
    const { shot, clip } = this.target(project, input);
    const asset = this.readyAsset(project, clip.assetId);
    const nextStart = Math.max(0, clip.startMs - clip.offsetMs);
    const nextOffset = clip.offsetMs - (clip.startMs - nextStart);
    const nextEnd = Math.min(shot.durationMs, nextStart + asset.durationMs! - nextOffset);
    if (nextEnd <= nextStart) {
      throw new Error('音频片段没有可恢复的有效源区间。');
    }
    return this.replace(project, shot, clip, {
      ...clip,
      startMs: nextStart,
      endMs: nextEnd,
      offsetMs: nextOffset,
    });
  }

  duplicate(project: Project, input: AudioClipTarget & { startMs?: number }): Project {
    const { shot, clip } = this.target(project, input);
    const duration = audioClipDurationMs(clip);
    const requestedStart = input.startMs ?? Math.min(clip.endMs, Math.max(0, shot.durationMs - duration));
    this.integer(requestedStart);
    const startMs = Math.max(0, Math.min(requestedStart, Math.max(0, shot.durationMs - duration)));
    const endMs = Math.min(shot.durationMs, startMs + duration);
    if (endMs <= startMs) {
      throw new Error('镜头剩余时长不足，无法创建音频副本。');
    }
    const copy: AudioClip = {
      ...clip,
      id: (this.options.createId ?? (() => crypto.randomUUID()))(),
      startMs,
      endMs,
    };
    return this.commit(project, shot, [...shot.audioClips, copy]);
  }

  split(project: Project, input: AudioClipTarget & { atMs: number }): Project {
    const { shot, clip } = this.target(project, input);
    this.integer(input.atMs);
    if (input.atMs <= clip.startMs || input.atMs >= clip.endMs) {
      throw new Error('分割点必须严格位于音频片段起止时间之间。');
    }
    const leftDuration = input.atMs - clip.startMs;
    const left: AudioClip = {
      ...clip,
      endMs: input.atMs,
    };
    const right: AudioClip = {
      ...clip,
      id: (this.options.createId ?? (() => crypto.randomUUID()))(),
      startMs: input.atMs,
      offsetMs: clip.offsetMs + leftDuration,
    };
    const nextClips = shot.audioClips.flatMap((candidate) =>
      candidate.id === clip.id ? [left, right] : [candidate],
    );
    return this.commit(project, shot, nextClips);
  }

  remove(project: Project, input: AudioClipTarget): Project {
    const { shot, clip } = this.target(project, input);
    return this.commit(
      project, shot,
      shot.audioClips.filter((candidate) => candidate.id !== clip.id),
    );
  }

  private shot(project: Project, shotId: string): Shot {
    const shot = project.shots.find((candidate) => candidate.id === shotId);
    if (!shot) throw new Error(`Unknown Shot: ${shotId}`);
    return shot;
  }

  private target(project: Project, input: AudioClipTarget): { shot: Shot; clip: AudioClip } {
    const shot = this.shot(project, input.shotId);
    const clip = shot.audioClips.find((candidate) => candidate.id === input.clipId);
    if (!clip) throw new Error(`Unknown AudioClip: ${input.clipId}`);
    if (clip.role !== 'bgm' && clip.role !== 'sfx') {
      throw new Error('Dialogue audio is owned by DialogueService.');
    }
    if (shot.dialogues.some((dialogue) => dialogue.audioClipId === clip.id)) {
      throw new Error('Standalone audio cannot be Dialogue-bound.');
    }
    return { shot, clip };
  }

  private readyAsset(project: Project, assetId: string) {
    const asset = project.assets.find((candidate) => candidate.id === assetId);
    if (
      !asset || asset.kind !== 'audio' ||
      asset.metadata?.status === 'error' || asset.durationMs === undefined
    ) {
      throw new Error('Audio asset must have ready duration metadata.');
    }
    return asset;
  }

  private integer(value: number): void {
    if (!Number.isSafeInteger(value)) throw new Error('Audio time must be safe integer milliseconds.');
  }

  private replace(project: Project, shot: Shot, clip: AudioClip, next: AudioClip): Project {
    if (JSON.stringify(clip) === JSON.stringify(next)) return project;
    return this.commit(project, shot, shot.audioClips.map((candidate) =>
      candidate.id === clip.id ? next : candidate,
    ));
  }

  private commit(project: Project, shot: Shot, audioClips: AudioClip[]): Project {
    return validateProjectEdit(project, {
      ...project,
      updatedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      shots: project.shots.map((candidate) =>
        candidate.id === shot.id ? { ...shot, audioClips } : candidate,
      ),
    });
  }
}
