#!/usr/bin/env node
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const SESSION_FILENAME = /^desktop-automation-([a-f0-9-]{36})\.json$/u;

function call(port, request, timeout = 23_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.setEncoding('utf8');
    socket.setTimeout(timeout);
    let response = '';
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', chunk => { response += chunk; });
    socket.once('timeout', () => socket.destroy(new Error('Desktop command timed out.')));
    socket.once('error', reject);
    socket.once('end', () => {
      try { resolve(JSON.parse(response)); } catch { reject(new Error('The desktop editor returned an invalid result.')); }
    });
  });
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

async function readDescriptor(file) {
  const descriptor = JSON.parse(await fs.readFile(file, 'utf8'));
  const { protocol, port, credential } = descriptor;
  if (protocol !== 1 || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof credential !== 'string' || !/^[a-f0-9]{64}$/u.test(credential)) {
    throw new Error('Open the desktop tool drawer and copy the current session command.');
  }
  return { protocol, port, credential };
}

function command(descriptor, name, params, timeout) {
  const { port, protocol, credential } = descriptor;
  return call(port, { protocol, credential, command: { ...params, name } }, timeout);
}

async function submitProduction(descriptor, params) {
  if (Buffer.byteLength(JSON.stringify(params)) <= 60 * 1024) return command(descriptor, 'production.submit', params);
  if (typeof params.script !== 'string' && params.script?.version !== 1 && !Array.isArray(params.script?.units)) {
    throw new Error('Production upload requires text or a version 1 structured script.');
  }
  const bytes = Buffer.from(JSON.stringify(params.script), 'utf8');
  if (bytes.length > 256 * 1024) throw new Error('Production script exceeds the staging size limit.');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const staged = { ...params, script: { staged: digest } };
  if (Buffer.byteLength(JSON.stringify(staged)) > 60 * 1024) throw new Error('Production options are too large.');
  const size = 24 * 1024;
  const count = Math.ceil(bytes.length / size);
  for (let index = 0; index < count; index++) {
    const answer = await command(descriptor, 'production.stage', { session: params.session,
      operationId: params.operationId, index, count, digest,
      chunk: bytes.subarray(index * size, (index + 1) * size).toString('base64'),
    });
    if (!answer.ok) return answer;
    if (answer.data.status === 'submitted') break;
  }
  return command(descriptor, 'production.submit', staged);
}

function defaultSessionDirs() {
  const home = os.homedir();
  const appData = process.platform === 'win32' ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return ['Panda Stage', 'panda-stage'].map(name => path.join(appData, name));
}

async function discover(dir) {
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
        const result = await command(descriptor, 'session.info', {}, 700);
        const data = result.ok && result.data;
        if (data && data.protocol === descriptor.protocol &&
            data.sessionId === SESSION_FILENAME.exec(entry.name)[1] && typeof data.appVersion === 'string') {
          return { descriptor, info: { protocol: data.protocol, sessionId: data.sessionId, appVersion: data.appVersion } };
        }
      } catch { /* Disconnected or stale local session. */ }
      return null;
    }));
    for (const session of results) if (session) live.push(session);
  }
  return live.sort((a, b) => a.info.sessionId.localeCompare(b.info.sessionId));
}

const visualCommands = ['library.preview', 'asset.image.read', 'animation.frame.read',
  'character.appearance.read', 'fla.inspect.preview.status', 'fla.inspect.parts.status'];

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

const flaBatch = {
  name: 'fla.batch', limit: 4, atomic: false,
  operations: ['fla.inspect.start', 'fla.inspect.preview', 'fla.raster.import', 'fla.snapshot.import',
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
          result = await command(descriptor, preview ? 'fla.inspect.preview.status' : 'fla.inspect.status', ids);
        }
        if (result.ok && folder && preview) await deliverImages(result.data, folder);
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

async function main(args) {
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
  let descriptor;
  if (options['--session-file'] && name !== 'sessions') {
    descriptor = await readDescriptor(options['--session-file']);
  } else {
    const folder = options['--session-dir'] ?? (options['--session-file'] && path.dirname(options['--session-file']));
    const sessions = (await Promise.all((folder ? [folder] : defaultSessionDirs()).map(discover))).flat();
    if (name === 'sessions') return { ok: true, data: { sessions: sessions.map(session => session.info) } };
    const chosen = options['--session']
      ? sessions.find(session => session.info.sessionId === options['--session'])
      : sessions.length === 1 ? sessions[0] : undefined;
    if (!chosen) return { ok: false, code: 'SESSION_REQUIRED', message: sessions.length > 1
      ? 'Choose a live session ID from sessions with --session.' : 'No matching desktop session. Open Panda Stage or copy its session command.' };
    descriptor = chosen.descriptor;
  }
  let params = {};
  const paramsLimit = name === 'production.submit' ? 256 * 1024 : 64 * 1024;
  if (rawParams === '--params-file') {
    const file = await fs.open(fileParam, 'r');
    try {
      const buffer = Buffer.alloc(paramsLimit + 1);
      if (!(await file.stat()).isFile()) throw new Error('Command parameters must be a regular file.');
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length === buffer.length) throw new Error('Command parameters are too large.');
      params = JSON.parse(buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/u, ''));
    } finally { await file.close(); }
  } else if (rawParams) {
    params = name === 'help' && /^[a-z.]+$/u.test(rawParams)
      ? { command: rawParams } : JSON.parse(rawParams === '-' ? await readStdin(paramsLimit) : rawParams);
  }
  if (!params || Array.isArray(params) || typeof params !== 'object') throw new Error('Parameters must be a JSON object.');
  const folder = options['--image-dir'];
  if (name === 'fla.batch') return runFlaBatch(descriptor, params, folder);
  if (name === 'help' && params.command === 'fla.batch') return { ok: true, data: flaBatch };
  if (folder && !visualCommands.includes(name)) throw new Error('Use --image-dir only for visual reads.');
  const result = name === 'production.submit' ? await submitProduction(descriptor, params) : await command(descriptor, name, params);
  const fullCapabilities = name === 'capabilities' && Object.keys(params).length === 0;
  if (fullCapabilities && result.ok) result.data.cliFlaBatch = flaBatch;
  if (result.ok && folder) await deliverImages(result.data, folder);
  if (result.ok && (fullCapabilities || (name === 'help' && visualCommands.includes(params.command)))) {
    result.data.cliImageOutput = { option: '--image-dir', commands: visualCommands, cleanup: 'caller' };
  }
  return result;
}

async function runDesktopAutomationCli(args, output = process.stdout) {
  let result;
  try {
    result = await main(args);
  } catch (error) {
    result = { ok: false, code: 'CLI_ERROR', message: error.message };
  }
  // app.exit() does not drain stdout, so wait for the result write in both launch modes.
  await new Promise((resolve, reject) => {
    output.write(`${JSON.stringify(result)}\n`, error => error ? reject(error) : resolve());
  });
  return !result.ok || result.data?.allSucceeded === false ? 1 : 0;
}

if (require.main === module) {
  void runDesktopAutomationCli(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error('Could not write the Panda Stage CLI result:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { runDesktopAutomationCli };
