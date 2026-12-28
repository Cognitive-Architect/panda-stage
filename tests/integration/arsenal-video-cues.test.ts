import { execFile } from 'node:child_process';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { FFmpegThumbnailGenerator } from '../../src/main/services/ThumbnailService';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

const exec = promisify(execFile);
const ffmpeg = process.env.PANDA_TEST_FFMPEG ?? (process.platform === 'win32'
  ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const ffprobe = process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe';

it('locates an actual cut without a start time and reopens the exact pinned range; no cut is reported for a held picture', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-cues-')));
  const media = new FFmpegAdapter({ ffmpegPath: ffmpeg, ffprobePath: ffprobe });
  const generator = new FFmpegThumbnailGenerator(ffmpeg);
  const signal = new AbortController().signal;
  try {
    await exec(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=5:d=2',
      '-f', 'lavfi', '-i', 'color=white:s=96x64:r=5:d=2',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'mpeg4', path.join(root, 'cut.mp4')]);
    await exec(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=5:d=2',
      '-c:v', 'mpeg4', path.join(root, 'hold.mp4')]);
    await exec(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=96x64:r=5:d=2',
      '-f', 'lavfi', '-i', 'color=white:s=24x24:r=5:d=2',
      '-filter_complex', '[0:v][1:v]overlay=x=20*t:y=20', '-c:v', 'mpeg4', path.join(root, 'move.mp4')]);
    async function preview(file: string, extra: Record<string, unknown>) {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [{ root,
        relativePath: file, expectedSource: selectedSourceVersion(await lstat(path.join(root, file), { bigint: true })),
        verifyVideo: true, ...extra }] });
      if (command.name !== 'library.preview') throw Error('preview required');
      const reply = await previewDesktopLibrary(command, generator, signal, undefined, undefined, media);
      if (!reply.ok) throw Error(reply.message);
      return (reply.data.results as Record<string, unknown>[])[0]!;
    }
    const cut = await preview('cut.mp4', { videoCue: 'shot-change' });
    expect(cut).toMatchObject({ videoCueResult: { status: 'observed', candidates: [{ range: { startMs: 1250, endMs: 2750 }, changedFraction: 1 }] }});
    const selected = await preview('cut.mp4', { expectedSource: cut.videoSourceVersion, referenceRange: { startMs: 1250, endMs: 2750 } });
    expect(selected).toMatchObject({ status: 'ready', videoSourceVersion: cut.videoSourceVersion,
      videoEvidence: { range: { startMs: 1250, endMs: 2750 } } });
    expect(await preview('hold.mp4', { videoCue: 'shot-change' })).toMatchObject({
      videoCueResult: { status: 'no-observed-cue', candidates: [] } });
    expect(await preview('move.mp4', { videoCue: 'movement' })).toMatchObject({
      videoCueResult: { status: 'observed', candidates: expect.arrayContaining([{ range: { startMs: 0, endMs: 950 }, changedFraction: expect.any(Number) }]) } });
    expect(await preview('hold.mp4', { videoCue: 'movement' })).toMatchObject({
      videoCueResult: { status: 'no-observed-cue', candidates: [] } });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 20_000);
