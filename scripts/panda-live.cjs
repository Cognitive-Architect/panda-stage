#!/usr/bin/env node
const fs = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const { constants, existsSync } = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const LIBRARY_BOARD_CHECKPOINT_LIMIT = 256 * 1024;
const LOCAL_SHORT_REQUEST_LIMIT = 64 * 1024;
const LOCAL_PRODUCTION_REQUEST_LIMIT = 256 * 1024;
const LIBRARY_BOARD_BUSY_WAIT_MS = 15_000;
const isInspectionBusy = result => !result.ok && result.code === 'UNAVAILABLE' &&
  result.message === 'Another desktop FLA inspection is running.';
const SESSION_FILENAME = /^desktop-automation-([a-f0-9-]{36})\.json$/u;

// Keep three seconds past Main's deadline for the final receipt, including
// the two-minute batch budget for Graphic drawings or sequence publication.
function commandTimeoutMs({ name, action, mode }) {
  if (name === 'episode.compile' && mode === 'create') return 123_000;
  if (name === 'library.shelf' && ['relocate', 'backup', 'restore'].includes(action?.type)) return 63_000;
  if (name === 'fla.graphic.import' || name === 'fla.sequence.import') return 120_000 + 23_000;
  if (name === 'project.open' || name === 'project.save') return 63_000;
  return name === 'dialogue.alignment.inspect' ? 68_000 : 23_000;
}

function call(port, request, timeout = commandTimeoutMs(request.command)) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setEncoding('utf8');
    socket.setTimeout(timeout);
    let response = '';
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', chunk => { response += chunk; });
    socket.once('timeout', () => socket.destroy(Object.assign(new Error('Desktop command timed out.'), { code: 'ETIMEDOUT' })));
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolve(JSON.parse(response)); } catch { reject(new Error('The desktop editor returned an invalid result.')); }
    });
  });
}

// The installed bootstrap stays alive; each request still uses the formal local dispatcher.
function streamTransport(descriptor) {
  let socket, active, changeToken, observationWait = false;
  let chunks = [], bytes = 0;
  const clear = () => { chunks = []; bytes = 0; };
  function disconnect(link, error) {
    if (link !== socket) return;
    socket = undefined;
    clear();
    if (active) {
      const { id, reject, timer, trace, sent } = active;
      active = undefined;
      clearTimeout(timer);
      reject(Object.assign(error, { wireRequestId: id, sent,
        timing: trace(error.code === 'ETIMEDOUT' ? 'timeout' : 'disconnected') }));
    }
    link.destroy();
  }

  function connect() {
    const link = net.createConnection({ host: '127.0.0.1', port: descriptor.port });
    socket = link;
    link.once('connect', () => {
      if (link === socket) active?.send();
    });
    link.on('error', error => disconnect(link, error));
    link.on('close', () => disconnect(link, new Error('Desktop connection closed.')));
    link.on('data', chunk => {
      if (socket !== link) return;
      try {
        if (!active || bytes + chunk.length > 64 * 1024 * 1024) throw new Error('Unexpected or oversized desktop reply.');
        const end = chunk.indexOf(10);
        bytes += chunk.length;
        if (end === -1) { chunks.push(chunk); return; }
        if (end !== chunk.length - 1) throw new Error('Unexpected extra desktop reply.');
        chunks.push(chunk.subarray(0, end));
        const frame = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (frame.id !== active.id || typeof frame.result?.ok !== 'boolean') throw new Error('Desktop reply does not match the request.');
        observationWait = frame.observationWait === true;
        changeToken = typeof frame.changeToken === 'string' ? frame.changeToken : undefined;
        const { id, resolve, timer, trace } = active;
        active = undefined;
        clearTimeout(timer);
        clear();
        if (['UNAUTHORIZED', 'INVALID_REQUEST'].includes(frame.result.code)) disconnect(link, new Error('Request rejected.'));
        resolve({ result: frame.result.outcomeUnknown ? { ...frame.result, wireRequestId: id } : frame.result,
          timing: { ...trace('received'), ...frame.timing } });
      } catch (error) {
        disconnect(link, error);
      }
    });
    return link;
  }

  return {
    get observationWait() { return observationWait; },
    get changeToken() { return changeToken; },
    send(command, timings, waitForObservationMs, waitForChangeMs, continuation) {
      const waitForChange = changeToken && waitForChangeMs ? { since: changeToken, timeoutMs: waitForChangeMs } : undefined;
      const wait = waitForChange?.timeoutMs ?? waitForObservationMs;
      const id = randomUUID();
      const frame = JSON.stringify({ protocol: descriptor.protocol, credential: descriptor.credential, stream: { id, timings, waitForObservationMs, waitForChange }, command, continuation });
      const length = Buffer.byteLength(frame);
      if (continuation ? (!socket || length > 384 * 1024) : length + 1 > 64 * 1024) return Promise.resolve({
        result: { ok: false, code: 'INVALID_REQUEST', message: 'Request exceeds the local command size limit.' },
      });
      if (active) throw new Error('A stream request is already in flight.');
      const started = performance.now();
      const connected = Boolean(socket);
      const link = socket ?? connect();
      return new Promise((resolve, reject) => {
        const timeoutMs = (wait ?? 0) + commandTimeoutMs(command);
        const timer = setTimeout(() => disconnect(link, Object.assign(new Error('Desktop command timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
        let connectMs;
        const trace = transport => ({
          elapsedMs: performance.now() - started, reusedConnection: connected,
          ...(connectMs !== undefined && { connectMs }),
          ...(timings && { wireRequestId: id, command: command.name, transport, timeoutMs }),
        });
        active = { id, resolve, reject, timer, trace, sent: false, send() {
          if (!connected && timings) connectMs = performance.now() - started;
          active.sent = true;
          if (continuation) {
            const packet = Buffer.alloc(length + 4);
            packet.writeUInt32BE(length);
            packet.write(frame, 4);
            link.write(packet);
          } else link.write(frame + '\n');
        } };
        if (connected) active.send();
      });
    },
    close() { if (socket) disconnect(socket, new Error('CLI stream finished.')); },
  };
}

async function* streamLines(input) {
  let pieces = [], size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      size += part.length;
      if (size > LOCAL_PRODUCTION_REQUEST_LIMIT) throw new Error('Stream input line exceeds the production request size limit.');
      pieces.push(part);
      if (newline < 0) break;
      const line = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces));
      pieces = [];
      size = 0;
      if (line.trim()) yield line;
      start = end + 1;
    }
  }
  if (size > 0) throw new Error('A stream request must end with a newline.');
}

function writeResult(output, result) {
  return new Promise((resolve, reject) => {
    output.write(JSON.stringify(result) + '\n', error => error ? reject(error) : resolve());
  });
}

const rehearsalFrozenRevisionActions = new Set(['batch-status', 'sequence-status']);
const rehearsalRevisionActions = new Set(['start', 'style-sound-start', 'style-gaze-start', 'style-scene-start', 'ensemble-rhythm-start', 'start-sequence', 'sequence-retain', 'sequence-recall', 'sequence-continue', 'sequence-prepare-new', 'sequence-list', 'sequence-discard', 'start-batch', 'batch-advance', 'batch-rebuild', 'confirm', 'extract-motion', 'retain', 'resume', 'discard-draft', 'list-drafts', 'observe', 'artwork-return-impact']);

function withBoundProject(request, bound) {
  if (!bound || 'session' in request || 'expectedRevision' in request || 'snapshot' in request ||
      (request.name === 'rehearsal' && request.action && typeof request.action === 'object' && 'expectedRevision' in request.action)) {
    throw new Error('Use an explicit bind first, or pass explicit guards without useBoundProject.');
  }
  if (request.name === 'query') {
    return { ...request, snapshot: { ...bound.session, revision: bound.revision } };
  }
  if (request.name === 'rehearsal') {
    return { ...request, session: bound.session,
      ...(rehearsalRevisionActions.has(request.action?.kind) ?
        { action: { ...request.action, expectedRevision: bound.revision } } : {}) };
  }
  return { ...request, session: bound.session, expectedRevision: bound.revision };
}

const watchedReceiptCommands = new Set(['job.status', 'production.status', 'library.inspect.queue']);
const activeReceiptStatuses = new Set(['pending', 'running', 'cancelling']);
const settledReceiptStatuses = new Set(['completed', 'failed', 'cancelled', 'partial', 'unknown']);

function receiptWatcher(descriptor, command, id, intervalMs, timeoutMs, emit, release, timings) {
  const transport = streamTransport(descriptor);
  let paused, deadline, stopped = false, last, sequence = 0;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(paused);
    clearTimeout(deadline);
    transport.close();
    release();
  }
  async function notify(state, result, timing) {
    if (stopped) return;
    if (state !== 'progress') stop();
    await emit({ id, event: 'receipt', state, sequence: ++sequence, result, ...(timings && timing && { timing }) });
  }
  async function poll() {
    try {
      const { result, timing } = await transport.send(command, timings,
        transport.observationWait && !transport.changeToken ? timeoutMs : undefined, timeoutMs);
      if (stopped) return;
      const status = result.data?.status;
      if (!result.ok) return await notify('unavailable', result);
      // A verified restart envelope is actionable, but no work is running.
      // Preserve the eligible/conditional units and release the watch without dispatching them.
      if ((command.name === 'production.status' && status === 'interrupted' && result.data.durable === true) ||
          (command.name === 'library.inspect.queue' && ['stopped', 'budget-paused'].includes(status)) ||
          (result.data?.jobType === 'queue' && status === 'attention')) {
        return await notify('interrupted', result);
      }
      if (settledReceiptStatuses.has(status)) return await notify('settled', result, timing);
      if (!activeReceiptStatuses.has(status) &&
          !(result.data?.jobType === 'queue' && ['preparing', 'queued', 'paused'].includes(status)) &&
          !(command.name === 'library.inspect.queue' && ['queued', 'draining', 'foreground-paused'].includes(status)))
        return await notify('unavailable', { ok: false, code: 'UNAVAILABLE',
        message: 'Unrecognized formal receipt state. Read its status directly before deciding on recovery.' });
      const snapshot = JSON.stringify(result);
      if (snapshot !== last) {
        last = snapshot;
        await notify('progress', result);
      }
      if (stopped) return;
      if (transport.changeToken || transport.observationWait) void poll();
      else paused = setTimeout(() => void poll(), intervalMs);
    } catch {
      if (stopped) return;
      await notify('unavailable', { ok: false, code: 'UNAVAILABLE',
        message: 'Could not read the original receipt. Verify its status or reconcile; no operation was repeated.' }).catch(stop);
    }
  }
  return {
    start() {
      deadline = setTimeout(() => {
        // Stop observation even if a poll or stdout write is still in flight.
        stop();
        void emit({ id, event: 'receipt', state: 'expired', sequence: ++sequence, result: { ok: false, code: 'TIMEOUT',
          message: 'The local watch ended. The formal job was not stopped; read its current status.' } }).catch(() => undefined);
      }, timeoutMs);
      void poll();
    },
    stop,
  };
}

const scopedProjectionKinds = new Set(['shot', 'object']);
const projectionUnavailable = message => ({ ok: false, code: 'UNAVAILABLE', message });

function projectionWatcher(descriptor, command, id, intervalMs, timeoutMs, emit, release, delta = false, resumeFrom) {
  const transport = streamTransport(descriptor);
  const { revision, ...identity } = command.snapshot;
  const scoped = scopedProjectionKinds.has(command.target.kind);
  let pending, deadline, stopped = false, last, lastHeader, sequence = 0;
  let lastRevision = resumeFrom?.revision ?? -1, lastToken = resumeFrom?.contextToken;
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(pending);
    clearTimeout(deadline);
    transport.close();
    release();
  }
  async function read(guard) {
    const target = delta ? { ...command.target, incremental: lastToken ? { since: lastToken } : {} } : command.target;
    const { result } = await transport.send({ ...command, snapshot: guard, target }, false, undefined, timeoutMs);
    if (!result.ok) return result;
    const actual = result.data;
    const scope = actual?.session;
    const projectionMatches = scoped
      ? command.target.kind === 'shot' ? actual?.shot?.id === command.target.shotId
        : actual?.shotId === command.target.shotId && actual?.object?.id === command.target.layerId
      : (actual?.contextMode === 'snapshot' || (delta && actual?.contextMode === 'delta' &&
          lastToken && actual.baseContextToken === lastToken && actual.baseRevision === lastRevision)) &&
        actual.sections && typeof actual.sections === 'object' && !Array.isArray(actual.sections) &&
        (!delta || actual.contextToken === null || typeof actual.contextToken === 'string');
    if (!scope || scope.sessionId !== identity.sessionId || scope.projectId !== identity.projectId ||
        scope.instanceId !== identity.instanceId || !Number.isSafeInteger(actual.revision) ||
        actual.revision < lastRevision || (guard.revision !== undefined && actual.revision !== guard.revision) ||
        !projectionMatches) {
      return { ok: false, code: 'STALE_SESSION', message: 'The projection no longer matches the selected Project snapshot.' };
    }
    return result;
  }
  function accept(result) {
    if (scoped) {
      const { shot, object, camera, revision } = result.data;
      const encoded = JSON.stringify({ shot, object, camera });
      const changed = encoded !== last;
      last = encoded;
      lastRevision = revision;
      return changed;
    }
    const { contextMode, contextToken, sections, ...header } = result.data;
    delete header.baseRevision;
    delete header.baseContextToken;
    const encoded = JSON.stringify(result);
    const encodedHeader = JSON.stringify(header);
    const changed = contextMode === 'delta'
      ? encodedHeader !== lastHeader || Object.keys(sections).length > 0 || contextToken !== lastToken
      : encoded !== last || lastToken !== contextToken;
    last = encoded;
    lastHeader = encodedHeader;
    lastRevision = header.revision;
    lastToken = contextToken;
    return changed;
  }
  async function terminal(state, result) {
    stop();
    await emit({ id, event: 'projection', state, result, ...(scoped && { sequence: ++sequence }) });
  }
  async function poll() {
    try {
      const result = await read(identity);
      if (stopped) return;
      if (!result.ok) return await terminal('unavailable', result);
      if (accept(result)) await emit({ id, event: 'projection', state: 'updated', result, ...(scoped && { sequence: ++sequence }) });
      if (!stopped) {
        if (transport.changeToken) void poll();
        else pending = setTimeout(() => void poll(), intervalMs);
      }
    } catch {
      if (!stopped) await terminal('unavailable', projectionUnavailable(
        'Could not read the original Project projection; it was not rebound.')).catch(stop);
    }
  }
  return {
    async prime() {
      try {
        const result = await read({ ...identity, ...(revision === undefined ? {} : { revision }) });
        if (result.ok) accept(result);
        else stop();
        return result;
      } catch {
        stop();
        return projectionUnavailable('Could not verify the initial Project projection.');
      }
    },
    start() {
      if (stopped) return;
      deadline = setTimeout(() => {
        if (!stopped) void terminal('expired', { ok: false, code: 'TIMEOUT', message: 'The local Project watch ended.' }).catch(stop);
      }, timeoutMs);
      if (transport.changeToken) void poll();
      else pending = setTimeout(() => void poll(), intervalMs);
    },
    stop,
  };
}

