'use strict';

const { closeSync, fstatSync, ftruncateSync, lstatSync, openSync, realpathSync, statSync, writeFileSync } = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');

function resolveOutputPath(path) {
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(resolveOutputPath(parent), basename(path));
  }
  return realpathSync.native(path);
}

function statIfPresent(path) {
  try {
    return statSync(path, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function sameFile(first, second) {
  return Boolean(first && second && first.dev === second.dev && first.ino === second.ino);
}

const inputCollision = () => new Error('FLA receipt --out must not refer to the FLA input file.');

function assertFlaReceiptSeparateFromSource(sourcePath, outPath) {
  const source = resolveOutputPath(resolve(sourcePath));
  const output = resolveOutputPath(resolve(outPath));
  const comparePath = process.platform === 'win32' ? (path) => path.toLowerCase() : (path) => path;
  const sourceStat = statIfPresent(source);
  const outputStat = statIfPresent(output);
  if (sourceStat && outputStat ? sameFile(sourceStat, outputStat) : comparePath(source) === comparePath(output)) {
    throw inputCollision();
  }
}

function writeFlaEvidence(sourcePath, outPath, bytes) {
  assertFlaReceiptSeparateFromSource(sourcePath, outPath);
  // Never open with truncation. Check and write the same opened file, even
  // if an output link is changed between preflight and the open.
  let fd;
  try {
    fd = openSync(outPath, 'r+');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fd = openSync(outPath, 'wx');
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (sameFile(statIfPresent(sourcePath), opened)) throw inputCollision();
    if (!opened.isFile()) throw new Error('FLA receipt --out must be a regular file.');
    ftruncateSync(fd, 0);
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function writeFlaReceipt(sourcePath, outPath, receipt) {
  writeFlaEvidence(sourcePath, outPath, `${JSON.stringify(receipt, null, 2)}\n`);
}

module.exports = { assertFlaReceiptSeparateFromSource, writeFlaEvidence, writeFlaReceipt };
