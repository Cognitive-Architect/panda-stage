import type { ExportObservationRegion } from './desktop-frame-observation';

/** A one-way delivery for the one generated comparison page, never a file lookup. */
export type RehearsalPlaybackTail = {
  afterFrame: number;
  lanes: {
    frames: { frameIndex: number; src: string; region: ExportObservationRegion | null }[];
    audioSrc: string | null;
    audioError?: string;
  }[];
};
