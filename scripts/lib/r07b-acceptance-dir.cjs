'use strict';

// R07-B (#1517 P2-02) acceptance-run directory ownership.
//
// A run directory is created once for a fresh run and is never recursively
// deleted by the verifier. `break` refuses to reuse an existing directory;
// `resolve` only accepts the directory created by its own run (matching
// owner marker) so a mistyped path cannot point the verifier at a real
// project, another verifier's evidence or unknown files.

const fs = require('node:fs');
const path = require('node:path');

const OWNER_FILE = 'r07b-owner.json';
const OWNER_VALUE = 'r07b-fla-character-recovery';
const RUN_ID_PATTERN = /^r07b-run-[0-9a-z-]{8,80}$/u;

function assertRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new Error('Invalid R07-B run id: ' + String(runId));
  }
  return runId;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function assertRealDirectory(target, label) {
  const stat = lstatOrNull(target);
  if (!stat) throw new Error(label + ' does not exist: ' + target);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(label + ' must be a real directory, not a link or file: ' + target);
  }
  return stat;
}

function runDirectory(baseDirectory, runId) {
  assertRunId(runId);
  const base = path.resolve(baseDirectory);
  assertRealDirectory(base, 'Acceptance base directory');
  const target = path.join(base, runId);
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Run directory escapes the acceptance base: ' + target);
  }
  return target;
}

/**
 * Creates a brand-new run directory. An existing path is always refused, which
 * protects unknown evidence even when the caller passed a mistyped directory.
 */
function createRunDirectory(baseDirectory, runId) {
  const target = runDirectory(baseDirectory, runId);
  const existing = lstatOrNull(target);
  if (existing) {
    throw new Error('Refusing to reuse an existing R07-B run directory: ' + target);
  }
  fs.mkdirSync(target, { recursive: false });
  fs.writeFileSync(
    path.join(target, OWNER_FILE),
    JSON.stringify({ owner: OWNER_VALUE, runId, createdAt: new Date().toISOString() }, null, 2),
    'utf8',
  );
  return target;
}

/**
 * Resolves the run directory created by the same run. Any missing marker,
 * different owner or different run id is refused without touching the path.
 */
function assertRunDirectory(baseDirectory, runId) {
  const target = runDirectory(baseDirectory, runId);
  assertRealDirectory(target, 'R07-B run directory');
  const markerPath = path.join(target, OWNER_FILE);
  const markerStat = lstatOrNull(markerPath);
  if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile()) {
    throw new Error('R07-B run directory has no owner marker: ' + target);
  }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch (error) {
    throw new Error('R07-B run owner marker is unreadable: ' + target, { cause: error });
  }
  if (marker?.owner !== OWNER_VALUE || marker?.runId !== runId) {
    throw new Error('R07-B run directory belongs to another owner or run: ' + target);
  }
  return target;
}

module.exports = {
  OWNER_FILE,
  OWNER_VALUE,
  RUN_ID_PATTERN,
  assertRunDirectory,
  assertRunId,
  createRunDirectory,
  runDirectory,
};
