import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { copyFile, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { EpisodeSheet, EpisodeProductionRequest } from '../../shared/episode-production';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import { ProjectService } from './ProjectService';
import { AtomicWriteCommitRejectedError } from './ProjectFileSystemService';
import { SelectedSourceAccessDenied, SelectedSourceChangedError, copyScopedSelectedSource, readScopedSelectedSourceBytes } from './selected-source-version';
import { AssetImportService } from './AssetImportService';
import type { AudioMetadataProbe } from './AssetMetadataService';
import { assembleT01Actor, type EpisodeCastInput } from './EpisodeCastService';
import { episodeTimeline, type EpisodeActor } from './episode-timeline';

type Services = Pick<EpisodeCastInput, 'flaImportService' | 'partPreviewService' | 'rasterizer'> & { audioProbe: AudioMetadataProbe };
type Progress = { status: 'running' | 'failed' | 'completed'; phase: string; projectRoot?: string; projectId?: string;
  receiptPath?: string; shotCount?: number; message?: string };
type Access = {
  canOperate: (file: string, level: number, projectId?: string, subtree?: boolean) => boolean;
  canOperateLexical: (file: string, level: number, projectId?: string, subtree?: boolean) => boolean;
};
class EpisodeAccessDenied extends Error {
  constructor(level: 4 | 5) { super('AGENT_ACCESS_REQUIRED_L' + level); }
}

const MAX_EPISODE_REUSE_JSON_BYTES = 64 * 1024 * 1024;

type Submission = Extract<EpisodeProductionRequest['action'], { kind: 'submit' }>;

// Keep every user-supplied string on stdin, outside the executable script.
const speechScript = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$inputData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
$speaker = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $speaker.SelectVoice($inputData.voice)
  $index = 0
  foreach ($line in $inputData.lines) {
    $speech = [Security.SecurityElement]::Escape($line.text)
    $pitch = if ($line.pitch -gt 0) { '+' + [string]$line.pitch } else { [string]$line.pitch }
    $ssml = '<speak xmlns="http://www.w3.org/2001/10/synthesis" version="1.0" xml:lang="zh-CN"><prosody pitch="' + $pitch + '%">' + $speech + '</prosody></speak>'
    $speaker.Rate = [int]$line.rate
    $speaker.SetOutputToWaveFile([IO.Path]::Combine($inputData.directory, "$index.wav"))
    $speaker.SpeakSsml($ssml)
    $speaker.SetOutputToNull()
    $index++
  }
} finally { $speaker.Dispose() }`;

async function speak(sheet: EpisodeSheet, directory: string) {
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // A single already-authorized local SAPI invocation selects one installed
  // voice, zh-CN and WAV. Never reuse across operations or voice installations.
  // Exact text, role, speech context and parameters are still distinct even
  // when the current engine happens to return byte-identical recordings.
  const lines: Array<{ text: string; rate: number; pitch: number }> = [];
  const requests = new Map<string, number>();
  const requestOrdinals = sheet.shots.map(({ text, voice, speaker, thought }) => {
    const key = JSON.stringify([sheet.voice, speaker, !!thought, text, voice.rate, voice.pitch]);
    let ordinal = requests.get(key);
    if (ordinal === undefined) {
      ordinal = lines.length;
      requests.set(key, ordinal);
      lines.push({ text, ...voice });
    }
    return ordinal;
  });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(speechScript, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(Error('本地配音失败，请检查 Windows 中文语音。')));
    child.stdin.end(Buffer.from(JSON.stringify({ directory, voice: sheet.voice, lines })).toString('base64'));
  });
  return { requestOrdinals, requestCount: lines.length,
    recordings: requestOrdinals.map(ordinal => path.join(directory, ordinal + '.wav')) };
}

async function importMedia(root: string, sheet: EpisodeSheet, recordings: string[], audioProbe: AudioMetadataProbe, assertAccess: () => void, assertSourceAccess: (source: string, lexicalOnly: boolean) => void) {
  assertAccess();
  const staged: string[] = [];
  for (const source of Object.values(sheet.media)) {
    assertAccess();
    const directory = await mkdtemp(path.join(root, '.input-'));
    // The original basename is the formal import display name; unique private
    // directories avoid collisions without persisting any staging pathname.
    const destination = path.join(directory, path.basename(source));
    try { await copyScopedSelectedSource(source, destination, assertSourceAccess); }
    catch (error) {
      assertAccess();
      if (error instanceof SelectedSourceAccessDenied || error instanceof SelectedSourceChangedError) throw error;
      throw new Error('无法安全准备所选素材。', { cause: error });
    }
    staged.push(destination);
  }
  assertAccess();
  const created = await new ProjectService().createAt(root, 'Assembly', { name: sheet.name });
  let active = { project: created.project, revision: 0, openInstanceId: 1 };
  const projectService = new ProjectService({ onProjectSaved: (_root, project, revision) => {
    active = { ...active, project, revision: revision ?? active.revision + 1 };
  } });
  const importer = new AssetImportService({ projectService, audioProbe,
    getCurrentProjectSnapshot: r => r === created.projectRoot ? active : null });
  // Import each generated file only once. Map back by exact retained path,
  // not by the order in which the user sees separate shot/dialogue identities.
  const uniqueRecordings = [...new Set(recordings)];
  const paths = [...uniqueRecordings, ...staged];
  const ids: string[] = [];
  for (let i = 0; i < paths.length; i += 100) {
    assertAccess();
    const candidates = paths.slice(i, i + 100).map(sourcePath => ({
      sourcePath, declaredMimeType: declaredMimeTypeForAssetPath(sourcePath) ?? 'application/octet-stream',
    }));
    const batch = await importer.importCandidates({ projectRoot: created.projectRoot,
      project: active.project, baseRevision: active.revision, candidates }).catch(error => {
      assertAccess();
      throw new Error('无法导入已准备的素材。', { cause: error });
    });
    for (const result of batch.results) {
      const id = result.asset?.id ?? result.duplicateOfAssetId;
      if (!id) throw Error('无法导入 ' + result.sourceName);
      ids.push(id);
    }
  }
  // A large import may exhaust the shared preview probe budget. Finish measuring
  // those remaining clips before scheduling any dialogue or music.
  for (const asset of active.project.assets) {
    if (asset.kind === 'audio' && !asset.durationMs) {
      const timing = await audioProbe.probeAudioFile(path.join(created.projectRoot, asset.relativePath), AbortSignal.timeout(30000));
      asset.durationMs = Math.floor(timing.durationSeconds * 1000);
    }
  }
  const media = new Map(Object.keys(sheet.media).map((key, i) => [key, ids[i + uniqueRecordings.length]!]));
  const voiceIds = new Map(uniqueRecordings.map((file, index) => [file, ids[index]!]));
  const voices = recordings.map(file => voiceIds.get(file)!);
  return { projectRoot: created.projectRoot, project: active.project, voices, media };
}

export class EpisodeProductionService {
  private jobs = new Map<string, { hash: string; progress: Progress }>();
  constructor(private readonly services: Services) {}

  run({ operationId, action }: EpisodeProductionRequest, access: Access) {
    const job = this.jobs.get(operationId);
    if (action.kind !== 'submit') return job?.progress ?? { status: 'unknown' };
    const hash = createHash('sha256').update(JSON.stringify(action)).digest('hex');
    if (job && job.hash !== hash) return { status: 'conflict', message: '此编号已用于另一份制作单。' };
    if (job?.progress.status === 'running') return job.progress;
    if ([...this.jobs.values()].some(item => item.progress.status === 'running')) return { status: 'busy' };
    const progress: Progress = { status: 'running', phase: '准备' };
    this.jobs.set(operationId, { hash, progress });
    void this.produce(action, hash, progress, access).catch((error: unknown) => {
      progress.status = 'failed';
      const denial = error instanceof SelectedSourceAccessDenied || error instanceof AtomicWriteCommitRejectedError ? error.cause : error;
      if (denial instanceof EpisodeAccessDenied) {
        progress.phase = '权限暂停';
        progress.message = denial.message;
      } else progress.message = error instanceof Error ? error.message.slice(0, 700) : '整集制作失败';
    });
    return progress;
  }

  private async produce({ parentDirectory, sheet }: Submission, hash: string, progress: Progress, access: Access) {
    const assertOutput = (parent: string) => {
      // The parent holds the temporary assembly while the new project is being made.
      if (!access.canOperate(parent, 5) || !access.canOperate(parent, 4) ||
          (!access.canOperate(path.join(parent, sheet.name + '.pandastage'), 5, undefined, true) ||
          !access.canOperate(path.join(parent, sheet.name + '.pandastage'), 4, undefined, true)))
        throw new EpisodeAccessDenied(5);
    };
    const assertLexicalSource = (source: string) => {
      if (!access.canOperateLexical(source, 4)) throw new EpisodeAccessDenied(4);
      // Shelf rules store canonical directory identities. Expand only the
      // parent (including Windows short-name aliases/junctions), never the
      // unconfirmed leaf: resolving a cloud placeholder could retrieve it.
      let canonicalParent: string;
      try { canonicalParent = realpathSync.native(path.dirname(source)); }
      catch { throw new EpisodeAccessDenied(4); }
      const canonicalSpelling = path.join(canonicalParent, path.basename(source));
      if (!access.canOperateLexical(canonicalSpelling, 4)) throw new EpisodeAccessDenied(4);
    };
    const sources = new Set([sheet.faceLibraryPath, ...Object.values(sheet.media),
      ...sheet.cast.flatMap(row => [row.sourcePath, ...(row.extraFaceLibraryPath ? [row.extraFaceLibraryPath] : [])])]);
    const confirmedSources = new Set<string>();
    const assertSources = () => {
      // The target project does not yet exist, so an existing-project-only L4
      // grant cannot silently authorize copying into a new project.
      for (const source of [...sources, ...confirmedSources]) assertLexicalSource(source);
    };
    assertOutput(parentDirectory);
    const parent = await realpath(parentDirectory);
    const dest = path.join(parent, sheet.name + '.pandastage');
    const assertAccess = () => { assertOutput(parentDirectory); assertOutput(parent); assertSources(); };
    const assertProductionSource = (source: string, lexicalOnly: boolean) => {
      assertAccess();
      if (lexicalOnly) assertLexicalSource(source);
      else if (!access.canOperate(source, 4)) throw new EpisodeAccessDenied(4);
      if (!lexicalOnly) confirmedSources.add(source);
    };
    assertOutput(parent);
    const receiptPath = path.join(dest, 'episode-receipt.json');
    const exists = await stat(dest).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (exists) {
      const assertReuse = (source: string, lexicalOnly = false) => {
        assertOutput(parentDirectory);
        assertOutput(parent);
        if (lexicalOnly) assertLexicalSource(source);
        else if (!access.canOperate(source, 4)) throw new EpisodeAccessDenied(4);
      };
      const readDocument = async (source: string) => {
        try { return await readScopedSelectedSourceBytes(source, assertReuse, MAX_EPISODE_REUSE_JSON_BYTES); }
        catch (error) {
          assertReuse(source, true);
          if (error instanceof SelectedSourceAccessDenied) throw error;
          throw new Error('原工程或回执无法安全读取。', { cause: error });
        }
      };
      const receipt = await readDocument(receiptPath);
      let prior;
      try { prior = JSON.parse(receipt.bytes.toString('utf8')); }
      catch (error) { throw new Error('原单回执格式无效。', { cause: error }); }
      if (!prior || typeof prior !== 'object' || !Array.isArray(prior.shots) || !Array.isArray(prior.actors))
        throw Error('原单回执不完整。');
      if (prior.hash !== hash) throw Error('目标工程已有其他制作单，请另存副本。');
      const projectFile = await readDocument(path.join(dest, 'project.json'));
      const saved = await new ProjectService().openReadOnly(dest, projectFile.bytes).catch(error => {
        throw new Error('原工程格式无效。', { cause: error });
      });
      if (saved.project.id !== prior.projectId) throw Error('原工程已替换，请核对回执。');
      if (prior.shots.length !== sheet.shots.length || prior.actors.length !== sheet.cast.length)
        throw Error('原单回执不完整。');
      for (const actor of prior.actors) {
        if (!saved.project.characters.some(c => c.id === actor.characterId)) throw Error('原演员已变更。');
      }
      for (const row of prior.shots) {
        const shot = saved.project.shots.find(s => s.id === row.shotId);
        const line = shot?.dialogues.find(d => d.id === row.dialogueId);
        if (!line || !shot?.audioClips.some(c => c.id === line.audioClipId && c.assetId === row.voiceId))
          throw Error('原单的台词或录音已变更，保留现有工程。');
      }
      await receipt.assertCurrent();
      await projectFile.assertCurrent();
      assertReuse(receiptPath);
      assertReuse(path.join(dest, 'project.json'));
      Object.assign(progress, { status: 'completed', phase: '复用', projectId: saved.project.id,
        projectRoot: dest, receiptPath, shotCount: saved.project.shots.length });
      return;
    }
    assertAccess();
    const staging = await mkdtemp(path.join(parent, '.episode-'));
    try {
      assertAccess();
      progress.phase = '本机配音';
      const { recordings, requestOrdinals, requestCount } = await speak(sheet, staging);
      progress.phase = '导入和测量';
      const { projectRoot, project, voices, media } = await importMedia(staging, sheet, recordings, this.services.audioProbe, assertAccess, assertProductionSource);
      const cast = new Map<string, EpisodeActor>();
      const actors = [];
      for (const row of sheet.cast) {
        assertAccess();
        progress.phase = '装配 ' + row.name;
        const actor = await assembleT01Actor({ ...this.services, ...row, faceLibraryPath: sheet.faceLibraryPath,
          projectRoot: path.join(staging, randomUUID() + '.pandastage'), assertSourceAccess: assertProductionSource });
        assertAccess();
        for (const asset of actor.project.assets) {
          const relativePath = 'assets/' + asset.id + path.extname(asset.relativePath);
          await copyFile(path.join(actor.projectRoot, asset.relativePath), path.join(projectRoot, relativePath));
          project.assets.push({ ...asset, relativePath });
        }
        project.characters.push(...actor.project.characters);
        project.animations.push(...actor.project.animations);
        project.voiceProfiles.push(...actor.project.voiceProfiles);
        cast.set(row.role, actor);
        actors.push({ ...actor.receipt, role: row.role, characterId: actor.characterId, actionIds: actor.actionIds,
          expressionIds: actor.expressionIds, mouthPartId: actor.mouthPartId });
      }
      progress.phase = '排镜';
      project.name = sheet.name;
      Object.assign(project.subtitleStyles[0]!, { fontSize: 40, strokeWidth: 7, maxWidth: 1600,
        backgroundColor: '#0a141100', strokeColor: '#0B0B10', textColor: '#FFF9E2' });
      project.shots = episodeTimeline(project, sheet, cast, media, voices);
      const shots = project.shots.map((shot, index) => ({
        key: sheet.shots[index]!.id, shotId: shot.id, dialogueId: shot.dialogues[0]!.id, voiceId: voices[index],
        voiceRequestOrdinal: requestOrdinals[index]!,
        audioMs: shot.dialogues[0]!.endMs - shot.dialogues[0]!.startMs, durationMs: shot.durationMs,
        layers: shot.layers.map(layer => layer.id),
      }));
      progress.phase = '交付';
      const receipt = { hash, projectId: project.id, actors, voice: sheet.voice, media: Object.fromEntries(media),
        voiceBatch: { source: 'windows-sapi', locale: 'zh-CN', format: 'wav', lineCount: sheet.shots.length,
          requestCount, reusedLineCount: sheet.shots.length - requestCount }, shots };
      assertAccess();
      const saved = await new ProjectService().publishEpisode(parent, project, projectRoot, JSON.stringify(receipt, null, 2), assertAccess);
      Object.assign(progress, { status: 'completed', phase: '完工', projectRoot: saved.projectRoot,
        projectId: project.id, receiptPath, shotCount: shots.length });
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