const parallelStreamReads = new Set(['query', 'state', 'session.info', 'capabilities', 'job.status']);
const MAX_PARALLEL_STREAM_READS = 4;
const watchTiming = {
  intervalMs: { default: 500, minimum: 250, maximum: 10_000, type: 'integer' },
  timeoutMs: { default: 300_000, minimum: 1_000, maximum: 1_800_000, type: 'integer' },
};
const validWatchTiming = (value, rule) => Number.isSafeInteger(value) && value >= rule.minimum && value <= rule.maximum;
const timingRange = rule => `${rule.minimum}–${rule.maximum}`;
const streamHelp = {
  name: 'stream',
  startup: 'The Windows bundled launcher starts its own editor only when no desktop session is live and no session option was given. Other launches require a live session.',
  framing: 'One UTF-8 JSON request per line: {id,command,timings?,useBoundProject?,parallelRead?}. Read replies by id; EOF closes the client.',
  limits: { lineBytes: LOCAL_SHORT_REQUEST_LIMIT, productionSubmitLineBytes: LOCAL_PRODUCTION_REQUEST_LIMIT,
    episodeCompileCreateLineBytes: LOCAL_PRODUCTION_REQUEST_LIMIT,
    episodeCompileEditorLineBytes: LOCAL_PRODUCTION_REQUEST_LIMIT,
    productionStagedScriptBytes: LOCAL_PRODUCTION_REQUEST_LIMIT, productionChunkBytes: 24 * 1024,
    note: 'Only production.submit, episode.compile create submit or V2 plan/apply may exceed the ordinary line limit. The client chunks the script, creation action or editor sheet, never media bytes. Ordinary requests remain 64 KiB. Negotiated staging may combine the same chunks in one length-prefixed upload.' },
  parallelReads: { option: 'parallelRead:true', limit: MAX_PARALLEL_STREAM_READS, commands: [...parallelStreamReads],
    ordering: 'Explicit unbound reads may return out of order by request ID. All other requests wait for prior reads and preserve input order.' },
  commands: {
    sessions: { name: 'sessions', parameters: 'None. Lists verified live desktop sessions.' },
    'inspect-session': { name: 'inspect-session', parameters: 'sessionId. Reads that session without binding.' },
    bind: { name: 'bind', parameters: 'projectId, instanceId, and sessionId for explicit recovery. Never opens a Project.' },
    watch: { name: 'watch',
      updates: 'Waits for change notifications when supported. Older sessions use intervalMs.',
      parameters: `Exactly one of status (job.status, production.status or library.inspect.queue with action:{type:"status",batchId}) or projection (production-context, shot or object query). Only production-context supports delta and resumeFrom: delivery:"delta", resumeFrom:{contextToken,revision} for delta reconnection; shot and object use snapshots. Optional integer milliseconds: intervalMs ${timingRange(watchTiming.intervalMs)} (default ${watchTiming.intervalMs.default}), timeoutMs ${timingRange(watchTiming.timeoutMs)} (default ${watchTiming.timeoutMs.default}).`,
      ...watchTiming },
    unwatch: { name: 'unwatch', parameters: 'watchId. Stops observing without cancelling a formal job.' },
  },
};
const streamHelpResult = () => ({ ok: true, data: streamHelp });

async function runStream(descriptor, findSessions, input, output, startupTiming) {
  let transport = streamTransport(descriptor);
  const watches = new Map();
  const idleReads = [];
  function closeReads() { for (const connection of idleReads.splice(0)) connection.close(); }
  function stopWatches() { for (const watch of watches.values()) watch.stop(); }
  let needsRebind = false;
  let bound;
  let first = true;
  async function recovery() {
    needsRebind = true;
    bound = undefined;
    stopWatches();
    closeReads();
    transport.close();
    try {
      const sessions = (await findSessions()).map(session => session.info);
      return { status: sessions.length ? 'bind-required' : 'no-live-session', sessions };
    } catch {
      return { status: 'discovery-failed' };
    }
  }
  async function inspectSession(sessionId, timings, adopt) {
    const selectionStarted = timings ? performance.now() : undefined;
    const selected = (await findSessions()).find(session => session.info.sessionId === sessionId);
    const selectionDiscoveryMs = selectionStarted === undefined ? undefined : performance.now() - selectionStarted;
    if (!selected) return { result: { ok: false, code: 'SESSION_REQUIRED', message: 'The explicitly selected desktop session is no longer live.' } };
    const candidate = streamTransport(selected.descriptor);
    try {
      const answer = await candidate.send({ name: 'query', target: { kind: 'project' } }, timings);
      // Never install a discovered endpoint without rechecking all requested identities.
      if (answer.result.ok && adopt?.(answer.result.data)) {
        closeReads();
        transport.close();
        transport = candidate;
        descriptor = selected.descriptor;
        needsRebind = false;
      }
      return selectionDiscoveryMs === undefined ? answer : { ...answer, timing: { ...answer.timing, selectionDiscoveryMs } };
    } catch {
      return { result: { ok: false, code: 'UNAVAILABLE', message: 'Could not query the explicitly selected desktop session.' } };
    } finally {
      if (transport !== candidate) candidate.close();
    }
  }
  const parallel = new Map();
  let outputError;
  let parallelRecovery;
  const drain = async () => {
    await Promise.all(parallel.values());
    parallelRecovery = undefined;
    if (outputError) throw outputError;
  };

  async function dispatchParallel(frame, includeStartup) {
    const readTransport = idleReads.pop() ?? streamTransport(descriptor);
    try {
      let answer;
      if (needsRebind) {
        answer = { result: { ok: false, code: 'SESSION_REQUIRED', message: 'Verify and bind the intended desktop session first.' } };
      } else {
        try {
          answer = await readTransport.send(frame.command, frame.timings === true);
          if (answer.result.code === 'UNAUTHORIZED') answer.recovery = await (parallelRecovery ??= recovery());
        } catch {
          // The expendable read socket can fail while the original editor
          // binding and its watchers remain healthy. Only explicit auth
          // rejection above invalidates shared state.
          answer = { result: { ok: false, code: 'UNAVAILABLE', message: 'Could not read the selected desktop. No command was repeated.' } };
        }
      }
      await writeResult(output, { id: frame.id, ...answer, ...(includeStartup && answer.timing
        ? { timing: { ...answer.timing, ...startupTiming } } : {}) });
    } finally {
      if (needsRebind || idleReads.length >= MAX_PARALLEL_STREAM_READS) readTransport.close();
      else idleReads.push(readTransport);
    }
  }

  try {
    for await (const line of streamLines(input)) {
      let parsed;
      try { parsed = JSON.parse(line); } catch { /* existing serial error receipt handles invalid JSON */ }
      if (parsed?.parallelRead === true) {
        const id = typeof parsed.id === 'string' && parsed.id.length <= 128 && parsed.id || null;
        if (id && parallel.has(id)) {
          await parallel.get(id);
          await writeResult(output, { id, result: { ok: false, code: 'CLI_ERROR', message: 'A parallel read already used this in-flight ID.' } });
        } else if (!id || Buffer.byteLength(line) > LOCAL_SHORT_REQUEST_LIMIT || !parsed.command || Array.isArray(parsed.command) || !parallelStreamReads.has(parsed.command.name) ||
            watches.has(id) || (parsed.timings !== undefined && typeof parsed.timings !== 'boolean') ||
            (parsed.useBoundProject !== undefined && parsed.useBoundProject !== false) ||
            Object.keys(parsed).some(key => !['id', 'command', 'timings', 'useBoundProject', 'parallelRead'].includes(key))) {
          await writeResult(output, { id, result: { ok: false, code: 'CLI_ERROR',
            message: 'parallelRead only accepts an explicit unbound query, state, session.info, capabilities or job.status with a unique request ID.' } });
        } else {
          if (parallel.size >= MAX_PARALLEL_STREAM_READS) await Promise.race(parallel.values());
          if (outputError) throw outputError;
          const includeStartup = first && parsed.timings === true;
          first = false;
          parallel.set(id, dispatchParallel(parsed, includeStartup).catch(error => { outputError ??= error; })
            .finally(() => parallel.delete(id)));
        }
        continue;
      }
      if (parallel.size || parallelRecovery) await drain();
      let id = null, response, startWatch;
      try {
        if (parsed && typeof parsed.id === 'string' && parsed.id.length <= 128) id = parsed.id;
        if (!id || !parsed.command || Array.isArray(parsed.command) ||
          typeof parsed.command.name !== 'string' ||
          Object.keys(parsed).some(key => !['id', 'command', 'timings', 'useBoundProject', 'parallelRead'].includes(key)) ||
          (parsed.parallelRead !== undefined && parsed.parallelRead !== false) ||
          (parsed.timings !== undefined && typeof parsed.timings !== 'boolean') ||
          (parsed.useBoundProject !== undefined && typeof parsed.useBoundProject !== 'boolean')) throw new Error('Expected {id,command,timings?,useBoundProject?}.');

        const request = normalizeEpisode(parsed.command);
        if (Buffer.byteLength(line) > LOCAL_SHORT_REQUEST_LIMIT && request.name !== 'production.submit' && !isEpisodeSubmission(request)) {
          throw new Error('Only production.submit or episode.compile create submit or V2 plan/apply may exceed the short stream line limit.');
        }
        const isBind = request.name === 'bind';
        let answer;
        if (watches.has(id)) throw new Error('The request ID is already used by an active watch.');
        if (request.name === 'help' && request.command === 'stream') {
          if (parsed.useBoundProject || Object.keys(request).length !== 2) throw new Error('Use help stream without a Project binding or additional parameters.');
          answer = { result: streamHelpResult() };
        } else if (request.name === 'watch') {
          const { status, projection, delivery, resumeFrom, intervalMs = watchTiming.intervalMs.default, timeoutMs = watchTiming.timeoutMs.default } = request;
          if (Object.keys(request).some(key => !['name', 'status', 'projection', 'delivery', 'resumeFrom', 'intervalMs', 'timeoutMs'].includes(key)) ||
              Boolean(status) === Boolean(projection) || (delivery !== undefined && (!projection || delivery !== 'delta')) ||
              !validWatchTiming(intervalMs, watchTiming.intervalMs) || !validWatchTiming(timeoutMs, watchTiming.timeoutMs)) {
            throw new Error(`watch requires exactly one receipt status or Project projection, integer intervalMs ${timingRange(watchTiming.intervalMs)}, timeoutMs ${timingRange(watchTiming.timeoutMs)}.`);
          }
          if (resumeFrom !== undefined && (delivery !== 'delta' || !resumeFrom || typeof resumeFrom !== 'object' ||
              Array.isArray(resumeFrom) || Object.keys(resumeFrom).some(key => key !== 'contextToken' && key !== 'revision') ||
              typeof resumeFrom.contextToken !== 'string' ||
              !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(resumeFrom.contextToken) ||
              !Number.isSafeInteger(resumeFrom.revision) || resumeFrom.revision < 0)) {
            throw new Error('resumeFrom requires delta delivery and the same projection’s prior contextToken and revision.');
          }
          if (needsRebind) answer = { result: { ok: false, code: 'SESSION_REQUIRED', message: 'Verify then bind the intended session before watching.' } };
          else if (watches.size >= 4) answer = { result: { ok: false, code: 'UNAVAILABLE', message: 'At most four watches may be active.' } };
          else if (projection) {
            const query = parsed.useBoundProject ? withBoundProject(projection, bound) : projection;
            const scoped = scopedProjectionKinds.has(query.target?.kind);
            if (query.name !== 'query' || (!scoped && query.target?.kind !== 'production-context') ||
                query.target.incremental !== undefined || !query.snapshot || (scoped && delivery !== undefined) ||
                Object.keys(query).some(key => !['name', 'snapshot', 'target'].includes(key))) {
              throw new Error('watch projection requires a production-context, shot or object query with a snapshot identity or useBoundProject. Only production-context supports delta.');
            }
            const watch = projectionWatcher(descriptor, query, id, intervalMs, timeoutMs,
              frame => writeResult(output, frame), () => watches.delete(id), delivery === 'delta', resumeFrom);
            const initial = await watch.prime();
            if (!initial.ok) answer = { result: initial };
            else {
              watches.set(id, watch);
              startWatch = watch.start;
              answer = { result: { ok: true, data: { watching: id, kind: 'projection', initial: initial.data, ...(scoped && { sequence: 0 }) } } };
            }
          } else {
            if (parsed.useBoundProject || !watchedReceiptCommands.has(status.name) ||
                (status.name === 'production.status' && 'unit' in status) ||
                (status.name === 'library.inspect.queue' && (status.action?.type !== 'status' ||
                  typeof status.action.batchId !== 'string' || Object.keys(status.action).some(key => !['type', 'batchId'].includes(key)) ||
                  Object.keys(status).some(key => !['name', 'action'].includes(key))))) {
              throw new Error('watch status only accepts a formal job.status, production.status summary or one library inspection batch status.');
            }
            const watch = receiptWatcher(descriptor, status, id, intervalMs, timeoutMs, frame => writeResult(output, frame), () => watches.delete(id), parsed.timings === true);
            watches.set(id, watch);
            startWatch = watch.start;
            answer = { result: { ok: true, data: { watching: id, kind: 'receipt', sequence: 0 } } };
          }
        } else if (request.name === 'unwatch') {
          if (parsed.useBoundProject || Object.keys(request).length !== 2 || typeof request.watchId !== 'string') {
            throw new Error('unwatch requires a watchId and never cancels the formal job.');
          }
          const watch = watches.get(request.watchId);
          watch?.stop();
          answer = { result: { ok: true, data: { released: Boolean(watch) } } };
        } else if (request.name === 'sessions') {
          if (parsed.useBoundProject || Object.keys(request).length !== 1) throw new Error('sessions takes no parameters.');
          answer = { result: { ok: true, data: { sessions: (await findSessions()).map(session => session.info) } } };
        } else if (request.name === 'inspect-session') {
          if (parsed.useBoundProject || Object.keys(request).length !== 2 || typeof request.sessionId !== 'string' || !request.sessionId) {
            throw new Error('inspect-session requires a sessionId and does not bind it.');
          }
          answer = await inspectSession(request.sessionId, parsed.timings === true);
        } else {
          if (isBind) {
            if (parsed.useBoundProject || typeof request.projectId !== 'string' || !request.projectId ||
                !Number.isSafeInteger(request.instanceId) || request.instanceId < 0 ||
                (request.sessionId !== undefined && (typeof request.sessionId !== 'string' || !request.sessionId)) ||
                Object.keys(request).some(key => !['name', 'sessionId', 'projectId', 'instanceId'].includes(key))) {
              throw new Error('bind requires the explicitly selected projectId and instanceId, and sessionId when recovering.');
            }
            bound = undefined;
            if (request.sessionId !== undefined) {
              answer = await inspectSession(request.sessionId, parsed.timings === true, actual =>
                actual?.session?.sessionId === request.sessionId && actual.session.projectId === request.projectId &&
                actual.session.instanceId === request.instanceId && Number.isSafeInteger(actual.revision));
            }
          }
          if (!answer && needsRebind) {
            answer = { result: { ok: false, code: 'SESSION_REQUIRED',
              message: 'Run sessions, verify the intended Project, then bind with its sessionId, projectId and instanceId.' } };
          }
          if (!answer) {
            const command = isBind ? { name: 'query', target: { kind: 'project' } }
              : parsed.useBoundProject ? withBoundProject(request, bound) : request;
            const retryable = parallelStreamReads.has(command.name) ||
              ['help', 'production.status', 'production.reconcile', 'job.result.read'].includes(command.name);
            // Validate and stage the local envelope before beginning transport,
            // so a locally rejected command is never reported as an unknown write.
            const prepared = command.name === 'production.submit' ? prepareProductionSubmission(command)
              : isEpisodeSubmission(command) ? prepareEpisodeCompilation(command) : null;
            try {
              answer = prepared ? await submitOverStream(transport, prepared, parsed.timings === true)
                : await transport.send(command, parsed.timings === true);
            } catch (error) {
              if (retryable) {
                try { answer = await transport.send(command, parsed.timings === true); } catch (second) {
                  answer = { result: { ok: false, code: 'UNAVAILABLE', message: 'Could not query the original desktop connection.' },
                    timing: second.timing, recovery: await recovery() };
                }
                if (parsed.timings && answer.timing) answer.timing.retry = error.timing;
              } else if (error.sent === false) {
                answer = { timing: error.timing, result: { ok: false, code: 'UNAVAILABLE',
                  message: 'Could not connect. Command was not sent. Verify the selected desktop session.' } };
              } else {
                answer = { timing: error.timing, result: { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true,
                  wireRequestId: error.wireRequestId,
                  message: 'Connection ended before a receipt arrived. Verify the original operation or saved state; it was not repeated.' } };
              }
            }
            if (answer.result.outcomeUnknown) {
              if (parsed.useBoundProject || bound?.session.projectId === command.session?.projectId) bound = undefined;
              for (const key of ['operationId', 'generation', 'jobId']) {
                if (typeof command[key] === 'string' && !answer.result[key]) answer.result[key] = command[key];
              }
            }
            if (answer.result.code === 'UNAUTHORIZED') answer.recovery = await recovery();
          }

          if (isBind && answer.result.ok) {
            const actual = answer.result.data;
            if (actual?.session?.projectId !== request.projectId || actual?.session?.instanceId !== request.instanceId ||
                (request.sessionId !== undefined && actual.session.sessionId !== request.sessionId) ||
                !Number.isSafeInteger(actual?.revision)) {
              answer.result = { ok: false, code: 'STALE_SESSION', message: 'The selected Project instance is not active.' };
            } else {
              stopWatches();
              bound = { session: actual.session, revision: actual.revision };
            }
          } else if (bound && parsed.useBoundProject) {
            if (answer.result.code === 'STALE_SESSION' || answer.result.code === 'REVISION_CONFLICT' || answer.result.outcomeUnknown) bound = undefined;
            // Rehearsal status reports its frozen base revision, not the editor's latest revision.
            else if (!(request.name === 'rehearsal' && rehearsalFrozenRevisionActions.has(request.action?.kind)) &&
                answer.result.ok && Number.isSafeInteger(answer.result.data?.revision)) bound.revision = answer.result.data.revision;
          }
        }
        response = { id, ...answer, ...(parsed.timings && first && answer.timing ?
          { timing: { ...answer.timing, ...startupTiming } } : {}) };
      } catch (error) {
        response = { id, result: { ok: false, code: 'CLI_ERROR', message: error.message } };
      }
      first = false;
      await writeResult(output, response);
      startWatch?.();
    }
  } finally {
    try { await drain(); }
    finally { stopWatches(); closeReads(); transport.close(); }
  }
  return 0;
}

