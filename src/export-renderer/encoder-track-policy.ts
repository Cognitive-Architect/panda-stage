// Only WebCodecs operations may mark a failure as track-specific. Asset
// decoding, painting, IPC and cancellation errors must not poison history.
export function encoderFailure(cause: unknown) {
  if (cause instanceof Error && 'fallbackReason' in cause) return cause;
  return Object.assign(new Error(cause instanceof Error ? cause.message : String(cause)), {
    fallbackReason: 'encoder-failed',
  });
}

export function openVideoEncoder(init: VideoEncoderInit): VideoEncoder {
  try { return new VideoEncoder(init); }
  catch (error) { throw encoderFailure(error); }
}

export interface WebCodecsH264Candidate {
  readonly codec: string;
  readonly hardwareAcceleration: 'prefer-hardware' | 'no-preference' | 'prefer-software';
  readonly hardwareAccelerated: boolean;
}

interface TrackStats {
  frames: number;
  encodeMs: number;
  pskipSupported?: boolean;
}

interface ProfileHistory {
  hw?: TrackStats;
  sw?: TrackStats;
  hwFailures: number;
  lastFailureReason?: string;
}

/**
 * Zero-speedtest adaptive HW/SW H.264 track policy (#2729 Q12).
 * - Never runs startup dummy encodes; learns solely from real completed segments and errors.
 * - Prioritizes CAVLC Baseline on hardware when supported so H.264 P-Skip succeeds on GOP 0.
 * - Demotes hardware mid-job on runtime failure and across jobs when SW is proven faster,
 *   while automatically re-evaluating whenever the environment/driver fingerprint changes.
 */
export class EncoderTrackPolicy {
  private readonly historyByEnv = new Map<string, Map<string, ProfileHistory>>();
  private readonly disabledHwJobs = new Set<string>();

  private getHistory(env: string, profileKey: string): ProfileHistory {
    let byProfile = this.historyByEnv.get(env);
    if (!byProfile) {
      byProfile = new Map();
      this.historyByEnv.set(env, byProfile);
    }
    let entry = byProfile.get(profileKey);
    if (!entry) {
      entry = { hwFailures: 0 };
      byProfile.set(profileKey, entry);
    }
    return entry;
  }

  isHardwareDisabledForJob(jobId: string): boolean {
    return this.disabledHwJobs.has(jobId);
  }

  recordHardwareFailure(jobId: string, env: string, profileKey: string, reason: string): void {
    this.disabledHwJobs.add(jobId);
    if (this.disabledHwJobs.size > 64) {
      const oldest = this.disabledHwJobs.values().next().value;
      if (oldest !== undefined) this.disabledHwJobs.delete(oldest);
    }
    const history = this.getHistory(env, profileKey);
    history.hwFailures += 1;
    history.lastFailureReason = reason;
  }

  recordSegmentPerformance(sample: {
    readonly env: string;
    readonly profileKey: string;
    readonly hardwareAccelerated: boolean;
    readonly frames: number;
    readonly encodeMs: number;
    readonly pskipSupported?: boolean;
  }): void {
    if (sample.frames <= 0 || !Number.isFinite(sample.encodeMs) || sample.encodeMs <= 0) return;
    const history = this.getHistory(sample.env, sample.profileKey);
    const bucket = sample.hardwareAccelerated
      ? (history.hw ??= { frames: 0, encodeMs: 0, pskipSupported: sample.pskipSupported })
      : (history.sw ??= { frames: 0, encodeMs: 0, pskipSupported: sample.pskipSupported });
    bucket.frames += sample.frames;
    bucket.encodeMs += sample.encodeMs;
    if (sample.pskipSupported !== undefined) {
      bucket.pskipSupported = bucket.pskipSupported !== false && sample.pskipSupported;
    }
  }

  shouldPreferSoftware(env: string, profileKey: string): boolean {
    const history = this.historyByEnv.get(env)?.get(profileKey);
    if (!history) return false;
    if (history.hwFailures >= 2) return true;
    if (history.hw && history.sw && history.hw.frames >= 24 && history.sw.frames >= 24) {
      const hwFps = history.hw.frames / (history.hw.encodeMs / 1000);
      const swFps = history.sw.frames / (history.sw.encodeMs / 1000);
      // If SW outperforms HW (or HW broke P-Skip while SW supports P-Skip and is comparable), prefer SW.
      if (swFps > hwFps * 1.05) return true;
      if (history.hw.pskipSupported === false && history.sw.pskipSupported && swFps >= hwFps * 0.85) return true;
    }
    return false;
  }

  getCandidates(
    level: string,
    env: string,
    profileKey: string,
    jobId: string,
  ): readonly WebCodecsH264Candidate[] {
    const swCandidates: WebCodecsH264Candidate[] = [
      // Prefer CAVLC-guaranteed Baseline ahead of High on software OpenH264 for GOP 0 P-Skip.
      { codec: `avc1.4200${level}`, hardwareAcceleration: 'prefer-software', hardwareAccelerated: false },
      { codec: `avc1.6400${level}`, hardwareAcceleration: 'prefer-software', hardwareAccelerated: false },
    ];
    if (this.disabledHwJobs.has(jobId)) {
      return swCandidates;
    }
    const hwCandidates: WebCodecsH264Candidate[] = [
      // Prefer CAVLC Baseline first on HW too so P-Skip works with 0 discarded passes when supported.
      { codec: `avc1.4200${level}`, hardwareAcceleration: 'prefer-hardware', hardwareAccelerated: true },
      { codec: `avc1.4D00${level}`, hardwareAcceleration: 'prefer-hardware', hardwareAccelerated: true },
      { codec: `avc1.6400${level}`, hardwareAcceleration: 'prefer-hardware', hardwareAccelerated: true },
    ];
    const preferred = this.shouldPreferSoftware(env, profileKey)
      ? [...swCandidates, ...hwCandidates]
      : [...hwCandidates, ...swCandidates];
    // Browsers accepting only the default hint may still export. Never use
    // this ambiguous track as evidence for software, or retry failed HW on it.
    return [...preferred, ...swCandidates.map(c => ({ ...c, hardwareAcceleration: 'no-preference' as const }))];
  }
}
