import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import {
  DESKTOP_AUTOMATION_MAX_REQUEST_BYTES, DESKTOP_AUTOMATION_PROTOCOL, DESKTOP_AUTOMATION_TIMEOUT_MS,
  DesktopAutomationImportGrantSchema, DesktopAutomationAvailabilityContextSchema, DesktopAutomationSocketCommandSchema, DesktopAutomationRendererResponseSchema,
  DesktopAutomationSocketRequestSchema, type DesktopAutomationAvailabilityContext, type DesktopAutomationRendererRequest,
  type DesktopAutomationResult, type DesktopAutomationStatus,
} from '../../shared/desktop-automation-api';
import { z } from 'zod';
import { ProjectResourceImportChooseResponseSchema, type ProjectResourceImportChooseResponse } from '../../shared/project-resource-import-api';
import { AssetImportResponseSchema, type AssetImportResponse } from '../../shared/asset-import-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import { IPC_CHANNELS } from '../../shared/ipc/channels';

type AssetImportCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.import' }>;
type ResourceSourceCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.source' }>;
type ScopedFileCommand = AssetImportCommand | ResourceSourceCommand;
type FailureCode = Extract<DesktopAutomationResult, { ok: false }>['code'];
const AVAILABILITY_PROBE_TIMEOUT_MS = 750;
const discoveryNames = new Set<string>(['session.info', 'capabilities', 'help']);
const isFlaInspectionCommand = (name: string) => name.startsWith('fla.inspect.');
const commandOptions = new Map<string, z.ZodType>(
  DesktopAutomationSocketCommandSchema.options.map(schema => [schema.shape.name.value, schema]),
);
type EditorAvailability = DesktopAutomationAvailabilityContext | null | undefined;

function commandAvailability(name: string, context: EditorAvailability, flaAvailable: boolean) {
  if (discoveryNames.has(name)) return { status: 'available' };
  if (isFlaInspectionCommand(name)) return flaAvailable
    ? { status: 'conditional', reason: 'FLA_SOURCE_OR_JOB_REQUIRED' }
    : { status: 'blocked', reason: 'FLA_INSPECTION_UNAVAILABLE' };
  if (context === null) return { status: 'blocked', reason: 'EDITOR_UNAVAILABLE' };
  if (context === undefined) return { status: 'unknown', reason: 'EDITOR_STATUS_UNKNOWN' };
  if (name === 'query') return context.hasProject ? { status: 'available' }
    : { status: 'conditional', reason: 'PROJECT_SUMMARY_ONLY' };
  if (name === 'state') return context.hasProject ? { status: 'available' }
    : { status: 'blocked', reason: 'NO_PROJECT' };
  if (context.paused) return { status: 'blocked', reason: 'PAUSED' };
  if (context.busy) return { status: 'conditional', reason: 'EDITOR_BUSY' };
  if (name.startsWith('project.')) {
    if (!context.lifecycleAvailable) return { status: 'blocked', reason: 'LIFECYCLE_UNAVAILABLE' };
    if (name === 'project.save') return context.hasProject ? { status: 'conditional', reason: 'REVISION_REQUIRED' }
      : { status: 'blocked', reason: 'NO_PROJECT' };
    if (context.dirty) return { status: 'conditional', reason: 'UNSAVED_CHANGES' };
    return name === 'project.close' && !context.hasProject ? { status: 'available' }
      : { status: 'conditional', reason: 'LIFECYCLE_PREFLIGHT_REQUIRED' };
  }
  if (!context.hasProject) return { status: 'blocked', reason: 'NO_PROJECT' };
  if (name === 'navigate' && context.navigationBlocked) return { status: 'blocked', reason: 'NAVIGATION_UNAVAILABLE' };
  if (name.startsWith('visual.') && !context.visualAvailable) return { status: 'blocked', reason: 'VISUAL_UNAVAILABLE' };
  if (name === 'recipe.preview') return { status: 'conditional', reason: 'PREVIEW_TARGET_REQUIRED' };
  if (name === 'character.appearance.source') return { status: 'conditional', reason: 'SOURCE_SELECTION_REQUIRED' };
  return { status: 'available' };
}