async function readStdin(maxBytes = 64 * 1024) {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > maxBytes) throw new Error('Command parameters are too large.');
  }
  return input;
}

function decodeProductionParameters(bytes) {
  // A lossy decode changes authored text before the upload digest is computed.
  // TextDecoder strips an optional initial UTF-8 BOM and rejects bad sequences.
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (cause) { throw new Error('Production parameters must be valid UTF-8.', { cause }); }
}

async function readProductionStdin(input, maxBytes) {
  const pieces = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    size += bytes.length;
    if (size > maxBytes) throw new Error('Command parameters are too large.');
    pieces.push(bytes);
  }
  return decodeProductionParameters(Buffer.concat(pieces, size));
}

async function readDescriptor(file) {
  const descriptor = JSON.parse(await fs.readFile(file, 'utf8'));
  const { protocol, port, credential } = descriptor;
  if (protocol !== 1 || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof credential !== 'string' || !/^[a-f0-9]{64}$/u.test(credential)) {
    throw new Error('Open the desktop tool drawer and copy the current session command.');
  }
  return { protocol, port, credential, processId: descriptor.processId };
}

function command(descriptor, name, params, timeout) {
  const { port, protocol, credential } = descriptor;
  return call(port, { protocol, credential, command: { ...params, name } }, timeout);
}

// A write is a separate explicit command. Never promote a contact sheet, a
// client's verdict or an unverified candidate to a native repair approval.
async function repairStoryboard(descriptor, params) {
  const { session, expectedRevision, shotId, frameIndex, contextShotId, expressionEventId,
    originalSha256, attemptId, protectedRanges, allowVerifiedRestore } = params;
  if (allowVerifiedRestore !== true || !Number.isSafeInteger(frameIndex) || frameIndex < 0 ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !shotId || !contextShotId ||
      shotId === contextShotId || !expressionEventId || !originalSha256 || !attemptId)
    return { ok: false, code: 'INVALID_REQUEST', message: 'An explicit bounded restore and its original identities are required.' };
  const receiptIds = { shotId, attemptId, observationJobId: randomUUID() };
  const send = async (name, args, timeout) => {
    try {
      const result = await command(descriptor, name, args, timeout);
      return result.ok ? result : { ...result, data: { ...receiptIds, ...result.data, allSucceeded: false } };
    } catch (error) {
      return { ok: false, code: error.code ?? 'UNAVAILABLE', message: error.message, outcomeUnknown: true,
        data: { ...receiptIds, allSucceeded: false } };
    }
  };
  const check = await send('observe.frames', {
    session, expectedRevision, jobId: receiptIds.observationJobId, shotId, samples: { kind: 'frames', frameIndexes: [frameIndex] },
    qa: { faceProbe: { expressionEventId, originalSha256, protectedRanges, allowVerifiedRestore } },
    storyboard: [{ shotId: contextShotId, frameIndex: 0 }], output: { width: 320, height: 180 },
  }, 93_000);
  if (!check.ok) return check;
  const target = check.data.shots?.[0];
  const probe = target?.qa?.faceCheck;
  const scope = probe?.scope;
  const pending = reason => ({ ok: true, data: { status: 'pending', reason, ...receiptIds, allSucceeded: false } });
  if (check.data.session?.sessionId !== session.sessionId || check.data.session.projectId !== session.projectId ||
      check.data.session.instanceId !== session.instanceId || check.data.revision !== expectedRevision ||
      target?.shotId !== shotId || target.frameIndex !== frameIndex || probe?.status !== 'candidate' ||
      scope?.shotId !== shotId || scope.expressionEventId !== expressionEventId || scope.originalSha256 !== originalSha256)
    return pending(probe?.reason ?? 'no-verified-original');
  const run = action => send('rehearsal', { session, action: { ...action, expectedRevision } });
  const opened = await run({ kind: 'repair-start', scope: { ...scope, allowVerifiedRestore } });
  if (!opened.ok) return opened;
  const { setId, source, durableBudget } = opened.data;
  receiptIds.setId = setId;
  if (opened.data.status !== 'repair-ready' || !setId || source?.markerId !== expressionEventId ||
      source.shotId !== shotId || source.originalSha256 !== originalSha256 || !durableBudget ||
      durableBudget.stopped || durableBudget.consumed + 1 !== probe.round || probe.round > 2)
    return pending('scope-or-budget-changed');
  const trial = await run({ kind: 'repair-derive', setId, attemptId, attempt: { cause: 'restore-original-face' } });
  if (!trial.ok) return trial;
  if (trial.data.status !== 'repair-candidate') return { ...trial, data: { ...receiptIds, ...trial.data, allSucceeded: false } };
  const { faceComparison, candidate } = trial.data;
  Object.assign(receiptIds, { setId, candidateId: candidate?.id, jobId: faceComparison?.jobId });
  if (faceComparison?.kind !== 'observe' || faceComparison.setId !== setId ||
      faceComparison.shotId !== shotId || !candidate?.id || !faceComparison.jobId) return pending('no-bound-comparison');
  const admitted = await run(faceComparison);
  if (!admitted.ok) return admitted;
  const jobId = faceComparison.jobId;
  if (admitted.data.jobId !== jobId) return pending('comparison-changed');
  const deadline = performance.now() + scope.maxElapsedMs;
  while (performance.now() < deadline) {
    const receipt = await send('job.status', { jobId });
    if (!receipt.ok) return receipt;
    if (receipt.data.jobId !== jobId || receipt.data.revision !== expectedRevision ||
        receipt.data.setId !== setId || receipt.data.shotId !== shotId) break;
    // Main independently checks actual neighboring PNGs and the synchronized
    // soundtrack for this exact pair before one normal, undoable adoption.
    if (receipt.data.status === 'completed') {
      const result = await run({ kind: 'confirm', setId, candidateId: candidate.id,
        repairApproval: true, faceComparisonJobId: jobId });
      if (!result.ok) return result;
      return { ...result, data: { ...receiptIds, ...result.data,
        allSucceeded: result.data.status === 'confirmed' && result.data.changed === true } };
    }
    if (receipt.data.status !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return pending('comparison-unconfirmed');
}

// Normalize before the 64 KiB decision, including for persistent streams.
// Only the existing compilation transport may stage large V2 manifests.
function normalizeEpisode(command) {
  const { name, mode, sheet, action } = command;
  if (name !== 'episode.build' && name !== 'episode.patch') return command;
  const build = name === 'episode.build';
  if (build && mode === undefined) return { ...command, name: 'episode.produce' };
  if (build && mode === 'create' && (['status', 'cancel'].includes(action?.kind) ||
      (action?.kind === 'submit' && action.sheet?.version === 2 && action.sheet.operation === 'create')))
    return { ...command, name: 'episode.compile' };
  if ((mode === 'plan' || (!build && mode === 'apply')) && sheet?.version === 2 &&
      sheet.operation === (build ? 'create' : 'update')) return { ...command, name: 'episode.compile' };
  throw new Error('Use episode.build for creation and episode.patch plan/apply for V2 updates.');
}

function isEpisodeSubmission(command) {
  return command.name === 'episode.compile' && ((command.mode === 'create' && command.action?.kind === 'submit') ||
    ((command.mode === 'plan' || command.mode === 'apply') && command.sheet?.version === 2));
}

function prepareEpisodeCompilation(input) {
  const params = { ...input };
  delete params.name;
  const size = Buffer.byteLength(JSON.stringify(params));
  if (size > LOCAL_PRODUCTION_REQUEST_LIMIT) throw new Error('Command parameters are too large.');
  if (size <= 60 * 1024) return { params, name: 'episode.compile' };
  const editor = params.mode !== 'create';
  // Bind the entire edit, including its original revision. The upload ID is
  // transport-only; the native sheet keeps its own source and replay identity.
  const bytes = Buffer.from(JSON.stringify(editor ? params : params.action), 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const staged = editor ? { mode: 'staged', operationId: randomUUID(), digest,
    session: { ...params.session, purpose: 'episode.compile.' + params.mode, expectedRevision: params.expectedRevision } }
    : { ...params, action: { kind: 'submit-staged', digest } };
  if (Buffer.byteLength(JSON.stringify(staged)) > 60 * 1024) throw new Error('Episode compilation options are too large.');
  return { params: staged, bytes, digest, name: 'episode.compile' };
}

function prepareProductionSubmission(input) {
  // command name is determined by the CLI, not an arbitrary payload property.
  const params = { ...input };
  delete params.name;
  const size = Buffer.byteLength(JSON.stringify(params));
  if (size > LOCAL_PRODUCTION_REQUEST_LIMIT) throw new Error('Command parameters are too large.');
  if (size <= 60 * 1024) return { params };
  if (typeof params.script !== 'string' && params.script?.version !== 1 && !Array.isArray(params.script?.units)) {
    throw new Error('Production upload requires text or a version 1 structured script.');
  }
  const bytes = Buffer.from(JSON.stringify(params.script), 'utf8');
  if (bytes.length > LOCAL_PRODUCTION_REQUEST_LIMIT) throw new Error('Production script exceeds the staging size limit.');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const staged = { ...params, script: { staged: digest } };
  if (Buffer.byteLength(JSON.stringify(staged)) > 60 * 1024) throw new Error('Production options are too large.');
  return { params: staged, bytes, digest };
}

async function submitOverStream(transport, prepared, timings) {
  const send = (name, value, continuation) => transport.send({ ...value, name }, timings, undefined, undefined, continuation);
  if (!prepared.bytes) return submitProductionWith(send, prepared);
  // Never move a negotiated capability across connections, even for the same desktop.
  const info = await send('session.info', {});
  if (!info.result.ok) return info;
  const packed = info.result.data.packedStage === 'u32be-v1';
  try {
    return await submitProductionWith(send, prepared, packed);
  } catch (error) {
    if (!error.sent || !error.wireRequestId) throw error;
    // Do not replay an interrupted mutation. A transport ACK alone cannot
    // identify the exact saved content, so retain the original operation ID.
    const probe = await send('session.info', { wireRequestId: error.wireRequestId }).catch(() => null);
    const wireReceipt = probe?.result.ok && probe.result.data.sessionId === info.result.data.sessionId
      ? probe.result.data.wireReceipt : undefined;
    if (wireReceipt?.admitted === true && wireReceipt.command === 'episode.compile' &&
        prepared.name === 'episode.compile' && prepared.params.mode === 'create') {
      const { operationId, sessionId } = prepared.params;
      const status = await send('episode.compile', { mode: 'create', operationId, sessionId, action: { kind: 'status' } }).catch(() => null);
      if (status?.result.ok && status.result.data.operationId === operationId &&
          ['running', 'completed', 'failed', 'cancelled'].includes(status.result.data.status)) return status;
    }
    return { timing: error.timing, result: { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true,
      wireRequestId: error.wireRequestId, operationId: prepared.params.operationId, wireReceipt,
      message: 'No delivery receipt. Check the original operation before retrying. Nothing was replayed.' } };
  }
}

async function submitProductionWith(send, { params, bytes, digest, name = 'production.submit' }, packed = false) {
  if (!bytes) return send(name, params);
  const episode = name === 'episode.compile';
  const session = episode && params.mode === 'create' ? { sessionId: params.sessionId, purpose: 'episode.compile.create' } : params.session;
  const chunkSize = 24 * 1024;
  const count = Math.ceil(bytes.length / chunkSize);
  const started = performance.now();
  let stageRequests = 0;
  const chunks = Array.from({ length: count }, (_, index) =>
    bytes.subarray(index * chunkSize, (index + 1) * chunkSize).toString('base64'));
  for (let index = 0; index < (packed ? 1 : count); index++) {
    const answer = await send('production.stage', { session,
      operationId: params.operationId, ...(params.generation ? { generation: params.generation } : {}), index, count, digest,
      chunk: chunks[index],
    }, packed ? chunks.slice(1) : undefined);
    stageRequests++;
    if (!answer.result.ok) return answer;
    if (answer.result.data.status === 'submitted') break;
  }
  const stagedUploadMs = performance.now() - started;
  const answer = await send(name, params);
  if (answer.timing) answer.timing = { ...answer.timing, stagedUploadMs, stageRequests };
  return answer;
}

async function submitProduction(descriptor, params, name = 'production.submit') {
  const prepared = name === 'episode.compile' ? prepareEpisodeCompilation(params) : prepareProductionSubmission(params);
  if (prepared.bytes) {
    const transport = streamTransport(descriptor);
    try { return (await submitOverStream(transport, prepared)).result; }
    finally { transport.close(); }
  }
  const { result } = await submitProductionWith(async (name, value) => ({
    result: await command(descriptor, name, value),
  }), prepared);
  return result;
}

function isArsenalPreview() {
  return process.platform === 'win32' && Boolean(process.versions?.electron) &&
    path.win32.basename(process.execPath).toLowerCase() === 'panda stage arsenal.exe';
}

function defaultSessionDirs() {
  const home = os.homedir();
  const appData = process.platform === 'win32' ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  if (isArsenalPreview()) return [path.join(appData, 'Panda Stage Arsenal')];
  return ['Panda Stage', 'panda-stage'].map(name => path.join(appData, name));
}

async function discover(dir, deadline) {
  let files;
  try { files = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const candidates = files.filter(entry => entry.isFile() && SESSION_FILENAME.test(entry.name));
  const live = [];
  // Keep stale descriptors from serially delaying discovery and limit simultaneous handshakes.
  for (let offset = 0; offset < candidates.length; offset += 16) {
    const results = await Promise.all(candidates.slice(offset, offset + 16).map(async entry => {
      try {
        const descriptor = await readDescriptor(path.join(dir, entry.name));
        if (Number.isSafeInteger(descriptor.processId) && descriptor.processId > 0) {
          try { process.kill(descriptor.processId, 0); }
          catch (error) { if (error.code === 'ESRCH') return; }
        }
        // A packaged auto-start must resolve every candidate before deciding
        // that no editor (or just one editor) is live. Share one startup budget.
        const timeout = deadline === undefined ? 700 : Math.max(1, Math.ceil(deadline - performance.now()));
        const result = await command(descriptor, 'session.info', {}, timeout);
        const data = result.ok && result.data;
        if (data && data.protocol === descriptor.protocol &&
            data.sessionId === SESSION_FILENAME.exec(entry.name)[1] && typeof data.appVersion === 'string') {
          return { descriptor, processId: data.processId, editorReady: data.editorReady,
            info: { protocol: data.protocol, sessionId: data.sessionId, appVersion: data.appVersion } };
        }
      } catch (error) {
        if (deadline !== undefined && error.code === 'ETIMEDOUT') throw error;
        // Disconnected or stale local session.
      }
      return null;
    }));
    for (const session of results) if (session) live.push(session);
  }
  return live.sort((a, b) => a.info.sessionId.localeCompare(b.info.sessionId));
}

async function findLiveSessions(options) {
  const file = options['--session-file'];
  const folder = options['--session-dir'] ?? (file && path.dirname(path.resolve(file)));
  const sessions = (await Promise.all((folder ? [folder] : defaultSessionDirs()).map(dir => discover(dir)))).flat();
  if (file && !SESSION_FILENAME.test(path.basename(file))) {
    // Explicit custom descriptor paths still participate, but only after a live identity handshake.
    try {
      const descriptor = await readDescriptor(file);
      const result = await command(descriptor, 'session.info', {}, 700);
      const data = result.ok && result.data;
      if (data && data.protocol === descriptor.protocol &&
          typeof data.sessionId === 'string' && SESSION_FILENAME.test(`desktop-automation-${data.sessionId}.json`) &&
          typeof data.appVersion === 'string') {
        sessions.push({ descriptor, info: { protocol: data.protocol, sessionId: data.sessionId, appVersion: data.appVersion } });
      }
    } catch { /* Original custom descriptor is no longer usable. */ }
  }
  return [...new Map(sessions.map(session => [session.info.sessionId, session])).values()];
}

const visualCommands = ['library.preview', 'library.inspect.status', 'asset.image.read', 'animation.frame.read',
  'character.appearance.read', 'fla.inspect.preview.status', 'fla.inspect.parts.status', 'fla.inspect.parts.refetch'];

async function deliverImages(data, folder) {
  const formats = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'],
    ['image/gif', 'gif'], ['image/bmp', 'bmp']]);
  let directory;
  let count = 0;
  async function visit(item) {
    if (!item || typeof item !== 'object') return;
    const extension = formats.get(item.mimeType);
    const key = item.pngBase64 ? 'pngBase64' : 'bytesBase64';
    if (extension && typeof item[key] === 'string') {
      directory ??= await fs.mkdtemp(path.join(path.resolve(folder), 'panda-images-'));
      const file = path.join(directory, `${++count}.${extension}`);
      await fs.writeFile(file, Buffer.from(item[key], 'base64'), { flag: 'wx', mode: 0o600 });
      item.imagePath = file;
      delete item[key];
    }
    for (const child of Object.values(item)) await visit(child);
  }
  await visit(data);
}

const storyboardHelp = {
  name: 'observe.storyboard', limit: 12, requiresImageDir: true,
  parameters: 'session, expectedRevision, shotIds (1–12) or projectPage:{offset?,limit?} (ordered, limit 1–12); optional sampleLimit (2–12), frameIndexesByShot (1–12 exact frames per selected Shot), output, region, cameraMode, qaByShot:{shotId:{reviewedKeys?,review?:{key,verdict,notes?},exceptions?}}. Use eventOverview:true for one ranked event per Shot; repeat the whole request at the current revision, passing only actual reviews. Supply only keys already reviewed from a prior manifest. Matching Shots skip capture; this is not a delivery check. One exact frame per selected Shot across 2–12 Shots also produces a labelled overview PNG and missing-frame retry receipt.',
};
const htmlEscape = value => String(value).replace(/[&<>"']/gu, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// Match the installed resource layout independently of Node-mode vs packaged
// application bootstrap. Installed media must never use environment/PATH tools.
function resolveStoryboardMediaExecutable() {
  if (process.platform === 'win32') {
    const scriptDir = path.win32.dirname(__filename);
    const resourcesDir = path.win32.dirname(scriptDir);
    if (path.win32.basename(__filename).toLowerCase() === 'panda-live.cjs' &&
        path.win32.basename(scriptDir).toLowerCase() === 'automation' &&
        path.win32.basename(resourcesDir).toLowerCase() === 'resources') {
      return { executable: path.win32.join(resourcesDir, 'media', 'ffmpeg.exe'), installed: true };
    }
    const development = path.win32.resolve(scriptDir, '..', 'node_modules', '@ffmpeg-installer', 'win32-x64', 'ffmpeg.exe');
    return { executable: process.env.PANDA_STAGE_FFMPEG_PATH?.trim() || (existsSync(development) ? development : 'ffmpeg.exe'), installed: false };
  }
  return { executable: process.env.PANDA_STAGE_FFMPEG_PATH?.trim() || 'ffmpeg', installed: false };
}

// Derived overview only: the original observation PNGs stay untouched.
async function composeStoryboardOverview(dir, cells) {
  const { executable, installed } = resolveStoryboardMediaExecutable();
  const fontSource = process.platform === 'win32'
    ? path.join(process.env.WINDIR || 'C:/Windows', 'Fonts', 'arial.ttf')
    : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const fontFile = path.join(dir, '.overview-font.ttf');
  const target = path.join(dir, 'overview.png');
  const columns = Math.min(3, cells.length);
  const rows = Math.ceil(cells.length / columns);
  const args = ['-v', 'error', '-nostdin', '-n', '-filter_complex_threads', '1'];
  const filters = [];
  for (let index = 0; index < columns * rows; index++) {
    const cell = cells[index];
    const input = cell?.file;
    if (input) args.push('-threads', '1', '-i', input);
    else args.push('-f', 'lavfi', '-i', 'color=c=0x282c36:s=384x216:d=0.04');
    const label = cell ? 'Shot ' + cell.shotId + '  F' + cell.frameIndex : ' ';
    const status = cell && !input ? 'MISSING - see manifest' : '';
    filters.push('[' + index + ':v]scale=384:216:force_original_aspect_ratio=decrease,pad=384:216:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24,pad=384:252:0:36:color=0x16181d' +
      ",drawtext=fontfile=.overview-font.ttf:fontsize=12:fontcolor=white:x=8:y=3:text='" + label + "'" +
      (status ? ",drawtext=fontfile=.overview-font.ttf:fontsize=13:fontcolor=white:x=8:y=20:text='" + status + "'" : '') + '[c' + index + ']');
  }
  for (let row = 0; row < rows; row++) {
    const inputs = Array.from({ length: columns }, (_, col) => '[c' + (row * columns + col) + ']').join('');
    filters.push(inputs + (columns === 1 ? 'null' : 'hstack=inputs=' + columns) + '[r' + row + ']');
  }
  filters.push(Array.from({ length: rows }, (_, row) => '[r' + row + ']').join('') +
    (rows === 1 ? 'null' : 'vstack=inputs=' + rows) + '[overview]');
  try {
    if (installed) await fs.access(executable, constants.R_OK);
    await fs.copyFile(fontSource, fontFile, constants.COPYFILE_EXCL);
    await promisify(execFile)(executable, [...args, '-filter_complex', filters.join(';'), '-map', '[overview]',
      '-frames:v', '1', '-threads', '1', 'overview.png'],
    { cwd: dir, windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024 });
    if (!(await fs.lstat(target)).isFile()) throw new Error('No overview image published.');
    return { status: 'completed', file: 'overview.png', columns, rows };
  } catch {
    await fs.rm(target, { force: true }).catch(() => {});
    return { status: 'unavailable', message: (installed && !existsSync(executable) ? 'Installed FFmpeg is missing; reinstall Panda Stage from a complete distribution. ' : '') +
      'Overview PNG composition unavailable; the original PNGs and exact retry receipt remain in this directory.', columns, rows };
  } finally {
    await fs.rm(fontFile, { force: true }).catch(() => {});
  }
}

async function runStoryboard(descriptor, input, folder) {
  const { session, expectedRevision, projectPage, sampleLimit = projectPage ? 2 : 4, frameIndexesByShot = {}, output, region, cameraMode } = input;
  const started = performance.now();
  const { qaByShot } = input;
  let { shotIds } = input;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
  const validIds = ids => Array.isArray(ids) && ids.length <= storyboardHelp.limit &&
    new Set(ids).size === ids.length && ids.every(id => typeof id === 'string' && uuid.test(id));
  if (!session || typeof session.sessionId !== 'string' || !uuid.test(session.sessionId) ||
      typeof session.projectId !== 'string' || !uuid.test(session.projectId) || !Number.isSafeInteger(session.instanceId) ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isInteger(sampleLimit) || sampleLimit < 2 || sampleLimit > 12 ||
      !frameIndexesByShot || typeof frameIndexesByShot !== 'object' || Array.isArray(frameIndexesByShot)) {
    throw new Error('Provide --image-dir and ' + storyboardHelp.parameters);
  }
  let page, shotDetails;
  if (projectPage !== undefined) {
    if (!projectPage || typeof projectPage !== 'object' || Array.isArray(projectPage) || shotIds !== undefined ||
        Object.keys(projectPage).some(key => !['offset', 'limit'].includes(key))) {
      throw new Error('Use exactly one of shotIds or projectPage.');
    }
    const { offset = 0, limit = 4 } = projectPage;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000 ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > storyboardHelp.limit) {
      throw new Error('Project storyboard page is outside the supported bounds.');
    }
    const snapshot = await command(descriptor, 'query', { target: { kind: 'shots', offset, limit } });
    if (!snapshot.ok) return snapshot;
    const { session: observed, revision, items, total, nextOffset } = snapshot.data;
    if (observed?.sessionId !== session.sessionId || observed.projectId !== session.projectId || observed.instanceId !== session.instanceId) {
      return { ok: false, code: 'STALE_SESSION', message: 'The storyboard Project instance changed.' };
    }
    if (revision !== expectedRevision) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'The storyboard Project revision changed. Restart the overview at its new revision.' };
    }
    if (snapshot.data.offset !== offset || !Number.isSafeInteger(total) || total < 0 ||
        !Array.isArray(items) || items.length !== Math.min(limit, Math.max(total - offset, 0)) ||
        items.some((row, index) => !row || typeof row.name !== 'string' || row.index !== offset + index) ||
        !validIds(items.map(row => row.id)) || nextOffset !== (offset + limit < total ? offset + limit : null)) {
      return { ok: false, code: 'COMMAND_FAILED', message: 'The editor returned an invalid ordered Shot page.' };
    }
    shotIds = items.map(row => row.id);
    shotDetails = new Map(items.map(({ id, name, index }) => [id, { name, index }]));
    page = { offset, limit, total, nextOffset };
  } else if (!validIds(shotIds) || !shotIds.length) {
    throw new Error('Provide --image-dir and ' + storyboardHelp.parameters);
  }
  if (Object.entries(frameIndexesByShot).some(([shotId, indexes]) => !shotIds.includes(shotId) ||
      !Array.isArray(indexes) || !indexes.length || indexes.length > 12 || new Set(indexes).size !== indexes.length ||
      indexes.some(index => !Number.isSafeInteger(index) || index < 0))) {
    throw new Error('Invalid exact frames for the requested Shot page.');
  }
  // Dispatch a single authorized request for the whole ordered sheet. The CLI
  // never reopens a caller-supplied manifest or trusts a caller's image paths.
  let batch;
  if (shotIds.length > 1 && shotIds.every(id => frameIndexesByShot[id]?.length === 1 ||
      ((!folder || input.eventOverview === true) && !frameIndexesByShot[id]))) {
    const [first, ...storyboard] = shotIds.map(shotId => ({ shotId, frameIndex: frameIndexesByShot[shotId]?.[0],
      qa: qaByShot?.[shotId] }));
    const response = await command(descriptor, 'observe.frames', {
      session, expectedRevision, jobId: randomUUID(), shotId: first.shotId, qa: first.qa, storyboard,
      samples: first.frameIndex === undefined ? { kind: 'milestones', limit: 2 } : { kind: 'frames', frameIndexes: [first.frameIndex] },
      output, region, cameraMode,
    }, 93_000);
    if (!response.ok) {
      if (!folder || response.code !== 'UNAVAILABLE' || response.message !== 'Batch storyboard unavailable.') return response;
    } else {
      batch = response.data;
      if (batch.kind !== 'storyboard' || batch.session?.sessionId !== session.sessionId ||
          batch.session.projectId !== session.projectId || batch.session.instanceId !== session.instanceId ||
          batch.revision !== expectedRevision || batch.shots?.length !== shotIds.length ||
          !batch.shots.every((row, i) => row.shotId === shotIds[i] && Number.isSafeInteger(row.frameIndex) &&
            row.frameIndex >= 0 && (!frameIndexesByShot[row.shotId] || frameIndexesByShot[row.shotId][0] === row.frameIndex))) {
        throw new Error('No same-version batch storyboard receipt.');
      }
      if (!folder) {
        const missing = batch.shots.filter(row => row.status === 'pending')
          .map(({ shotId, frameIndex, message }) => ({ shotId, frameIndex, message }));
        // Keep the complete slot order for the existing delta cache, pinning
        // event-selected frames to their original position on a retry.
        const retry = missing.length || !batch.overviewPngBase64 ? { session, expectedRevision, shotIds, qaByShot, output, region, cameraMode,
          frameIndexesByShot: Object.fromEntries(batch.shots.map(row => [row.shotId, [row.frameIndex]])) } : undefined;
        const data = { ...batch, allSucceeded: !!batch.overviewPngBase64 && !missing.length, missing, retry,
          shots: batch.shots.map(row => ({
            shotId: row.shotId, name: row.name, index: row.index, frameIndex: row.frameIndex, reasons: row.reasons,
            jobId: row.jobId, snapshotId: row.snapshotId, status: row.status, qa: row.qa,
            message: row.message, capturedRevision: row.capturedRevision,
          })) };
        return batch.overviewPngBase64 ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE', data,
          message: 'Inline composition unavailable; retry with --image-dir for original frames.' };
      }
    }
  }
  if (!folder) throw new Error('Inline storyboard requires 2–12 shots with one exact frame or ranked event each.');
  const dir = await fs.mkdtemp(path.join(path.resolve(folder), 'panda-storyboard-'));
  const shots = [];
  let count = 0;
  for (const shotId of shotIds) {
    const slot = batch?.shots[shots.length];
    const jobId = slot?.jobId ?? randomUUID();
    const frameIndexes = slot ? [slot.frameIndex] : Object.hasOwn(frameIndexesByShot, shotId) ? frameIndexesByShot[shotId] : undefined;
    const samples = frameIndexes ? { kind: 'frames', frameIndexes } : { kind: 'milestones', limit: sampleLimit };
    const record = { shotId, ...shotDetails?.get(shotId), jobId, status: 'failed', samples, frames: [] };
    shots.push(record);
    try {
      if (slot) {
        Object.assign(record, { index: slot.index, name: slot.name, qa: slot.qa, capturedRevision: slot.capturedRevision,
          reused: slot.status === 'reused' });
        if (slot.status === 'pending') throw new Error(slot.message || 'Frame pending');
      }
      let current = slot ? { ok: true, data: { ...slot, status: 'completed', projectId: session.projectId,
        instanceId: session.instanceId, revision: expectedRevision } } : await command(descriptor, 'observe.frames', { session, expectedRevision, shotId, jobId,
        ...(qaByShot && Object.hasOwn(qaByShot, shotId) ? { qa: qaByShot[shotId] } : {}),
        samples, ...(output ? { output } : {}), ...(region ? { region } : {}), ...(cameraMode ? { cameraMode } : {}),
      });
      const deadline = Date.now() + 90_000;
      const observer = current.ok && current.data.kind === 'frame-observation' ? streamTransport(descriptor) : undefined;
      try {
        let first = true;
        while (current.ok && current.data.status === 'running' && Date.now() < deadline) {
          const wait = observer?.observationWait ? Math.max(1, deadline - Date.now()) : undefined;
          if (!wait && !(first && observer)) await new Promise(resolve => setTimeout(resolve, 250));
          first = false;
          current = observer ? (await observer.send({ name: 'job.status', jobId }, false, wait)).result
            : await command(descriptor, 'job.status', { jobId });
        }
      } finally { observer?.close(); }
      if (!current.ok) {
        record.code = current.code;
        throw new Error(current.message);
      }
      const data = current.data;
      if (data.status === 'completed' && data.jobId === jobId && data.shotId === shotId &&
          data.projectId === session.projectId && data.instanceId === session.instanceId && data.revision === expectedRevision &&
          !slot && data.qa && qaByShot && Object.hasOwn(qaByShot, shotId)) {
        record.qa = data.qa;
        if (data.delivery === 'review-reuse' && data.qa.pendingCount === 0) {
          record.status = 'review-reuse';
          continue;
        }
      }
      const requested = frameIndexes?.filter(index => !record.qa?.reusedFrameIndexes?.includes(index));
      if (data.status !== 'completed' || data.jobId !== jobId || data.shotId !== shotId ||
          data.projectId !== session.projectId || data.instanceId !== session.instanceId || data.revision !== expectedRevision ||
          typeof data.outputPath !== 'string' || !Array.isArray(data.frames) || !data.frames.length ||
          (requested
            ? data.frames.length !== requested.length || !requested.every(index => data.frames.some(frame => frame.frameIndex === index))
            : data.frames.length > sampleLimit)) {
        throw new Error(data.error || 'No completed formal frame receipt for this exact Project, revision and Shot.');
      }
      record.snapshotId = data.snapshotId;
      for (const frame of data.frames) {
        if (typeof frame.path !== 'string' || path.dirname(path.resolve(frame.path)) !== path.resolve(data.outputPath) ||
          !(await fs.lstat(frame.path)).isFile() || path.extname(frame.path).toLowerCase() !== '.png') {
          throw new Error('An observation artifact is missing or outside its returned frame directory.');
        }
        const file = `frame-${count + 1}.png`;
        await fs.copyFile(frame.path, path.join(dir, file), constants.COPYFILE_EXCL);
        count++;
        record.frames.push({ file, shotTimeMs: frame.shotTimeMs, frameIndex: frame.frameIndex, state: frame.state,
          width: frame.width, height: frame.height,
          reasons: slot?.reasons ?? data.milestones?.find(item => item.timeMs === frame.shotTimeMs)?.reasons ?? [] });
      }
      if (data.renderSettings) record.renderSettings = data.renderSettings;
      if (data.captureRegion) record.captureRegion = data.captureRegion;
      record.status = 'completed';
    } catch (error) {
      record.message = error instanceof Error ? error.message : 'Storyboard observation failed.';
      if (record.code === 'REVISION_CONFLICT' || record.code === 'STALE_SESSION') break;
    }
  }
  for (const shotId of shotIds.slice(shots.length)) {
    const indexes = frameIndexesByShot[shotId];
    shots.push({ shotId, ...shotDetails?.get(shotId), status: 'not-started',
      samples: indexes ? { kind: 'frames', frameIndexes: indexes } : { kind: 'milestones', limit: sampleLimit }, frames: [] });
  }
  if (page && shots.some(shot => ['REVISION_CONFLICT', 'STALE_SESSION'].includes(shot.code))) {
    page = { ...page, nextOffset: null, interrupted: true };
  }
  const reusedShots = shots.filter(shot => shot.reused || shot.status === 'review-reuse').length;
  const exactOverview = (batch || !reusedShots) && shots.length > 1 && shots.every(shot => shot.samples.kind === 'frames' && shot.samples.frameIndexes.length === 1);
  const cells = exactOverview ? shots.map(shot => {
    const frameIndex = shot.samples.frameIndexes[0];
    const frame = shot.frames.find(item => item.frameIndex === frameIndex);
    return { shotId: shot.shotId, frameIndex, ...(shot.name && { name: shot.name }),
      ...(frame ? { status: 'completed', file: frame.file, snapshotId: shot.snapshotId }
        : { status: 'missing', reason: shot.message || shot.status }) };
  }) : undefined;
  const missing = shots.flatMap(shot => shot.status !== 'review-reuse' && shot.samples.kind === 'frames'
    ? shot.samples.frameIndexes.filter(index => !shot.qa?.reusedFrameIndexes?.includes(index) &&
        !shot.frames.some(frame => frame.frameIndex === index))
      .map(frameIndex => ({ shotId: shot.shotId, frameIndex })) : []);
  const retryShots = [...new Set(missing.map(item => item.shotId))];
  const retry = missing.length && batch ? { session, expectedRevision, shotIds, frameIndexesByShot:
    Object.fromEntries(shots.map(shot => [shot.shotId, shot.samples.frameIndexes])), qaByShot, output, region, cameraMode }
    : missing.length ? { session, expectedRevision, shotIds: retryShots,
    frameIndexesByShot: Object.fromEntries(retryShots.map(shotId =>
      [shotId, missing.filter(item => item.shotId === shotId).map(item => item.frameIndex)])),
    ...(qaByShot && { qaByShot: Object.fromEntries(retryShots.filter(id => Object.hasOwn(qaByShot, id))
      .map(id => [id, qaByShot[id]])) }),
    ...(output ? { output } : {}), ...(region ? { region } : {}), ...(cameraMode ? { cameraMode } : {}) } : undefined;
  let overview;
  if (cells && batch?.overviewPngBase64 && missing.length === batch.pendingCount) {
    await fs.writeFile(path.join(dir, 'overview.png'), Buffer.from(batch.overviewPngBase64, 'base64'), { flag: 'wx' });
    overview = { status: 'completed', file: 'overview.png', columns: Math.min(3, cells.length), rows: Math.ceil(cells.length / 3), cells };
  } else if (cells) overview = { ...await composeStoryboardOverview(dir, cells), cells };
  const allSucceeded = shots.every(shot => shot.status === 'completed' || shot.status === 'review-reuse') && (!overview || overview.status === 'completed');
  const manifest = { projectId: session.projectId, instanceId: session.instanceId, revision: expectedRevision,
    cameraMode: cameraMode ?? 'static', ...(output ? { output } : {}), ...(region ? { region } : {}), ...(page ? { page } : {}), ...(batch && { qaByShot }), shots, ...(overview ? { overview } : {}), ...(retry ? { retry, retryGuidance: 'Retry only while the exact session and revision remain current. Otherwise start a new overview; never merge different revisions.' } : {}) };
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  const markup = shots.map((shot, index) => `<section><h2>Shot ${(shot.index ?? index) + 1} · ${htmlEscape(shot.name ?? shot.shotId)}</h2>
    ${shot.status === 'completed' ? '' : `<p>${htmlEscape(shot.status)}: ${htmlEscape(shot.message ?? '')}</p>`}
    <div class="frames">${shot.frames.map(frame => `<figure><a href="${frame.file}"><img src="${frame.file}" alt="Shot frame"></a>
    <figcaption>F${htmlEscape(frame.frameIndex)} · ${htmlEscape(frame.shotTimeMs)} ms · ${htmlEscape(frame.reasons.join(', '))}</figcaption></figure>`).join('')}</div></section>`).join('');
  const indexPath = path.join(dir, 'index.html');
  await fs.writeFile(indexPath, '<!doctype html><meta charset="utf-8"><title>Panda Stage Storyboard</title>' +
    '<style>body{font:15px system-ui;background:#16181d;color:#eee;padding:16px} .frames{display:flex;flex-wrap:wrap;gap:12px} figure{margin:0 0 12px} img{width:300px;max-width:100%;display:block}</style>' +
    `<h1>Storyboard · revision ${expectedRevision}</h1>${overview?.file ? '<p><a href="overview.png">Overview PNG</a></p>' : overview ? '<p>' + htmlEscape(overview.message) + '</p>' : ''}${retry ? '<p>Missing exact frames: see manifest.json retry receipt. Retry at this same revision only.</p>' : ''}${markup}`, { flag: 'wx' });
  const reviewParamsPath = batch && path.join(dir, 'review.json');
  if (reviewParamsPath) await fs.writeFile(reviewParamsPath, JSON.stringify({ session, expectedRevision, shotIds,
    frameIndexesByShot, eventOverview: input.eventOverview, output, region, cameraMode, qaByShot },
  null, 2), { flag: 'wx' });
  const capturedQa = shots.filter(shot => shot.status === 'completed' && qaByShot && Object.hasOwn(qaByShot, shot.shotId));
  const repeatFetchCount = capturedQa.every(shot => Number.isInteger(shot.qa?.repeatFetchCount))
    ? capturedQa.reduce((sum, shot) => sum + shot.qa.repeatFetchCount, 0) : null;
  return { ok: true, data: { indexPath, manifestPath: path.join(dir, 'manifest.json'), frameCount: count,
    ...(batch || qaByShot ? { reusedShots, repeatFetchCount: batch?.repeatFetchCount ?? repeatFetchCount,
      ...(batch && { capturedCount: batch.capturedCount, engineOverviewMs: batch.overviewReadyMs, reviewParamsPath }),
      overviewReadyMs: batch ? batch.overviewReadyMs : Math.round(performance.now() - started),
      fullReviewMs: batch?.fullReviewMs ?? null, aiObservationCount: batch?.aiObservationCount ?? 0,
      pendingShots: shots.filter(shot => shot.status !== 'review-reuse' && (!batch || shot.status !== 'completed' || shot.qa?.pendingCount)).map(shot => shot.shotId) } : {}),
    allSucceeded, ...(overview ? { overviewPath: overview.file ? path.join(dir, overview.file) : null, overviewStatus: overview.status } : {}), ...(retry ? { retry } : {}), ...(page ? { page } : {}) } };
}