function describeCommand(name: string, context: EditorAvailability, flaAvailable: boolean) {
  const discovery = discoveryNames.has(name);
  const category = discovery ? 'discovery' : (name === 'state' || name === 'query') ? 'read'
    : isFlaInspectionCommand(name) ? 'inspection'
    : name.startsWith('project.') ? 'lifecycle'
    : name === 'navigate' ? 'interactive'
    : name === 'batch' || name === 'sequence' ? 'group'
    : name === 'recipe.preview' || name === 'character.appearance.source' ? 'interactive'
    : name.endsWith('.plan') ? 'plan' : 'edit';
  return { name, category, requiresProject: name === 'project.save' || (!discovery && !isFlaInspectionCommand(name) && name !== 'query' && !name.startsWith('project.')),
    requiresEditor: !discovery && !isFlaInspectionCommand(name), registered: true, availability: commandAvailability(name, context, flaAvailable) };
}

/** Illustrative CLI parameter objects (the CLI supplies the command's name). */
function commandExamples(name: string, schema: z.ZodType) {
  const examples = name === 'query' ? [
    { parameters: { target: { kind: 'project' } }, note: 'Read the desktop session and current Project, even if no Project is open.' },
    { parameters: { target: { kind: 'shots', limit: 10 } }, note: 'With a Project open, list up to ten Shots.' },
  ] : name === 'help' ? [
    { parameters: { command: 'query' }, note: 'Read the registered query schema and its current availability.' },
  ] : name === 'shot.create' ? [
    { parameters: { session: { sessionId: '550e8400-e29b-41d4-a716-446655440000',
      projectId: '550e8400-e29b-41d4-a716-446655440001', instanceId: 1 },
    expectedRevision: 0, title: 'Opening', durationMs: 3000 },
    note: 'Replace session and expectedRevision with the current session and revision from query.' },
  ] : ['session.info', 'capabilities', 'state'].includes(name) ? [{ parameters: {} }] : [];
  return examples.filter(({ parameters }) => schema.safeParse({ ...parameters, name }).success);
}

const failure = (code: FailureCode, message: string): DesktopAutomationResult => ({ ok: false, code, message });