const libraryBoard = {
  name: 'library.board', requiresImageDir: true, limit: 12,
  parameters: 'Use candidates for 1–12 library.search nextCommand.params, or candidate for one timeline with sampleLimit (2–12) or frameIndexes (1–12 distinct zero-based values). Optional columns: 1–4. With candidates, keep:true saves successful previews to library.shelf. progress:true updates index.html after each candidate and stores unfinished requests including local paths in remaining.json for --params-file.',
};

async function buildMotionBoard(descriptor, input, folder) {
  const { candidate, columns = 3, sampleLimit = 5, frameIndexes, ...extra } = input;
  if (!folder || !candidate || typeof candidate.libraryItemName !== 'string' || Object.keys(extra).length ||
      !Number.isInteger(columns) || columns < 1 || columns > 4 ||
      !Number.isInteger(sampleLimit) || sampleLimit < 2 || sampleLimit > libraryBoard.limit ||
      (frameIndexes !== undefined && (!Array.isArray(frameIndexes) || !frameIndexes.length ||
        frameIndexes.length > libraryBoard.limit || new Set(frameIndexes).size !== frameIndexes.length ||
        !frameIndexes.every(n => Number.isInteger(n) && n >= 0 && n < 100000)))) {
    throw new Error('Provide --image-dir and ' + libraryBoard.parameters);
  }
  const started = await command(descriptor, 'library.inspect', candidate);
  if (!started.ok) return started;
  const { jobId } = started.data;
  async function waitForImage(previewId) {
    let result;
    do {
      await new Promise(resolve => setTimeout(resolve, 150));
      result = previewId
        ? await command(descriptor, 'fla.inspect.preview.status', { jobId, previewId })
        : await command(descriptor, 'library.inspect.status', { jobId });
    } while (result.ok && result.data.status === 'running');
    if (!result.ok || result.data.status !== 'completed') {
      throw Error(result.message || result.data?.error?.message || 'Frame unavailable.');
    }
    return result.data;
  }
  try {
    const first = await waitForImage();
    const info = await command(descriptor, 'library.inspect.frames', { jobId, previewId: first.previewId, sampleLimit });
    if (!info.ok) return info;
    const { samples, sourceLibraryItemName, frameCount, frameRate, durationMs, renderTargetId, authored } = info.data;
    if (sourceLibraryItemName !== candidate.libraryItemName) throw Error('The selected timeline changed.');
    const indexes = frameIndexes ?? samples;
    const directory = await fs.mkdtemp(path.join(path.resolve(folder), 'panda-board-'));
    const items = [], distinct = new Set();
    for (const frameIndex of indexes) {
      const number = String(items.length + 1).padStart(2, '0');
      const item = { number, status: 'failed', code: first.code, selectedFrameIndex: frameIndex, frameCount,
        nextCommand: { name: 'library.inspect', params: { ...candidate, frameIndex } } };
      items.push(item);
      try {
        let preview = first;
        if (frameIndex !== first.snapshot.target.selectedFrameIndex) {
          const next = await command(descriptor, 'fla.inspect.preview', { jobId, candidateId: renderTargetId, frameIndex });
          if (!next.ok) throw Error(next.message);
          preview = await waitForImage(next.data.previewId);
        }
        const { target, preview: image } = preview.snapshot;
        if (target.renderTargetId !== renderTargetId || target.selectedFrameIndex !== frameIndex) throw Error('Frame changed.');
        const imagePath = path.join(directory, number + '.png');
        await fs.writeFile(imagePath, Buffer.from(preview.pngBase64, 'base64'), { flag: 'wx', mode: 0o600 });
        distinct.add(image.sha256);
        Object.assign(item, { status: 'completed', imagePath, width: image.width, height: image.height });
      } catch (error) { item.reason = error.message; }
    }
    const board = await writeLibraryBoard(directory, items, columns);
    board.data.motion = { frameCount, frameRate, durationMs, authored, sampleCount: items.length,
      distinctImages: distinct.size, coverage: items.length === frameCount && board.data.allSucceeded ? 'all' : 'sampled' };
    return board;
  } finally {
    await command(descriptor, 'library.inspect.cancel', { jobId }).catch(() => undefined);
  }
}

async function boardDirectoryIdentity(directory) {
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory()) throw Error('Invalid board continuation directory.');
  return { directoryIdentity: [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(':'), realDirectory: await fs.realpath(directory) };
}

async function readBoardCheckpoint(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > LIBRARY_BOARD_CHECKPOINT_LIMIT) throw Error('Invalid board checkpoint file.');
  const bytes = await fs.readFile(file);
  if (bytes.byteLength > LIBRARY_BOARD_CHECKPOINT_LIMIT) throw Error('Board checkpoint exceeds its local byte budget.');
  return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
}

async function assertBoardCheckpointCurrent(checkpoint) {
  const current = await boardDirectoryIdentity(path.dirname(checkpoint.file));
  if (current.directoryIdentity !== checkpoint.directoryIdentity || current.realDirectory !== checkpoint.realDirectory ||
      JSON.stringify(await readBoardCheckpoint(checkpoint.file)) !== checkpoint.contents) {
    throw Error('The original board checkpoint changed; keep both boards and recover the exact remaining path.');
  }
}

function boardSavedCards(items) {
  if (!Array.isArray(items) || !items.length || items.length > libraryBoard.limit) throw Error('Invalid saved board cards.');
  for (const [i, item] of items.entries()) {
    const number = String(i + 1).padStart(2, '0'), params = item?.nextCommand?.params;
    if (item?.number !== number || !['pending', 'completed', 'failed'].includes(item.status) ||
        item.nextCommand?.name !== 'library.inspect' || typeof params?.libraryItemName !== 'string' ||
        typeof params.relativePath !== 'string') throw Error('Invalid saved board card.');
    if (item.status === 'completed' && !/^[a-f0-9]{64}$/u.test(item.imageSha256))
      throw Error('Invalid saved board image fingerprint.');
  }
  return items;
}

function unfinishedBoardCandidates(items) {
  return items.filter(item => item.status !== 'completed' || item.shelfError).map(item => item.nextCommand.params);
}

async function savedBoardImageReason(directory, item, budget) {
  const imagePath = path.join(directory, item.number + '.png');
  let image;
  try { image = await fs.lstat(imagePath); }
  catch { return 'A saved board image is missing or inaccessible.'; }
  if (!image.isFile() || image.size > 64 * 1024 * 1024) return 'A saved board image no longer matches its checkpoint.';
  if (budget && image.size > budget.bytes) throw Error('Board continuation image verification budget exhausted.');
  if (budget) budget.bytes -= image.size;
  try {
    if (createHash('sha256').update(await fs.readFile(imagePath)).digest('hex') !== item.imageSha256)
      return 'A saved board image no longer matches its checkpoint.';
  } catch { return 'A saved board image is missing or inaccessible.'; }
}

function validRepairContinuation(value) {
  return value && typeof value.boardPath === 'string' && path.isAbsolute(value.boardPath) &&
    path.basename(value.boardPath) === 'index.html' && path.basename(path.dirname(value.boardPath)).startsWith('panda-board-') &&
    typeof value.realDirectory === 'string' && path.isAbsolute(value.realDirectory) &&
    typeof value.directoryIdentity === 'string' && /^[0-9]+:[0-9]+:[0-9]+$/u.test(value.directoryIdentity) &&
    value.remainingPath === path.join(path.dirname(value.boardPath), 'remaining.json') &&
    Object.keys(value).every(key => ['boardPath', 'realDirectory', 'directoryIdentity', 'remainingPath'].includes(key));
}

async function boardRepairContinuation(continuation, visited = new Set(), budget = { bytes: libraryBoard.limit * 64 * 1024 * 1024 }) {
  const { boardPath, remainingPath, directoryIdentity, realDirectory } = continuation;
  // This is a locator, never an automatically dispatched request. Verify the
  // exact directory and regular checkpoint, then follow only non-executable
  // links. Bounded traversal prevents cyclic or unbounded local records.
  const directory = path.dirname(boardPath), identity = JSON.stringify([directoryIdentity, realDirectory]);
  try {
    if (visited.size >= 8 || visited.has(identity)) throw Error('Board continuation chain is not bounded.');
    visited.add(identity);
    const actual = await boardDirectoryIdentity(directory);
    if (actual.directoryIdentity !== directoryIdentity || actual.realDirectory !== realDirectory)
      throw Error('Board continuation directory changed.');
    const checkpoint = await readBoardCheckpoint(remainingPath);
    const cards = boardSavedCards(checkpoint.checkpointItems);
    if (checkpoint.progress !== true || !Array.isArray(checkpoint.candidates) || !Array.isArray(checkpoint.resume) ||
        checkpoint.resume.length !== checkpoint.candidates.length) throw Error('Invalid board continuation checkpoint.');
    if (checkpoint.repairOnly !== undefined || checkpoint.settled === true) {
      if (checkpoint.candidates.length || checkpoint.resume.length ||
          (checkpoint.repairOnly !== undefined && !validRepairContinuation(checkpoint.repairOnly)) ||
          (checkpoint.settled === true && (!checkpoint.supplemental || unfinishedBoardCandidates(cards).length)))
        throw Error('Invalid board continuation locator.');
      for (const item of cards) {
        if (item.status === 'completed' && await savedBoardImageReason(directory, item, budget))
          return { boardPath, remainingPath, status: 'repair-required' };
      }
      if (checkpoint.repairOnly) return boardRepairContinuation(checkpoint.repairOnly, visited, budget);
      if (!(await fs.lstat(boardPath)).isFile()) throw Error('Board continuation page unavailable.');
      return { boardPath, status: 'complete' };
    }
    if (JSON.stringify(unfinishedBoardCandidates(cards)) !== JSON.stringify(checkpoint.candidates))
      throw Error('Board continuation candidates changed.');
    return { boardPath, remainingPath, status: 'pending' };
  } catch { /* No proven continuation at that locator. */ }
  return { boardPath, status: 'unavailable' };
}

async function buildLibraryBoard(descriptor, input, folder, checkpointFile) {
  if (input.candidate) return buildMotionBoard(descriptor, input, folder);
  const { candidates, columns = 3, keep = false, progress = false, resume, checkpointItems, repairOnly, supplemental, settled, ...extra } = input;
  if (!folder || typeof keep !== 'boolean' || typeof progress !== 'boolean' || !Array.isArray(candidates) || (!candidates.length && !checkpointItems) || candidates.length > libraryBoard.limit ||
      !Number.isInteger(columns) || columns < 1 || columns > 4 || Object.keys(extra).length ||
      !candidates.every(item => item && typeof item.libraryItemName === 'string' && typeof item.relativePath === 'string') ||
      (resume !== undefined && (!progress || !Array.isArray(resume) || resume.length !== candidates.length ||
        !resume.every(item => item && typeof item.id === 'string' &&
          (item.sourceVersion === undefined || typeof item.sourceVersion === 'string')) ||
        new Set(resume.map(item => item.id)).size !== resume.length)) ||
      (repairOnly !== undefined && (!progress || candidates.length || resume?.length || !checkpointItems || !validRepairContinuation(repairOnly))) ||
      (supplemental !== undefined && (supplemental !== true || !progress || !checkpointItems)) ||
      (settled !== undefined && (settled !== true || !supplemental || candidates.length || !checkpointItems || repairOnly))) {
    throw new Error('Provide --image-dir and ' + libraryBoard.parameters);
  }
  if (resume && !checkpointItems && resume.some(item => !item.sourceVersion)) {
    throw Error('A prior unpinned inspection may have been dispatched. Reselect the exact source before restarting it.');
  }
  let priorBoardRepair, priorCheckpoint;
  if (checkpointItems !== undefined) {
    // The checkpoint is the durable record of the original board; its HTML
    // may lag behind after interruption. Restore only that local board, not
    // arbitrary paths in a parameter file, before starting remaining work.
    if (!progress || !checkpointFile || path.basename(checkpointFile) !== 'remaining.json' ||
        !Array.isArray(checkpointItems) || !checkpointItems.length || checkpointItems.length > libraryBoard.limit) {
      throw Error('Provide the original board remaining.json to recover its saved cards.');
    }
    const priorDirectory = path.dirname(path.resolve(checkpointFile));
    if (!path.basename(priorDirectory).startsWith('panda-board-') ||
        !(await fs.lstat(priorDirectory)).isDirectory() || !(await fs.lstat(checkpointFile)).isFile()) {
      throw Error('Invalid board checkpoint directory.');
    }
    priorCheckpoint = { file: path.join(priorDirectory, 'remaining.json'),
      ...await boardDirectoryIdentity(priorDirectory), contents: JSON.stringify(input) };
    const recovered = [], repairRequired = [];
    for (const item of boardSavedCards(checkpointItems)) {
      const imagePath = path.join(priorDirectory, item.number + '.png');
      if (item.status === 'completed') {
        const reason = await savedBoardImageReason(priorDirectory, item);
        if (reason) {
          // Preserve the original saved card, fingerprint and shelf approval
          // in the checkpoint. Quarantine only the old image link: a missing
          // or changed PNG must not become a new inspection/adoption request.
          repairRequired.push({ number: item.number, reason });
          recovered.push({ ...item, status: 'failed', imagePath: undefined, repairRequired: true, reason });
          continue;
        }
      }
      recovered.push({ ...item, imagePath: item.status === 'completed' ? imagePath : undefined });
    }
    // Match the durable request list, not the repaired display state. A
    // damaged *completed* card still has no unfinished native request.
    if (!repairOnly && JSON.stringify(unfinishedBoardCandidates(checkpointItems)) !== JSON.stringify(candidates)) {
      throw Error('The saved board and unfinished candidates disagree.');
    }
    const restored = await writeLibraryBoard(priorDirectory, recovered, columns, true, () => assertBoardCheckpointCurrent(priorCheckpoint));
    if (repairRequired.length) {
      const remainingPath = path.join(priorDirectory, 'remaining.json');
      priorBoardRepair = { boardPath: restored.data.boardPath, remainingPath, repairRequired };
      Object.assign(restored.data, { remainingPath, repairRequired });
    }
    if (repairOnly) {
      const continuation = await boardRepairContinuation(repairOnly);
      const allSucceeded = !repairRequired.length && continuation.status === 'complete';
      Object.assign(restored.data, { repairOnly: true, continuation, allSucceeded });
      if (!repairRequired.length && ['pending', 'repair-required'].includes(continuation.status)) restored.data.remainingPath = continuation.remainingPath;
      // Preserve the non-executable locator even after verification succeeds:
      // a previous board can still point here as the next link in its chain.
      return restored;
    }
    if (!candidates.length) {
      if (!repairRequired.length) {
        if (supplemental) {
          // A crash before recording publication may leave a linked final
          // checkpoint with no native requests. Keep its exact verified
          // card receipt so an earlier board can safely resolve it.
          if (!settled) {
            const serialized = JSON.stringify({ ...input, settled: true });
            if (Buffer.byteLength(serialized) > LIBRARY_BOARD_CHECKPOINT_LIMIT) throw Error('Board repair checkpoint exceeds its local byte budget.');
            await updateBoardFile(priorCheckpoint.file, serialized, () => assertBoardCheckpointCurrent(priorCheckpoint));
          }
        } else {
          await assertBoardCheckpointCurrent(priorCheckpoint);
          await fs.unlink(priorCheckpoint.file);
        }
      }
      return restored;
    }
  }
  const directory = await fs.mkdtemp(path.join(path.resolve(folder), 'panda-board-'));
  const items = candidates.map((params, index) => ({
    number: String(index + 1).padStart(2, '0'), status: 'pending', nextCommand: { name: 'library.inspect', params },
  }));
  const resumable = resume ?? candidates.map(() => ({ id: randomUUID() }));
  const continuationIdentity = priorCheckpoint && await boardDirectoryIdentity(directory);
  async function publishPriorContinuation(board) {
    if (!priorCheckpoint) return;
    // Transfer executable work to the supplemental checkpoint. Never leave
    // the reported old-board repair path capable of redispatching those IDs.
    const repairOnly = { boardPath: board.data.boardPath, ...continuationIdentity, remainingPath: board.data.remainingPath };
    const serialized = JSON.stringify({ columns, keep, progress, candidates: [], resume: [], checkpointItems, repairOnly,
      ...(supplemental ? { supplemental: true } : {}) });
    if (Buffer.byteLength(serialized) > LIBRARY_BOARD_CHECKPOINT_LIMIT) throw Error('Board repair checkpoint exceeds its local byte budget.');
    await updateBoardFile(priorCheckpoint.file, serialized, () => assertBoardCheckpointCurrent(priorCheckpoint));
    priorCheckpoint.contents = serialized;
  }
  async function checkpoint() {
    // Persist unfinished identities before publishing a board that marks a
    // candidate complete. The local todo never contains credentials.
    const remaining = items.map((item, index) => ({ item, resume: resumable[index] }))
      .filter(({ item }) => item.status !== 'completed' || item.shelfError);
    const remainingPath = path.join(directory, 'remaining.json');
    const checkpointItems = items.map(({ reason, shelfError, ...item }) => ({
      ...item, imagePath: undefined, ...(reason ? { reason: String(reason).slice(0, 1000) } : {}),
      ...(shelfError ? { shelfError: String(shelfError).slice(0, 1000) } : {}),
    }));
    const record = { columns, keep, progress,
      candidates: remaining.map(({ item }) => item.nextCommand.params), resume: remaining.map(entry => entry.resume),
      checkpointItems, ...(priorCheckpoint ? { supplemental: true } : {}) };
    const serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized) > LIBRARY_BOARD_CHECKPOINT_LIMIT) throw Error('Board checkpoint exceeds its local byte budget.');
    await updateBoardFile(remainingPath, serialized);
    // The complete card records survive interruption before HTML publication.
    const board = await writeLibraryBoard(directory, items, columns, true);
    if (remaining.length) board.data.remainingPath = remainingPath;
    else if (priorCheckpoint) {
      // A previous board refers to this exact checkpoint. Retain the
      // non-executable settled card hashes, not a pointer proving merely
      // that an HTML file exists. Future old-board repair can validate or
      // isolate even one later-lost supplemental PNG without native work.
      const settled = JSON.stringify({ ...record, settled: true });
      if (Buffer.byteLength(settled) > LIBRARY_BOARD_CHECKPOINT_LIMIT) throw Error('Board repair checkpoint exceeds its local byte budget.');
      await updateBoardFile(remainingPath, settled);
    } else await fs.unlink(remainingPath);
    return board;
  }
  let latest, retained, prefetched;
  const sameSource = (a, b) => ['root', 'relativePath', 'archiveEntry'].every(key => a[key] === b[key]);
  async function pinSource(params) {
    const { root, relativePath, expectedSource, archiveEntry } = params;
    const selected = await command(descriptor, 'library.preview', { mode: 'select',
      candidates: [{ root, relativePath, expectedSource, ...(archiveEntry ? { archiveEntry } : {}) }] });
    const receipt = selected.data?.results?.[0];
    return selected.ok && receipt?.status === 'selected' && receipt.nextCommand?.name === 'fla.inspect.start' &&
      typeof receipt.nextCommand.params.expectedSourceVersion === 'string'
      ? { sourceVersion: receipt.nextCommand.params.expectedSourceVersion }
      : { reason: selected.message ?? receipt?.reason ?? 'Unable to pin the source version.' };
  }
  const sameTimeline = (a, b) => ['root', 'relativePath', 'archiveEntry', 'libraryItemName', 'sourceTimelineIndex']
    .every(key => a[key] === b[key]);
  async function releaseSelected(selection) {
    if (selection) await command(descriptor, 'library.inspect.cancel', { jobId: selection.jobId,
      board: { resumeId: selection.resumeId, sourceVersion: selection.sourceVersion,
        ...(selection.previewId ? { previewId: selection.previewId } : {}) } }).catch(() => undefined);
  }
  if (progress) {
    const initial = await checkpoint();
    // The supplemental board now durably owns the original, exact pending
    // requests. If publishing the old pointer fails, no native dispatch has
    // occurred, and the original checkpoint still remains recoverable.
    await publishPriorContinuation(initial);
  }
  try {
    for (const item of items) {
      const { number, nextCommand: { params } } = item;
      if (retained && !sameTimeline(retained.params, params)) {
        await releaseSelected(retained);
        retained = undefined;
      }
      let jobId, observedPreviewId;
      const pending = resumable[Number(number) - 1];
      try {
        if (!pending.sourceVersion) {
          // Pin selected content before dispatch: losing the start receipt must
          // not silently accept newly selected bytes after a full Main restart.
          const prior = retained && retained.params.expectedSource === params.expectedSource
            ? { sourceVersion: retained.sourceVersion } : undefined;
          const prepared = prior ?? (prefetched?.id === pending.id ? await prefetched.result : undefined);
          prefetched = undefined;
          const receipt = prepared?.sourceVersion ? prepared : await pinSource(params);
          if (!receipt.sourceVersion) { item.reason = receipt.reason; continue; }
          pending.sourceVersion = receipt.sourceVersion;
          if (progress) await checkpoint();
        }
        const reuse = retained && (!pending.sourceVersion || pending.sourceVersion === retained.sourceVersion)
          ? { jobId: retained.jobId, resumeId: retained.resumeId, previewId: retained.previewId } : undefined;
        const request = { ...params, resume: { id: pending.id, sourceVersion: pending.sourceVersion, ...(reuse ? { reuse } : {}) } };
        const busyDeadline = performance.now() + LIBRARY_BOARD_BUSY_WAIT_MS;
        let started = await command(descriptor, 'library.inspect', request);
        // Busy is an explicit native refusal before dispatch, not an unknown
        // receipt. Retry only that exact response, keeping the same pinned ID
        // and bytes. Main rechecks the grant and file for every submission.
        while (isInspectionBusy(started) && performance.now() < busyDeadline) {
          await new Promise(resolve => setTimeout(resolve, Math.min(500, Math.max(0, busyDeadline - performance.now()))));
          if (performance.now() >= busyDeadline) break;
          started = await command(descriptor, 'library.inspect', request);
        }
        if (!started.ok) {
          item.reason = isInspectionBusy(started) ? 'Another desktop FLA inspection is running. Board wait expired; this item was not inspected.' : started.message;
          continue;
        }
        jobId = started.data.jobId;
        pending.sourceVersion = started.data.resumeSourceVersion;
        if (retained && retained.jobId !== jobId) await releaseSelected(retained);
        retained = undefined;
        // Only independent source fingerprinting overlaps the current native
        // preview. Never dispatch two FLA starts or change shelf mutation order.
        // The next start still normalizes, rechecks permission and compares bytes.
        const next = items[Number(number)];
        const nextPending = resumable[Number(number)];
        if (progress && next && nextPending && !nextPending.sourceVersion &&
            !sameSource(params, next.nextCommand.params)) {
          prefetched = { id: nextPending.id, result: pinSource(next.nextCommand.params).catch(() => undefined) };
        }
        let result = await command(descriptor, 'library.inspect.status', { jobId });
        while (result.ok && result.data.status === 'running') {
          await new Promise(resolve => setTimeout(resolve, 150));
          result = await command(descriptor, 'library.inspect.status', { jobId });
        }
        if (result.ok && typeof result.data.previewId === 'string') observedPreviewId = result.data.previewId;
        if (!result.ok || result.data.status !== 'completed') {
          item.reason = result.message ?? result.data?.error?.message ?? 'Preview unavailable.';
          continue;
        }
        const { snapshot, code, pngBase64 } = result.data;
        const { sourceLibraryItemName, frameCount, selectedFrameIndex } = snapshot.target;
        if (sourceLibraryItemName !== params.libraryItemName || selectedFrameIndex !== (params.frameIndex ?? 0)) {
          item.reason = 'The preview does not match the requested symbol and frame.';
          continue;
        }
        const imagePath = path.join(directory, number + '.png');
        await fs.writeFile(imagePath, Buffer.from(pngBase64, 'base64'), { flag: 'wx', mode: 0o600 });
        Object.assign(item, { status: 'completed', imagePath, code, frameCount, selectedFrameIndex,
          width: snapshot.preview.width, height: snapshot.preview.height,
          imageSha256: snapshot.preview.sha256,
          ...(started.data.reusedInspection ? { reusedInspection: true, reusedPreview: started.data.reusedPreview === true } : {}) });
        if (keep) {
          const saved = await command(descriptor, 'library.shelf', { root: params.root,
            action: { type: 'keep', jobId, previewId: result.data.previewId } }).catch(() => null);
          if (saved?.ok) item.shelfId = saved.data.items[0].id;
          else item.shelfError = saved?.message ?? 'Candidate could not be saved to the shelf.';
        }
      } catch (error) { item.reason = error.message; }
      finally {
        if (item.status === 'pending') item.status = 'failed';
        if (jobId && pending.sourceVersion) {
          const selection = { jobId, resumeId: pending.id, sourceVersion: pending.sourceVersion,
            previewId: observedPreviewId, params };
          if (item.status === 'completed' && observedPreviewId) retained = selection;
          else await releaseSelected(selection);
        }
        if (progress) latest = await checkpoint();
      }
    }
    const result = latest ?? await writeLibraryBoard(directory, items, columns);
    if (priorBoardRepair) Object.assign(result.data, { allSucceeded: false, priorBoard: priorBoardRepair });
    return result;
  } finally { await releaseSelected(retained); }
}