/** The local socket has only this set of typed commands and never calls IPC chosen by the client. */
export async function startDesktopAutomation(options: {
  ipcMain: IpcMain;
  getWindow: () => BrowserWindow | null;
  userData: string;
  appVersion: string;
  cliFile: string;
  flaInspection?: ReturnType<typeof createDesktopFlaInspectionJobs>;
  importAssets?: (projectRoot: string, command: AssetImportCommand) => Promise<AssetImportResponse>;
  selectResourceSource?: (projectRoot: string, command: ResourceSourceCommand) => Promise<ProjectResourceImportChooseResponse>;
}): Promise<() => void> {
  const secret = randomBytes(32);
  const sessionId = randomUUID();
  const sessionFile = path.join(options.userData, `desktop-automation-${sessionId}.json`);
  const sockets = new Set<Socket>();
  const pending = new Map<string, { socket: Socket; timer: NodeJS.Timeout; senderId: number; deadlineMs: number;
    projectResult?: (result: DesktopAutomationResult) => DesktopAutomationResult; fileCommand?: ScopedFileCommand }>();
  let status: DesktopAutomationStatus = null;

  function complete(requestId: string, result: DesktopAutomationResult): void {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    clearTimeout(request.timer);
    if (!request.socket.destroyed) request.socket.end(`${JSON.stringify(request.projectResult ? request.projectResult(result) : result)}\n`);
  }

  function trustedSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const window = options.getWindow();
    return Boolean(window && !window.isDestroyed() && window.webContents.id === event.sender.id &&
      event.senderFrame?.routingId === window.webContents.mainFrame.routingId);
  }

  const onReply = (event: IpcMainEvent, value: unknown): void => {
    if (!trustedSender(event)) return;
    const parsed = DesktopAutomationRendererResponseSchema.safeParse(value);
    if (!parsed.success || pending.get(parsed.data.requestId)?.senderId !== event.sender.id) return;
    complete(parsed.data.requestId, parsed.data.result);
  };

  const server = createServer(socket => {
    sockets.add(socket);
    socket.setTimeout(DESKTOP_AUTOMATION_TIMEOUT_MS + 1_000);
    socket.on('timeout', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let activeRequestId: string | undefined;
    socket.on('close', () => {
      sockets.delete(socket);
      if (!activeRequestId) return;
      const request = pending.get(activeRequestId);
      if (request) clearTimeout(request.timer);
      pending.delete(activeRequestId);
    });
    let input = Buffer.alloc(0);

    function parseLine(chunk: Buffer): void {
      input = Buffer.concat([input, chunk]);
      if (input.length > DESKTOP_AUTOMATION_MAX_REQUEST_BYTES) {
        socket.removeListener('data', parseLine);
        socket.end(`${JSON.stringify(failure('INVALID_REQUEST', 'Request exceeds the local command size limit.'))}\n`);
        return;
      }
      const end = input.indexOf(10);
      if (end === -1) return;
      socket.removeListener('data', parseLine);
      let value: unknown;
      try { value = JSON.parse(input.subarray(0, end).toString('utf8')); } catch { /* validated below */ }
      const parsed = DesktopAutomationSocketRequestSchema.safeParse(value);
      if (!parsed.success || input.subarray(end + 1).toString('utf8').trim()) {
        socket.end(`${JSON.stringify(failure('INVALID_REQUEST', 'Unknown command or invalid parameters.'))}\n`);
        return;
      }
      if (!timingSafeEqual(Buffer.from(parsed.data.credential, 'hex'), secret)) {
        socket.end(`${JSON.stringify(failure('UNAUTHORIZED', 'The desktop session credential does not match.'))}\n`);
        return;
      }
      const command = parsed.data.command;
      const identity = { sessionId, protocol: DESKTOP_AUTOMATION_PROTOCOL, appVersion: options.appVersion };
      const reply = (result: DesktopAutomationResult) => socket.end(`${JSON.stringify(result)}\n`);
      if (command.name === 'session.info') {
        reply({ ok: true, data: identity });
        return;
      }
      if (command.name === 'fla.inspect.start' || command.name === 'fla.inspect.status' || command.name === 'fla.inspect.cancel') {
        const jobs = options.flaInspection;
        if (!jobs) reply(failure('UNAVAILABLE', 'The formal FLA inspector is unavailable.'));
        else if (command.name === 'fla.inspect.start') reply(jobs.start(command.sourcePath));
        else if (command.name === 'fla.inspect.status') reply(jobs.status(command.jobId, command.offset ?? 0, command.limit ?? 25));
        else reply(jobs.cancel(command.jobId));
        return;
      }
      const window = options.getWindow();
      const readyWindow = window && !window.isDestroyed() && !window.webContents.isLoadingMainFrame() ? window : null;
      if (command.name === 'capabilities' || command.name === 'help') {
        const availabilityScope = 'command-entry'; // Inputs, targets and revision are still checked at execution.
        let describe: (context: EditorAvailability) => DesktopAutomationResult;
        if (command.name === 'capabilities') {
          describe = context => ({ ok: true, data: { ...identity, availabilityScope,
            commands: [...commandOptions.keys()].map(name => describeCommand(name, context, Boolean(options.flaInspection))) } });
        } else {
          const schema = commandOptions.get(command.command);
          if (!schema) {
            reply(failure('INVALID_REQUEST', 'Unknown command. Call capabilities to list this version’s commands.'));
            return;
          }
          try {
            const jsonSchema = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any', target: 'draft-2020-12' });
            const examples = commandExamples(command.command, schema);
            describe = context => ({ ok: true, data: { ...identity, availabilityScope, command: command.command,
              ...describeCommand(command.command, context, Boolean(options.flaInspection)), schema: jsonSchema, ...(examples.length ? { examples } : {}) } });
          } catch {
            reply(failure('COMMAND_FAILED', 'The command schema could not be described by this build.'));
            return;
          }
        }
        if (!readyWindow) reply(describe(null));
        else dispatch(readyWindow, { name: 'query', target: { kind: 'project' } },
          AVAILABILITY_PROBE_TIMEOUT_MS, result => {
            const context = DesktopAutomationAvailabilityContextSchema.safeParse(result.ok ? result.data.desktopAvailability : undefined);
            return describe(context.success ? context.data : undefined);
          });
        return;
      }
      if (!readyWindow) {
        reply(failure('UNAVAILABLE', 'The desktop editor window is unavailable.'));
        return;
      }
      if (command.name === 'asset.import' && !options.importAssets) {
        reply(failure('UNAVAILABLE', 'Asset import is unavailable in this session.'));
        return;
      }
      if (command.name === 'resource.source' && !options.selectResourceSource) {
        reply(failure('UNAVAILABLE', 'Cross-project source selection is unavailable in this session.'));
        return;
      }
      dispatch(readyWindow, command);

      function dispatch(target: BrowserWindow, command: DesktopAutomationRendererRequest['command'],
        timeoutMs = DESKTOP_AUTOMATION_TIMEOUT_MS,
        projectResult?: (result: DesktopAutomationResult) => DesktopAutomationResult): void {
        const requestId = randomUUID();
        const deadlineMs = Date.now() + timeoutMs;
        const timer = setTimeout(() => complete(requestId, failure('TIMEOUT', 'The editor did not complete this request in time.')), timeoutMs);
        activeRequestId = requestId;
        pending.set(requestId, { socket, timer, deadlineMs, senderId: target.webContents.id, ...(projectResult ? { projectResult } : {}),
          ...((command.name === 'asset.import' || command.name === 'resource.source') && command.session.sessionId === sessionId ? { fileCommand: command } : {}) });
        try {
          target.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REQUEST, {
            requestId, sessionId, deadlineMs, appVersion: options.appVersion, command,
          });
        } catch {
          complete(requestId, failure('UNAVAILABLE', 'The desktop editor window closed.'));
        }
      }
    }

    socket.on('data', parseLine);
  });
  server.maxConnections = 32;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    server.on('error', () => { status = null; });
    const bound = server.address();
    if (typeof bound !== 'object' || !bound) throw new Error('Desktop automation socket has no address.');
    await writeFile(sessionFile, JSON.stringify({ protocol: DESKTOP_AUTOMATION_PROTOCOL, port: bound.port,
      credential: secret.toString('hex') }), { mode: 0o600, flag: 'wx' });
    status = { protocol: DESKTOP_AUTOMATION_PROTOCOL, appVersion: options.appVersion, sessionFile, cliFile: options.cliFile };
  } catch (error) {
    server.close();
    for (const socket of sockets) socket.destroy();
    throw error;
  }

  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS, (event, value: unknown) =>
    value === undefined && trustedSender(event) ? status : null);
  options.ipcMain.handle(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT, async (event, value: unknown) => {
    if (!trustedSender(event)) throw new Error('The desktop import sender is unavailable.');
    const { requestId, projectRoot } = DesktopAutomationImportGrantSchema.parse(value);
    const request = pending.get(requestId);
    if (!request?.fileCommand || request.senderId !== event.sender.id ||
        request.socket.destroyed || Date.now() >= request.deadlineMs) {
      throw new Error('No active desktop asset import request.');
    }
    const command = request.fileCommand;
    delete request.fileCommand; // Consume before work begins, even if it fails.
    if (command.name === 'asset.import' && options.importAssets) {
      return AssetImportResponseSchema.parse(await options.importAssets(projectRoot, command));
    }
    if (command.name === 'resource.source' && options.selectResourceSource) {
      return ProjectResourceImportChooseResponseSchema.parse(await options.selectResourceSource(projectRoot, command));
    }
    throw new Error('No active desktop asset import request.');
  });
  options.ipcMain.on(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, onReply);
  return () => {
    status = null;
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS);
    options.ipcMain.removeHandler(IPC_CHANNELS.DESKTOP_AUTOMATION_IMPORT);
    options.ipcMain.removeListener(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, onReply);
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    options.flaInspection?.close();
    for (const socket of sockets) socket.destroy();
    server.close();
    try { unlinkSync(sessionFile); } catch { /* A stopped listener never accepts the orphaned credential. */ }
  };
}