// Publish only complete files inside this run's new private board directory.
async function updateBoardFile(file, contents, verify) {
  if (verify) await verify();
  const temp = file + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, contents, { flag: 'wx', mode: 0o600 });
  try {
    // Windows readers (including the director's open board page) can
    // temporarily deny replacement. Retry the same complete file, never
    // remove the previous page/checkpoint to force publication.
    const delays = [20, 40, 80, 160, 320, 500];
    for (let attempt = 0; ; attempt++) {
      if (verify) await verify();
      try { await fs.rename(temp, file); return; }
      catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= delays.length) throw error;
        await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      }
    }
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
}

async function writeLibraryBoard(directory, items, columns, progress = false, verify) {
  const boardPath = path.join(directory, 'index.html');
  const figures = items.map(({ number, status, code, imagePath, repairRequired, nextCommand: { params }, frameCount, selectedFrameIndex }) =>
    `<figure><div>${imagePath ? `<a href="${number}.png"><img src="${number}.png" alt="${htmlEscape(params.libraryItemName)}"></a>` : repairRequired ? '已保存图像待修' : status === 'pending' ? '待预览' : '预览不可用'}</div>
      <figcaption><b>${number}</b> ${htmlEscape(params.libraryItemName)}</figcaption>
      <small title="${htmlEscape(params.relativePath)}">${code ? `#${htmlEscape(code)} · ${selectedFrameIndex + 1} / ${frameCount} 帧` : ''}</small></figure>`).join('');
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>素材图板</title>
    <style>body{margin:24px;background:#191c21;color:#f3f5fa;font:15px/1.5 system-ui,sans-serif}
    main{display:grid;grid-template-columns:repeat(${Math.min(items.length, columns)},minmax(0,1fr));gap:24px 16px;max-width:1520px;margin:auto}
    figure{margin:0;overflow-wrap:anywhere}div,a{display:grid;place-items:center;width:100%;height:100%}
    div{aspect-ratio:4/3;height:auto;box-sizing:border-box;padding:10px;background:repeating-conic-gradient(#373b43 0 25%,#30343c 0 50%) 0/24px 24px;overflow:hidden}
    a{min-height:0;grid-template-rows:minmax(0,1fr)}a:focus-visible{outline:2px solid #94e6d4}img{width:100%;height:100%;min-height:0;object-fit:contain}figcaption{margin:8px 0 2px}
    b{color:#94e6d4;font:600 17px monospace;margin-right:6px}small{color:#b5bcc9;cursor:help}
    @media(max-width:600px){main{grid-template-columns:1fr}}</style><main>${figures}</main></html>`;
  if (progress) await updateBoardFile(boardPath, html, verify);
  else await fs.writeFile(boardPath, html, { flag: 'wx', mode: 0o600 });
  return { ok: true, data: { boardPath, items, allSucceeded: items.every(item => item.status === 'completed') } };
}

const libraryPlace = {
  name: 'library.place', modes: ['snapshot', 'sequence', 'graphic'],
  parameters: 'jobId, previewId from library.inspect.status, mode, session, expectedRevision, shotId. Optional position and initialScale for new layers, startTimeMs for graphic/sequence. Save a new placementLayerId UUID before dispatch to identify the exact saved layer in all three modes. Set recoverOnly:true with that ID after a lost receipt; missing or unverified layers never write.',
  writes: 'One guarded import into the specified shot. Preparation never writes. No automatic fallback.',
};

async function placeLibrarySymbol(descriptor, input) {
  const { jobId, previewId, mode, session, expectedRevision, shotId, startTimeMs, position, initialScale, placementLayerId, recoverOnly, ...extra } = input;
  if ((recoverOnly !== undefined && (recoverOnly !== true || !placementLayerId)) || !libraryPlace.modes.includes(mode) || !session || !Number.isInteger(expectedRevision) || !shotId || !jobId || !previewId ||
      Object.keys(extra).length ||
      (mode === 'snapshot' && startTimeMs !== undefined) || (placementLayerId !== undefined &&
        (typeof placementLayerId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(placementLayerId)))) {
    return { ok: false, code: 'INVALID_REQUEST', message: libraryPlace.parameters };
  }
  const inspected = await command(descriptor, 'library.inspect.status', { jobId });
  if (!inspected.ok) return inspected;
  if (inspected.data.status !== 'completed' || inspected.data.previewId !== previewId) {
    return { ok: false, code: 'NOT_FOUND', message: 'Read the completed preview of this exact selection before placing it.' };
  }
  let next = inspected.data.actions?.[mode];
  if (!next) return { ok: false, code: 'UNAVAILABLE', message: 'This mode is unavailable for the selected preview.' };
  if (mode !== 'snapshot') {
    // Prepare in the destination context. Switching projects invalidates a native plan.
    const before = await command(descriptor, 'query', { target: { kind: 'project' } });
    if (!before.ok) return before;
    const active = before.data.session;
    if (!active || session.sessionId !== active.sessionId || session.projectId !== active.projectId ||
        session.instanceId !== active.instanceId) return { ok: false, code: 'STALE_SESSION', message: 'Read the active Project session again.' };
    if (expectedRevision !== before.data.revision) return { ok: false, code: 'REVISION_CONFLICT', message: 'The Project changed before placement.' };
    const native = mode === 'graphic';
    const prepare = native ? 'fla.inspect.parts' : 'fla.inspect.sequence';
    if (next.name !== prepare || next.params.jobId !== jobId) throw Error('Unexpected preparation for this selection.');
    const started = await command(descriptor, prepare, next.params);
    if (!started.ok) return started;
    const ids = native ? { jobId, previewId: started.data.previewId } : { jobId, sequenceId: started.data.sequenceId };
    process.stderr.write(JSON.stringify({ name: prepare, ...ids }) + '\n');
    let result;
    do {
      await new Promise(resolve => setTimeout(resolve, 250));
      result = await command(descriptor, prepare + '.status', ids);
      if (!result.ok) return result;
    } while (result.data.status === 'running');
    next = result.data.nextCommand;
    if (result.data.status !== 'completed' || !next) {
      return { ok: false, code: 'COMMAND_FAILED', message: result.data.selectionIssue ?? result.data.error?.message ??
        result.data.reason ?? 'This preparation did not produce a unique placeable target.', preparation: ids };
    }
  }
  const expected = { snapshot: 'fla.snapshot.import', sequence: 'fla.sequence.import', graphic: 'fla.graphic.import' }[mode];
  if (next.name !== expected || next.params.jobId !== jobId ||
      (mode === 'snapshot' && next.params.previewId !== previewId)) throw Error('Unexpected import for this selection.');
  const reserved = placementLayerId ? { requestedLayerId: placementLayerId, ...(recoverOnly ? { recoverOnly: true } : {}) } : {};
  const placement = mode === 'graphic'
    ? { shotId, startTimeMs, ...(position !== undefined || initialScale !== undefined || placementLayerId ? { placement: { position, initialScale, ...reserved } } : {}) }
    : { placement: { shotId, position, initialScale, startTimeMs, ...reserved } };
  // Retain the caller's exact reserved layer before writing; the native owner
  // rejects an occupied ID rather than creating a duplicate after reopen.
  if (placementLayerId) process.stderr.write(JSON.stringify({ name: 'library.place', projectId: session.projectId,
    shotId, layerId: placementLayerId, expectedRevision, mode, ...(recoverOnly ? { recoverOnly: true } : {}) }) + '\n');
  try {
    const result = await command(descriptor, expected, { ...next.params, ...placement, session, expectedRevision });
    if (result.ok) result.data = { ...result.data, mode, jobId, previewId, shotId };
    else if (recoverOnly) return { ...result, outcomeUnknown: true };
    return result;
  } catch (error) {
    return { ok: false, code: 'CLI_ERROR', outcomeUnknown: true, message: error.message + ' Check the saved shot before retrying.' +
      (placementLayerId ? ` Verify exact layer ${placementLayerId} in shot ${shotId} of project ${session.projectId}.` : '') };
  }
}

const flaBatch = {
  name: 'fla.batch', limit: 4, atomic: false,
  operations: ['library.inspect', 'fla.inspect.start', 'fla.inspect.preview', 'fla.raster.import', 'fla.snapshot.import',
    'fla.graphic.import', 'fla.sequence.import', 'fla.parts.import'],
  parameters: 'operations: [{name, params}] using each command help. Imports require outer session and expectedRevision.',
};

async function runFlaBatch(descriptor, input, folder) {
  const { operations, session } = input;
  let revision = input.expectedRevision;
  if (!Array.isArray(operations) || !operations.length || operations.length > flaBatch.limit ||
    operations.some(step => !flaBatch.operations.includes(step?.name) || !step.params ||
      typeof step.params !== 'object' || Array.isArray(step.params) || 'session' in step.params ||
      'expectedRevision' in step.params || (step.name.endsWith('.import') && (!session || !Number.isInteger(revision))))) {
    throw new Error(flaBatch.parameters);
  }
  const steps = [];
  let writesPaused = false;
  for (const { name, params } of operations) {
    const write = name.endsWith('.import');
    if (write && writesPaused) {
      steps.push({ name, status: 'skipped', message: 'Check the previous import and refresh state.' });
      continue;
    }
    let result;
    try {
      result = await command(descriptor, name, write ? { ...params, session, expectedRevision: revision } : params);
      if (!write && result.ok) {
        const preview = name === 'fla.inspect.preview';
        const ids = { jobId: result.data.jobId, ...(preview ? { previewId: result.data.previewId } : {}) };
        process.stderr.write(JSON.stringify({ index: steps.length, name, ...ids }) + '\n');
        while (result.ok && result.data.status === 'running') {
          await new Promise(resolve => setTimeout(resolve, 250));
          result = await command(descriptor, preview ? 'fla.inspect.preview.status'
            : name === 'library.inspect' ? 'library.inspect.status' : 'fla.inspect.status', ids);
        }
        if (result.ok && folder && (preview || name === 'library.inspect')) await deliverImages(result.data, folder);
      }
    } catch (error) {
      result = { ok: false, code: 'CLI_ERROR', message: error.message };
    }
    if (write) {
      const next = result.data?.revision ?? result.data?.savedRevision;
      if (result.ok && result.data.editorSynced && Number.isInteger(next)) revision = next;
      else writesPaused = true;
    }
    const status = !result.ok ? 'failed' : !write ? result.data.status : writesPaused ? 'unconfirmed' : 'completed';
    steps.push({ name, status, result });
  }
  return { ok: true, data: { steps, revision, allSucceeded: steps.every(step =>
    step.status === 'completed' && step.result?.data?.allSucceeded !== false) && !writesPaused } };
}

// No data flows over this local startup gate. The OS releases it when a
// launcher exits, so stale lock files cannot prevent a future cold start.
function tryDesktopStartupGate() {
  const directory = path.resolve(defaultSessionDirs()[0]);
  const key = createHash('sha256').update(directory.toLowerCase()).digest('hex').slice(0, 32);
  const address = '\\\\.\\pipe\\panda-stage-start-' + key;
  return new Promise((resolve, reject) => {
    const gate = net.createServer(socket => socket.destroy());
    gate.once('error', error => error.code === 'EADDRINUSE' ? resolve(undefined) : reject(error));
    gate.listen(address, () => resolve(gate));
  });
}

async function awaitPackagedStreamSession(startEditor, acquireStartupGate, production = false) {
  const expiry = performance.now() + 15_000;
  const discoverSessions = async () => (await Promise.all(defaultSessionDirs().map(dir => discover(dir, expiry)))).flat();
  let gate, pid, selectedId;
  try {
    let live = await discoverSessions();
    do {
      if (live.length > 1) return { ok: false, code: 'SESSION_REQUIRED',
        message: 'More than one desktop session is live. Select one with --session; no command was sent.' };
      const session = live[0];
      if (session && pid === undefined) {
        selectedId ??= session.info.sessionId;
        if (session.info.sessionId !== selectedId) return { ok: false, code: 'STALE_SESSION',
          message: 'The desktop session changed while starting. Select the intended editor explicitly; no command was sent.' };
        if (production || session.editorReady !== false) return { ok: true, session };
      } else if (session && session.processId === pid && (production || session.editorReady === true)) {
        return { ok: true, session, startedEditor: true };
      }
      if (!session && !gate && !selectedId) {
        gate = await acquireStartupGate();
        if (gate) {
          // A concurrent launcher may have created the session before we got the gate.
          live = await discoverSessions();
          if (!live.length && performance.now() < expiry) pid = production ? await startEditor('episode-worker') : await startEditor();
          else continue;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 125));
      live = await discoverSessions();
    } while (performance.now() < expiry);
    return { ok: false, code: 'UNAVAILABLE',
      message: 'The desktop did not become ready. Check sessions and select the intended editor; no command was sent.' };
  } catch (error) {
    if (error.code !== 'ETIMEDOUT') throw error;
    return { ok: false, code: 'SESSION_REQUIRED',
      message: 'An editor did not answer in time. Check sessions and select the intended editor explicitly; no command was sent.' };
  } finally { if (gate) gate.close(); }
}

// MCP is only a stdio adapter. Keep grants, project guards and actual command
// validation in Main; never let a tool select the socket, files or another name.
const mcpFields = {
  background: { type: 'boolean' },
  session: { type: 'object' }, expected: { type: ['object', 'null'] }, expectedRevision: { type: 'integer', minimum: 0 },
  action: { type: 'object' }, sheet: { type: 'object' }, target: { type: 'object' }, snapshot: { type: 'object' },
  shotIds: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 12 },
  frameIndexesByShot: { type: 'object' }, qaByShot: { type: 'object' },
};
const mcpTools = [
  ['session.info', 'Read the selected local session ID or check wireRequestId.', '', 'wireRequestId'],
  ['help', 'Read installed command parameters before issuing a production request.', 'command'],
  ['query', 'Read project identity, revision or production context.', 'target', 'snapshot'],
  ['episode.build', 'V2 create: mode=create, sessionId, operationId, action (submit/status/cancel). Preview: mode=plan, session, expectedRevision, sheet. Omit mode only for legacy episode.produce.', '', 'mode sessionId operationId action session expectedRevision sheet'],
  ['episode.patch', 'V2 update sheet. Plan before apply; use the exact active project and revision.', 'mode session expectedRevision sheet'],
  ['project.open', 'Open an authorized project. Never discard unsaved work. Set background:true only for the initial episode-worker open.', 'sessionId expected projectRoot', 'background'],
  ['dialogue.update', 'Update one authorized dialogue text at the exact current revision. Does not save.', 'session expectedRevision shotId dialogueId text'],
  ['project.save', 'Save the exact authorized project revision.', 'sessionId expected'],
  ['observe.storyboard', 'Inline PNG contact sheet for selected shotIds at the exact revision.', 'session expectedRevision shotIds', 'frameIndexesByShot qaByShot'],
  ['export.prepare', 'Prepare a local export to an authorized destination.', 'session expectedRevision jobId outputPath target'],
  ['export.start', 'Start the prepared export only after checking the plan.', 'session jobId'],
  ['job.status', 'Inspect the original job receipt.', 'jobId'],
].map(([name, description, fields, optional]) => {
  const keys = [fields, optional].filter(Boolean).join(' ').split(' ');
  return { name, description, inputSchema: {
    type: 'object', properties: Object.fromEntries(keys.map(key => [key, mcpFields[key] ?? { type: 'string' }])),
    ...(fields && { required: fields.split(' ') }), additionalProperties: true,
  } };
});

function mcpResult(result) {
  const content = [];
  if (result.ok && result.data?.overviewPngBase64) {
    const { overviewPngBase64, ...data } = result.data;
    content.push({ type: 'image', mimeType: 'image/png', data: overviewPngBase64 });
    result = { ...result, data };
  }
  content.unshift({ type: 'text', text: JSON.stringify(result) });
  return { content, isError: !result.ok || result.data?.allSucceeded === false };
}

async function runMcp(input, output, select) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  let descriptor, transport, initialized = false, ready = false;
  async function handle(line) {
    let id = null;
    const error = (code, message) => ({ id, error: { code, message } });
    let request;
    try { request = JSON.parse(line); } catch { return error(-32700, 'Parse error'); }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return error(-32600, 'Invalid request');
    if (request.id === undefined) {
      if (initialized && request.method === 'notifications/initialized') ready = true;
      return;
    }
    if (typeof request.id !== 'string' && !Number.isSafeInteger(request.id)) return error(-32600, 'Invalid request ID');
    id = request.id;
    const { method, params = {} } = request;
    if (!object(params)) return error(-32602, 'Invalid parameters');
    if (method === 'ping') return { id, result: {} };
    if (method === 'initialize' && !initialized) {
      if (typeof params.protocolVersion !== 'string' || !object(params.clientInfo) || !object(params.capabilities))
        return error(-32602, 'Missing client information');
      initialized = true;
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      return { id, result: { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'panda-stage', version: '1.0.0' } } };
    }
    if (!ready) return error(-32600, 'Initialize the MCP session first');
    if (method === 'tools/list') return { id, result: { tools: mcpTools } };
    if (method !== 'tools/call') return error(-32601, 'Method not found');
    const { name, arguments: args = {} } = params;
    const tool = mcpTools.find(entry => entry.name === name);
    if (!tool || !object(args) || Object.hasOwn(args, 'name') || tool.inputSchema.required?.some(key => !Object.hasOwn(args, key)) ||
        (name === 'project.open' && args.onDirty !== undefined && args.onDirty !== 'cancel'))
      return error(-32602, 'Unknown tool or invalid arguments');
    let command, prepared;
    try {
      command = normalizeEpisode({ ...args, name });
      if (isEpisodeSubmission(command)) prepared = prepareEpisodeCompilation(command);
      else if (Buffer.byteLength(line) > LOCAL_SHORT_REQUEST_LIMIT) throw new Error('Request too large.');
    } catch (reason) { return error(-32602, reason.message); }
    if (!descriptor) {
      // initialize/list never opens the product. Pin the first chosen session;
      // a disconnect must not switch a production write to another project.
      try {
        const selected = await select();
        if (!selected.descriptor) return { id, result: mcpResult(selected) };
        descriptor = selected.descriptor;
        transport = streamTransport(descriptor);
      } catch { return error(-32603, 'Cannot select a local Panda Stage session'); }
    }
    try {
      const result = name === 'observe.storyboard' ? await runStoryboard(descriptor, args)
        : prepared ? (await submitOverStream(transport, prepared)).result
          : (await transport.send(command)).result;
      return { id, result: mcpResult(result) };
    } catch (reason) {
      return { id, result: mcpResult({ ok: false, code: 'UNAVAILABLE',
        ...(reason.sent && { outcomeUnknown: true, wireRequestId: reason.wireRequestId }),
        message: 'No receipt. Inspect the original session and operation before retrying.' }) };
    }
  }
  try {
    for await (const line of streamLines(input)) {
      const reply = await handle(line);
      if (reply) await writeResult(output, { jsonrpc: '2.0', ...reply });
    }
    return 0;
  } catch {
    await writeResult(output, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid or oversized MCP input' } });
    return 1;
  } finally { transport?.close(); }
}

async function selectDesktop(name, options, startEditor, acquireStartupGate) {
  const production = name === 'mcp' || name === 'episode.build';
  let descriptor, startedEditor;
  if (options['--session-file'] && name !== 'sessions') {
    descriptor = await readDescriptor(options['--session-file']);
  } else if ((name === 'stream' || production) && startEditor && !options['--session-dir'] && !options['--session']) {
    const ready = await awaitPackagedStreamSession(startEditor, acquireStartupGate, production);
    if (!ready.ok) return ready;
    descriptor = ready.session.descriptor;
    startedEditor = ready.startedEditor;
  } else {
    const folder = options['--session-dir'] ?? (options['--session-file'] && path.dirname(options['--session-file']));
    const sessions = (await Promise.all((folder ? [folder] : defaultSessionDirs()).map(dir => discover(dir)))).flat();
    if (name === 'sessions') return { ok: true, data: { sessions: sessions.map(session => session.info) } };
    const chosen = options['--session']
      ? sessions.find(session => session.info.sessionId === options['--session'])
      : sessions.length === 1 ? sessions[0] : undefined;
    if (!chosen) return { ok: false, code: 'SESSION_REQUIRED', message: sessions.length > 1
      ? 'Choose a live session ID from sessions with --session.' : 'No matching desktop session. Open Panda Stage or copy its session command.' };
    descriptor = chosen.descriptor;
  }
  return { descriptor, startedEditor };
}

async function main(args, output, input, startEditor, acquireStartupGate) {
  const options = {};
  while (['--session-file', '--session-dir', '--session', '--image-dir'].includes(args[0])) {
    const flag = args.shift();
    const value = args.shift();
    if (!value || options[flag]) throw new Error('Missing or repeated session option.');
    options[flag] = value;
  }
  const [name, rawParams, fileParam, ...extra] = args;
  if (!name || extra.length || (rawParams === '--params-file' ? !fileParam : fileParam) ||
      (options['--session-file'] && (options['--session-dir'] || options['--session']))) {
    throw new Error('Usage: node panda-live.cjs [--session-dir <folder> | --session-file <file>] [--session <id>] <command> [JSON | - | --params-file <file>]');
  }
  if (name === 'help' && rawParams === 'stream' && !options['--image-dir']) return streamHelpResult();
  if (name === 'stream' && (rawParams || options['--image-dir'])) {
    throw new Error('stream reads newline-delimited JSON from stdin; do not pass command parameters.');
  }
  const select = () => selectDesktop(name, options, startEditor, acquireStartupGate);
  if (name === 'mcp') {
    if (rawParams !== undefined || options['--image-dir']) throw new Error('mcp uses stdio without file output or command parameters.');
    return runMcp(input, output, select);
  }
  const discoveryStarted = performance.now();
  const selected = await select();
  if (!selected.descriptor) return selected;
  const { descriptor, startedEditor } = selected;
  if (name === 'stream') {
    return runStream(descriptor, () => findLiveSessions(options), input, output, {
      discoveryMs: performance.now() - discoveryStarted, startupToReadyMs: process.uptime() * 1000,
      ...(startedEditor && { startedEditor: true }),
    });
  }
  let params = {};
  const largeInput = ['production.submit', 'episode.compile', 'episode.build', 'episode.patch'].includes(name);
  const paramsLimit = largeInput ? LOCAL_PRODUCTION_REQUEST_LIMIT : LOCAL_SHORT_REQUEST_LIMIT;
  const boardCheckpointFile = name === 'library.board' && rawParams === '--params-file' &&
    path.basename(fileParam) === 'remaining.json' && path.basename(path.dirname(path.resolve(fileParam))).startsWith('panda-board-');
  if (rawParams === '--params-file') {
    const file = await fs.open(fileParam, 'r');
    try {
      const buffer = Buffer.alloc((boardCheckpointFile ? LIBRARY_BOARD_CHECKPOINT_LIMIT : paramsLimit) + 1);
      if (!(await file.stat()).isFile()) throw new Error('Command parameters must be a regular file.');
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length === buffer.length) throw new Error('Command parameters are too large.');
      const bytes = buffer.subarray(0, length);
      params = JSON.parse(largeInput ? decodeProductionParameters(bytes) : bytes.toString('utf8').replace(/^\uFEFF/u, ''));
      if (length > paramsLimit && (!boardCheckpointFile || !Array.isArray(params?.checkpointItems))) {
        throw new Error('Command parameters are too large.');
      }
    } finally { await file.close(); }
  } else if (rawParams) {
    params = name === 'help' && /^[a-z.]+$/u.test(rawParams)
      ? { command: rawParams } : JSON.parse(rawParams === '-' ? largeInput
        ? await readProductionStdin(input, paramsLimit) : await readStdin(paramsLimit) : rawParams);
  }
  if (!params || Array.isArray(params) || typeof params !== 'object') throw new Error('Parameters must be a JSON object.');
  const folder = options['--image-dir'];
  if (name === 'library.board') return buildLibraryBoard(descriptor, params, folder, rawParams === '--params-file' ? fileParam : undefined);
  if (name === 'help' && params.command === 'library.board') return { ok: true, data: libraryBoard };
  if (name === 'help' && params.command === 'library.place') return { ok: true, data: libraryPlace };
  if (name === 'fla.batch') return runFlaBatch(descriptor, params, folder);
  if (name === 'observe.storyboard') return runStoryboard(descriptor, params, folder);
  if (name === 'help' && params.command === 'observe.storyboard') return { ok: true, data: storyboardHelp };
  if (name === 'help' && params.command === 'fla.batch') return { ok: true, data: flaBatch };
  if (folder && !visualCommands.includes(name)) throw new Error('Use --image-dir only for visual reads.');
  if (name === 'storyboard.repair') return repairStoryboard(descriptor, params);
  if (name === 'library.place') return placeLibrarySymbol(descriptor, params);
  const request = normalizeEpisode({ ...params, name });
  const episodeInput = isEpisodeSubmission(request);
  if ((request.name === 'episode.compile' || name === 'episode.build') && !episodeInput && Buffer.byteLength(JSON.stringify(params)) > LOCAL_SHORT_REQUEST_LIMIT)
    throw new Error('Only episode.compile create submit or V2 plan/apply may exceed the ordinary request limit.');
  const result = name === 'production.submit' || episodeInput ? await submitProduction(descriptor, params, request.name) : await command(descriptor, request.name, params);
  const fullCapabilities = name === 'capabilities' && Object.keys(params).length === 0;
  if (fullCapabilities && result.ok) {
    result.data.cliFlaBatch = flaBatch;
    result.data.cliLibraryPlace = libraryPlace;
    result.data.cliLibraryBoard = libraryBoard;
    result.data.cliStoryboard = storyboardHelp;
  }
  if (result.ok && folder) await deliverImages(result.data, folder);
  if (result.ok && (fullCapabilities || (name === 'help' && visualCommands.includes(params.command)))) {
    result.data.cliImageOutput = { option: '--image-dir', commands: visualCommands, cleanup: 'caller' };
  }
  return result;
}

async function runDesktopAutomationCli(args, output = process.stdout, input = process.stdin, startEditor, acquireStartupGate = tryDesktopStartupGate) {
  let result;
  try {
    result = await main(args, output, input, startEditor, acquireStartupGate);
    if (typeof result === 'number') return result;
  } catch (error) {
    result = { ok: false, code: 'CLI_ERROR', message: error.message };
  }
  // app.exit() does not drain stdout, so wait for the result write in both launch modes.
  await writeResult(output, result);
  return !result.ok || result.data?.allSucceeded === false ? 1 : 0;
}

// The Windows launcher uses Electron's Node runtime for reliable stdin pipes.
// Start the GUI with the same executable but without Node mode or CLI arguments.
function startPackagedEditor(mode) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('node:child_process');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, mode === 'episode-worker' ? ['--episode-worker'] : [], { detached: true, stdio: 'ignore', env });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child.pid); });
  });
}

function isInstalledWindowsCli() {
  if (process.platform !== 'win32' || !process.versions.electron || process.env.ELECTRON_RUN_AS_NODE !== '1') return false;
  // Development Electron can also run the source script in Node mode.
  const { dir, base } = path.win32.parse(process.execPath);
  return (base.toLowerCase() === 'panda stage.exe' || isArsenalPreview()) &&
    path.win32.relative(dir, __filename).toLowerCase() === 'resources\\automation\\panda-live.cjs';
}

if (require.main === module) {
  const startEditor = isInstalledWindowsCli() ? startPackagedEditor : undefined;
  void runDesktopAutomationCli(process.argv.slice(2), process.stdout, process.stdin, startEditor).then(code => { process.exitCode = code; }, error => {
    console.error('Could not write the Panda Stage CLI result:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { runDesktopAutomationCli, startPackagedEditor };
