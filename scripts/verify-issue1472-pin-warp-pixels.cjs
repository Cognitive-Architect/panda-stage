#!/usr/bin/env node
/**
 * #1472 F1 real-pixel probe for the shared pin-warp Canvas 2D painter.
 *
 * This environment cannot run Electron (it crashes at startup), so the probe
 * drives the *actual* production painter (`src/renderer/stage/pinWarpCanvas.ts`,
 * transpiled from source with the repository's TypeScript compiler) inside a
 * headless Chromium page, on a real Canvas 2D rasterizer, and extracts JSON
 * from the dumped DOM.
 *
 * Contract under test (issue #1472 F1, extended for issue #1479 G1):
 * - a strict rest mesh must be pixel-identical to the ordinary image draw;
 * - a non-rest pure translation must keep the authored alpha of every interior
 *   pixel (opaque stays opaque; 50% alpha stays 50% alpha) with no lighter or
 *   darker triangle-seam lines;
 * - a curved non-rest pose must keep the authored alpha of its interior;
 * - a genuinely transparent / antialiased artwork edge must survive a warp with
 *   the same alpha as the ordinary image draw and no invented fringe;
 * - a transparent artwork area over an opaque lower layer must not erase or
 *   double-compose that lower layer (one final source-over blit);
 * - the same contract must hold on a device-pixel-ratio 2 context;
 * - #1479 G1: a folded mesh (top-middle pin dragged down 40/60/80/100/120 px)
 *   has `flippedTriangleCount > 0` at 80/100/120 px and genuinely overlapping
 *   destination triangles. The authored 50% alpha must not additively saturate
 *   to 255 in the overlap interior; flipped triangles must still be painted;
 *   the documented fold-mode degradation (antialiased seam lines inside the
 *   folded draw) must stay confined to the seam band; and releasing the fold
 *   must recover the ordinary rest draw.
 *
 * Fixtures are built with the production domain evaluator (`evaluatePinWarpMesh`)
 * so the mesh numbers match the issue baseline: 100x100 image, 4x3 mesh
 * (24 triangles), seamOverlap 0.5 local px, all pins translated by 10 px.
 *
 * Compiler note: `esbuild` is not present in this checkout (Vite 8 uses
 * rolldown), so the production module is transpiled with `node_modules/typescript`
 * `transpileModule` and injected into the page as a plain script; no new npm
 * dependency is used or added.
 *
 * Usage:
 *   node scripts/verify-issue1472-pin-warp-pixels.cjs
 *
 * Chrome discovery: `ISSUE1472_CHROME_PATH` / `CHROME_PATH` env override, then
 * the standard Windows Chrome install locations, then `where chrome`.
 * Exit code 1 when the pixel contract fails (the JSON summary is still printed).
 */
'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const PAINTER_PATH = path.join(ROOT, 'src', 'renderer', 'stage', 'pinWarpCanvas.ts');
const DOMAIN_ENTRY = path.join(ROOT, 'src', 'domain', 'pin-warp.ts');
const IMAGE_SIZE = 100;
const CANVAS_LOCAL_SIZE = 220;
const DEVICE_ORIGIN = 80;
const MESH_DENSITY = { columns: 4, rows: 3 };
/**
 * #1479 G1 folded-pose depths: the top-middle pin (index 1) is dragged straight
 * down by this many layer-local px. 40/60 px are the non-folding control poses;
 * 80/100/120 px fold the mesh (flipped triangles) and genuinely overlap.
 */
const FOLD_DEPTHS = [40, 60, 80, 100, 120];
/** Depths that must fold and therefore must not accumulate authored alpha. */
const FOLD_OVERLAP_DEPTHS = [80, 100, 120];
/** Distance from any destination triangle edge treated as fully covered interior. */
const FOLD_SEAM_BAND_LOCAL_PX = 1.25;
/** A pixel centre farther than this from every mesh edge is outside the mesh. */
const FOLD_OUTSIDE_MARGIN_LOCAL_PX = 2;
/** Allowed raster-rounding deviation for an authored alpha value (reporting). */
const ALPHA_TOLERANCE = 1;
/**
 * Contract allowance for real Canvas 2D antialiasing: at a mesh vertex, several
 * 8-bit antialiased clip coverages that partition one pixel can round a little
 * short of a full pixel. This is invisible raster rounding (a fraction of one
 * pixel's coverage), not a compositing seam: the pre-fix painter's seam dips are
 * 36-73/255 on thousands of pixels, far outside this allowance.
 */
const ALPHA_VERTEX_TOLERANCE = 16;

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(
    process.env.LOCALAPPDATA || '',
    'Google',
    'Chrome',
    'Application',
    'chrome.exe',
  ),
];

function log(message) {
  console.log(message);
}

function resolveChrome() {
  const override =
    process.env.ISSUE1472_CHROME_PATH ||
    process.env.CHROME_PATH ||
    process.env.PANDA_CHROME_PATH;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new Error(`Chrome override does not exist: ${override}`);
    }
    return override;
  }
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  try {
    const located = execFileSync('where', ['chrome'], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (located) return located;
  } catch {
    // fall through
  }
  throw new Error(
    'Chrome not found. Set ISSUE1472_CHROME_PATH to chrome.exe and retry.',
  );
}

function loadTypeScript() {
  return require(path.join(ROOT, 'node_modules', 'typescript'));
}

/** Transpiles the production painter to a plain-script IIFE body. */
function transpilePainter(ts) {
  const source = fs.readFileSync(PAINTER_PATH, 'utf8');
  const output = ts.transpileModule(source, {
    fileName: PAINTER_PATH,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      removeComments: false,
    },
  });
  const js = output.outputText;
  if (!js.includes('drawPinWarpImage') || !js.includes('isRestPinWarpMesh')) {
    throw new Error('Transpiled painter bundle is missing drawPinWarpImage.');
  }
  return js;
}

/**
 * Loads the production domain evaluator in Node. Only the TypeScript compiler
 * that the repository already depends on is used (no bundler, no new packages).
 */
function loadDomain(ts) {
  const previousLoader = require.extensions['.ts'];
  require.extensions['.ts'] = function compileTs(module, filename) {
    const source = fs.readFileSync(filename, 'utf8');
    const output = ts.transpileModule(source, {
      fileName: filename,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    });
    module._compile(output.outputText, filename);
  };
  try {
    return require(DOMAIN_ENTRY);
  } finally {
    if (previousLoader) {
      require.extensions['.ts'] = previousLoader;
    } else {
      delete require.extensions['.ts'];
    }
  }
}

function buildFixtures(domain) {
  const { evaluatePinWarpMesh, mlsRigid, pinWarpRectForImage, seedPinWarpPoints } =
    domain;
  const rect = pinWarpRectForImage(IMAGE_SIZE, IMAGE_SIZE);
  if (!rect) throw new Error('pinWarpRectForImage returned null');
  const restPins = seedPinWarpPoints(rect);

  const evaluate = (pins, label) => {
    const result = evaluatePinWarpMesh({
      restPins,
      pins,
      mesh: MESH_DENSITY,
      rect,
    });
    if (result.status !== 'valid') {
      throw new Error(`${label} mesh is invalid: ${result.reason}`);
    }
    return result.mesh;
  };

  const restMesh = evaluate(
    restPins.map((pin) => ({ x: pin.x, y: pin.y })),
    'rest',
  );
  const translationMesh = evaluate(
    restPins.map((pin) => ({ x: pin.x + 10, y: pin.y + 10 })),
    'translation',
  );
  // A genuinely curved / non-translation pose: the two interior pins twist in
  // opposite directions, so the piecewise-affine mesh is bent everywhere.
  const curvedPins = restPins.map((pin, index) => {
    if (index === 1) return { x: pin.x + 16, y: pin.y + 12 };
    if (index === 4) return { x: pin.x - 16, y: pin.y - 12 };
    return { x: pin.x, y: pin.y };
  });
  const curvedMesh = evaluate(curvedPins, 'curved');

  // #1479 G1: fold the top-middle pin straight down. Each depth is evaluated by
  // the production evaluator, so the flipped-triangle count is the real signal
  // the renderer has to consume.
  const signedArea = (a, b, c) =>
    ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
  const folded = FOLD_DEPTHS.map((depth) => {
    const pins = restPins.map((pin, index) =>
      index === 1 ? { x: pin.x, y: pin.y + depth } : { x: pin.x, y: pin.y },
    );
    const mesh = evaluate(pins, `folded-${depth}`);
    const flippedTriangles = [];
    mesh.triangles.forEach(([a, b, c], index) => {
      const restArea = signedArea(
        mesh.restVertices[a],
        mesh.restVertices[b],
        mesh.restVertices[c],
      );
      const shownArea = signedArea(mesh.vertices[a], mesh.vertices[b], mesh.vertices[c]);
      if (Math.sign(shownArea) !== Math.sign(restArea)) flippedTriangles.push(index);
    });
    if (flippedTriangles.length !== mesh.flippedTriangleCount) {
      throw new Error(
        `folded-${depth}: flipped triangles ${flippedTriangles.length} != reported ${mesh.flippedTriangleCount}`,
      );
    }
    return { depth, flippedTriangleCount: mesh.flippedTriangleCount, flippedTriangles, mesh };
  });

  const pairs = restPins.map((from, index) => ({ from, to: curvedPins[index] }));
  const mapSourcePoint = (sourceX, sourceY) =>
    mlsRigid(pairs, { x: rect.x + sourceX, y: rect.y + sourceY });

  // Opaque artwork core probe points (source pixels well inside the disc).
  const artworkCorePoints = [];
  for (let sourceY = 20; sourceY <= 80; sourceY += 5) {
    for (let sourceX = 20; sourceX <= 80; sourceX += 5) {
      const dx = sourceX - IMAGE_SIZE / 2;
      const dy = sourceY - IMAGE_SIZE / 2;
      if (Math.hypot(dx, dy) > 30) continue;
      artworkCorePoints.push(mapSourcePoint(sourceX, sourceY));
    }
  }
  // Far outside the disc (image corners): must stay fully transparent.
  const artworkFringePoints = [
    [5, 5],
    [IMAGE_SIZE - 5, 5],
    [5, IMAGE_SIZE - 5],
    [IMAGE_SIZE - 5, IMAGE_SIZE - 5],
  ].map(([sourceX, sourceY]) => mapSourcePoint(sourceX, sourceY));

  return {
    imageSize: IMAGE_SIZE,
    canvasSize: CANVAS_LOCAL_SIZE,
    origin: DEVICE_ORIGIN,
    rect,
    meshes: { restMesh, translationMesh, curvedMesh },
    folded,
    foldDepths: FOLD_DEPTHS,
    foldOverlapDepths: FOLD_OVERLAP_DEPTHS,
    foldSeamBandLocalPx: FOLD_SEAM_BAND_LOCAL_PX,
    foldOutsideMarginLocalPx: FOLD_OUTSIDE_MARGIN_LOCAL_PX,
    artworkCorePoints,
    artworkFringePoints,
    seamOverlap: translationMesh.seamOverlap,
    triangleCount: translationMesh.triangles.length,
  };
}

function buildPage(painterJs, fixtures) {
  const fixtureJson = JSON.stringify(fixtures);
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>issue1472-probe</title></head>
<body>
<pre id="result">PENDING</pre>
<script>
(function () {
  'use strict';
  var module = { exports: {} };
  var exports = module.exports;
${painterJs}
  var api = module.exports;
  var F = ${fixtureJson};
  var SIZE = F.imageSize;
  var RECT = F.rect;
  var ORIGIN = F.origin;
  var CANVAS = F.canvasSize;
  var ALPHA_TOL = ${ALPHA_TOLERANCE};
  var ALPHA_VERTEX_TOL = ${ALPHA_VERTEX_TOLERANCE};

  function makeCanvas(width, height) {
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  function contextOf(canvas) {
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no 2d context');
    return ctx;
  }
  function makeSolidImage(rgb, alphaByte) {
    var canvas = makeCanvas(SIZE, SIZE);
    var ctx = contextOf(canvas);
    ctx.fillStyle = 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + (alphaByte / 255) + ')';
    ctx.fillRect(0, 0, SIZE, SIZE);
    return canvas;
  }
  function makeDiscImage(rgb) {
    var canvas = makeCanvas(SIZE, SIZE);
    var ctx = contextOf(canvas);
    ctx.fillStyle = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
    ctx.beginPath();
    ctx.arc(SIZE / 2, SIZE / 2, 42, 0, Math.PI * 2);
    ctx.fill();
    return canvas;
  }
  function makeTarget(scale, backgroundRgb) {
    var canvas = makeCanvas(Math.round(CANVAS * scale), Math.round(CANVAS * scale));
    var ctx = contextOf(canvas);
    ctx.setTransform(scale, 0, 0, scale, ORIGIN * scale, ORIGIN * scale);
    if (backgroundRgb) {
      ctx.fillStyle = 'rgb(' + backgroundRgb.join(',') + ')';
      ctx.fillRect(-ORIGIN, -ORIGIN, CANVAS, CANVAS);
    }
    return { canvas: canvas, ctx: ctx, scale: scale };
  }
  function paintWarp(target, image, mesh) {
    target.ctx.save();
    api.drawPinWarpImage(target.ctx, image, mesh);
    target.ctx.restore();
  }
  function paintPlain(target, image, offset) {
    var dx = offset ? offset.x : 0;
    var dy = offset ? offset.y : 0;
    target.ctx.save();
    target.ctx.drawImage(image, RECT.x + dx, RECT.y + dy);
    target.ctx.restore();
  }
  function readPixels(target) {
    return target.ctx.getImageData(0, 0, target.canvas.width, target.canvas.height);
  }
  function deviceOf(localX, localY, scale) {
    return {
      x: Math.round(localX * scale + ORIGIN * scale),
      y: Math.round(localY * scale + ORIGIN * scale),
    };
  }
  function translationOf(mesh) {
    return {
      x: mesh.vertices[0].x - mesh.restVertices[0].x,
      y: mesh.vertices[0].y - mesh.restVertices[0].y,
    };
  }
  function samePoint(a, b) {
    return a.x === b.x && a.y === b.y;
  }

  function alphaMetrics(pixels, points, expectedAlpha) {
    var data = pixels.data;
    var width = pixels.width;
    var min = 256;
    var max = -1;
    var sum = 0;
    var anomalies = 0;
    var contractAnomalies = 0;
    var maxDeviation = 0;
    var worst = [];
    for (var i = 0; i < points.length; i += 1) {
      var index = (points[i].y * width + points[i].x) * 4 + 3;
      var alpha = data[index];
      if (alpha < min) min = alpha;
      if (alpha > max) max = alpha;
      sum += alpha;
      var deviation = Math.abs(alpha - expectedAlpha);
      if (deviation > maxDeviation) maxDeviation = deviation;
      if (deviation > ALPHA_TOL) anomalies += 1;
      if (deviation > ALPHA_VERTEX_TOL) contractAnomalies += 1;
      if (deviation > ALPHA_TOL) {
        worst.push({ x: points[i].x, y: points[i].y, alpha: alpha, deviation: deviation });
        worst.sort(function (left, right) {
          return right.deviation - left.deviation;
        });
        if (worst.length > 6) worst.length = 6;
      }
    }
    return {
      samples: points.length,
      expectedAlpha: expectedAlpha,
      alphaMin: min,
      alphaMax: max,
      alphaMean: Math.round((sum / points.length) * 100) / 100,
      alphaAnomaliesBeyondTolerance: anomalies,
      alphaAnomaliesBeyondContractTolerance: contractAnomalies,
      alphaMaxDeviation: maxDeviation,
      worstPixels: worst,
    };
  }

  function translationInteriorPoints(mesh, border, scale) {
    var t = translationOf(mesh);
    var points = [];
    for (var sourceY = border; sourceY < SIZE - border; sourceY += 1) {
      for (var sourceX = border; sourceX < SIZE - border; sourceX += 1) {
        var local = { x: RECT.x + sourceX + t.x, y: RECT.y + sourceY + t.y };
        var base = deviceOf(local.x, local.y, scale);
        for (var oy = 0; oy < scale; oy += 1) {
          for (var ox = 0; ox < scale; ox += 1) {
            points.push({ x: base.x + ox, y: base.y + oy });
          }
        }
      }
    }
    return points;
  }

  function regionDevicePoints(regionLocal, scale) {
    var points = [];
    var startX = Math.round(regionLocal.x * scale + ORIGIN * scale);
    var startY = Math.round(regionLocal.y * scale + ORIGIN * scale);
    var endX = Math.round((regionLocal.x + regionLocal.width) * scale + ORIGIN * scale);
    var endY = Math.round((regionLocal.y + regionLocal.height) * scale + ORIGIN * scale);
    for (var y = startY; y < endY; y += 1) {
      for (var x = startX; x < endX; x += 1) {
        points.push({ x: x, y: y });
      }
    }
    return points;
  }

  // ---- #1479 G1 folded-mesh geometry / pixel analysis ---------------------
  function triangleOf(mesh, index) {
    var t = mesh.triangles[index];
    return [mesh.vertices[t[0]], mesh.vertices[t[1]], mesh.vertices[t[2]]];
  }

  function pointInTriangle(point, a, b, c) {
    var s1 = (point.x - b.x) * (a.y - b.y) - (a.x - b.x) * (point.y - b.y);
    var s2 = (point.x - c.x) * (b.y - c.y) - (b.x - c.x) * (point.y - c.y);
    var s3 = (point.x - a.x) * (c.y - a.y) - (c.x - a.x) * (point.y - a.y);
    var hasNegative = s1 < 0 || s2 < 0 || s3 < 0;
    var hasPositive = s1 > 0 || s2 > 0 || s3 > 0;
    return !(hasNegative && hasPositive);
  }

  function segmentDistance(point, a, b) {
    var dx = b.x - a.x;
    var dy = b.y - a.y;
    var lengthSquared = dx * dx + dy * dy;
    if (!(lengthSquared > 1e-18)) {
      return Math.hypot(point.x - a.x, point.y - a.y);
    }
    var t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
  }

  /**
   * Visits every device pixel around the folded mesh and classifies it by mesh
   * coverage and distance to the nearest destination triangle edge:
   * - 'overlapInterior': fully covered interior of two or more triangles (the G1
   *   defect region);
   * - 'singleInterior': fully covered interior of exactly one triangle;
   * - 'flippedInterior': the singleInterior pixels owned by a flipped triangle
   *   (proves flipped triangles are painted);
   * - 'seamBand': within FOLD_SEAM_BAND_LOCAL_PX of a triangle edge (the
   *   documented fold-mode antialiased seam band);
   * - 'farOutside': more than FOLD_OUTSIDE_MARGIN_LOCAL_PX away from the mesh
   *   (must stay transparent, no invented fringe);
   * - 'allCovered': every pixel covered by at least one triangle.
   */
  function classifyMeshSamples(mesh, flippedTriangles, pixels, scale, visit) {
    var triangles = [];
    for (var i = 0; i < mesh.triangles.length; i += 1) {
      triangles.push(triangleOf(mesh, i));
    }
    var edges = [];
    for (var e = 0; e < triangles.length; e += 1) {
      edges.push([triangles[e][0], triangles[e][1]]);
      edges.push([triangles[e][1], triangles[e][2]]);
      edges.push([triangles[e][2], triangles[e][0]]);
    }
    var flipped = {};
    for (var f = 0; f < flippedTriangles.length; f += 1) flipped[flippedTriangles[f]] = true;
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    for (var v = 0; v < mesh.vertices.length; v += 1) {
      var vertex = mesh.vertices[v];
      if (vertex.x < minX) minX = vertex.x;
      if (vertex.y < minY) minY = vertex.y;
      if (vertex.x > maxX) maxX = vertex.x;
      if (vertex.y > maxY) maxY = vertex.y;
    }
    var left = Math.max(0, Math.floor(minX * scale + ORIGIN * scale) - 2);
    var top = Math.max(0, Math.floor(minY * scale + ORIGIN * scale) - 2);
    var right = Math.min(pixels.width - 1, Math.ceil(maxX * scale + ORIGIN * scale) + 2);
    var bottom = Math.min(pixels.height - 1, Math.ceil(maxY * scale + ORIGIN * scale) + 2);
    var data = pixels.data;
    var width = pixels.width;
    for (var y = top; y <= bottom; y += 1) {
      for (var x = left; x <= right; x += 1) {
        var local = {
          x: (x + 0.5 - ORIGIN * scale) / scale,
          y: (y + 0.5 - ORIGIN * scale) / scale,
        };
        var covering = [];
        for (var t = 0; t < triangles.length; t += 1) {
          if (pointInTriangle(local, triangles[t][0], triangles[t][1], triangles[t][2])) {
            covering.push(t);
          }
        }
        var edgeDistance = Infinity;
        for (var k = 0; k < edges.length; k += 1) {
          var distance = segmentDistance(local, edges[k][0], edges[k][1]);
          if (distance < edgeDistance) edgeDistance = distance;
        }
        var sample = {
          x: x,
          y: y,
          local: local,
          alpha: data[(y * width + x) * 4 + 3],
          covering: covering,
          edgeDistance: edgeDistance,
        };
        if (covering.length === 0) {
          if (edgeDistance > F.foldOutsideMarginLocalPx) visit('farOutside', sample);
          continue;
        }
        visit('allCovered', sample);
        if (edgeDistance <= F.foldSeamBandLocalPx) {
          visit('seamBand', sample);
        } else if (covering.length >= 2) {
          visit('overlapInterior', sample);
        } else {
          visit('singleInterior', sample);
          if (flipped[covering[0]]) visit('flippedInterior', sample);
        }
      }
    }
  }

  function alphaListStats(values, expectedAlpha) {
    var min = 256;
    var max = -1;
    var sum = 0;
    var saturated = 0;
    var above = 0;
    var below = 0;
    var belowContract = 0;
    for (var i = 0; i < values.length; i += 1) {
      var alpha = values[i];
      if (alpha < min) min = alpha;
      if (alpha > max) max = alpha;
      sum += alpha;
      if (alpha === 255) saturated += 1;
      if (alpha > expectedAlpha + ALPHA_TOL) above += 1;
      if (alpha < expectedAlpha - ALPHA_TOL) below += 1;
      if (alpha < expectedAlpha - ALPHA_VERTEX_TOL) belowContract += 1;
    }
    return {
      samples: values.length,
      alphaMin: values.length > 0 ? min : null,
      alphaMax: values.length > 0 ? max : null,
      alphaMean: values.length > 0 ? Math.round((sum / values.length) * 100) / 100 : null,
      saturatedAt255: saturated,
      aboveAuthoredTolerance: above,
      belowAuthoredTolerance: below,
      belowContractTolerance: belowContract,
    };
  }

  function foldAlphaMetrics(mesh, flippedTriangleCount, flippedTriangles, pixels, scale, expectedAlpha) {
    var lists = {
      overlapInterior: [],
      singleInterior: [],
      flippedInterior: [],
      seamBand: [],
      allCovered: [],
      farOutside: [],
    };
    classifyMeshSamples(mesh, flippedTriangles, pixels, scale, function (category, sample) {
      lists[category].push(sample.alpha);
    });
    var metrics = {};
    for (var key in lists) {
      if (!Object.prototype.hasOwnProperty.call(lists, key)) continue;
      metrics[key] = alphaListStats(lists[key], expectedAlpha);
    }
    metrics.flippedTriangleCount = flippedTriangleCount;
    metrics.flippedTriangles = flippedTriangles;
    metrics.triangleCount = mesh.triangles.length;
    // Every destination triangle, including a flipped one, must be painted: read
    // the drawn alpha at each triangle centroid.
    metrics.triangleCentroidAlphas = mesh.triangles.map(function (_, index) {
      var triangle = triangleOf(mesh, index);
      var centroid = {
        x: (triangle[0].x + triangle[1].x + triangle[2].x) / 3,
        y: (triangle[0].y + triangle[1].y + triangle[2].y) / 3,
      };
      var deviceX = Math.round(centroid.x * scale + ORIGIN * scale);
      var deviceY = Math.round(centroid.y * scale + ORIGIN * scale);
      if (deviceX < 0 || deviceY < 0 || deviceX >= pixels.width || deviceY >= pixels.height) {
        return null;
      }
      return pixels.data[(deviceY * pixels.width + deviceX) * 4 + 3];
    });
    return metrics;
  }

  /** Source-image UV of a destination local point under one triangle's affine. */
  function sourcePointOf(mesh, triangleIndex, point) {
    var triangle = mesh.triangles[triangleIndex];
    var s0 = mesh.uvPerVertex[triangle[0]];
    var s1 = mesh.uvPerVertex[triangle[1]];
    var s2 = mesh.uvPerVertex[triangle[2]];
    var d0 = mesh.vertices[triangle[0]];
    var d1 = mesh.vertices[triangle[1]];
    var d2 = mesh.vertices[triangle[2]];
    var s1x = s1.x - s0.x;
    var s1y = s1.y - s0.y;
    var s2x = s2.x - s0.x;
    var s2y = s2.y - s0.y;
    var determinant = s1x * s2y - s1y * s2x;
    if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return null;
    var d1x = d1.x - d0.x;
    var d1y = d1.y - d0.y;
    var d2x = d2.x - d0.x;
    var d2y = d2.y - d0.y;
    var inverse = 1 / determinant;
    var a = (d1x * s2y - d2x * s1y) * inverse;
    var b = (d1y * s2y - d2y * s1y) * inverse;
    var c = (d2x * s1x - d1x * s2x) * inverse;
    var d = (d2y * s1x - d1y * s2x) * inverse;
    var tx = d0.x - (a * s0.x + c * s0.y);
    var ty = d0.y - (b * s0.x + d * s0.y);
    var det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
    var dx = point.x - tx;
    var dy = point.y - ty;
    var inv = 1 / det;
    return {
      x: inv * (d * dx - c * dy),
      y: inv * (a * dy - b * dx),
    };
  }

  /**
   * Classifies a source sample as definitely transparent, definitely opaque or
   * mixed. A 3x3 neighbourhood absorbs the bilinear source filtering of
   * drawImage, so an antialiased artwork boundary is never misclassified as a
   * solid transparent or solid opaque region.
   */
  function sourceRegionKind(artPixels, source) {
    var centerX = Math.floor(source.x);
    var centerY = Math.floor(source.y);
    var sawOpaque = false;
    var sawTransparent = false;
    var sawPartial = false;
    for (var oy = -1; oy <= 1; oy += 1) {
      for (var ox = -1; ox <= 1; ox += 1) {
        var x = centerX + ox;
        var y = centerY + oy;
        var alpha =
          x < 0 || y < 0 || x >= artPixels.width || y >= artPixels.height
            ? 0
            : artPixels.data[(y * artPixels.width + x) * 4 + 3];
        if (alpha === 0) sawTransparent = true;
        else if (alpha === 255) sawOpaque = true;
        else sawPartial = true;
      }
    }
    if (sawPartial || (sawOpaque && sawTransparent)) return 'mixed';
    if (sawOpaque) return 'opaque';
    if (sawTransparent) return 'transparent';
    return 'mixed';
  }

  /**
   * Folded artwork-edge contract: a fully covered interior pixel whose every
   * covering triangle samples a transparent source region must stay transparent
   * (no invented fringe), and one whose every covering triangle samples an
   * opaque source region must stay opaque. Pixels where the folded triangles
   * disagree about the source are reported as ambiguous and not constrained.
   */
  function foldArtworkMetrics(mesh, artPixels, pixels, scale) {
    var result = {
      samples: 0,
      transparentSamples: 0,
      opaqueSamples: 0,
      ambiguousSamples: 0,
      inventedFringe: 0,
      opaqueCracks: 0,
    };
    classifyMeshSamples(mesh, [], pixels, scale, function (category, sample) {
      if (category !== 'singleInterior' && category !== 'overlapInterior') return;
      result.samples += 1;
      var allTransparent = true;
      var allOpaque = true;
      var ambiguous = false;
      for (var i = 0; i < sample.covering.length; i += 1) {
        var source = sourcePointOf(mesh, sample.covering[i], sample.local);
        var kind = source ? sourceRegionKind(artPixels, source) : 'transparent';
        if (kind === 'mixed') ambiguous = true;
        if (kind !== 'transparent') allTransparent = false;
        if (kind !== 'opaque') allOpaque = false;
      }
      if (ambiguous || (!allTransparent && !allOpaque)) {
        result.ambiguousSamples += 1;
      } else if (allTransparent) {
        result.transparentSamples += 1;
        if (sample.alpha !== 0) result.inventedFringe += 1;
      } else {
        result.opaqueSamples += 1;
        if (sample.alpha < 255 - ALPHA_VERTEX_TOL) result.opaqueCracks += 1;
      }
    });
    return result;
  }

  function channelMetrics(pixelsA, pixelsB, points) {
    var a = pixelsA.data;
    var b = pixelsB.data;
    var widthA = pixelsA.width;
    var widthB = pixelsB.width;
    var maxDiff = 0;
    var mismatches = 0;
    var contractMismatches = 0;
    var alphaMaxDiff = 0;
    for (var i = 0; i < points.length; i += 1) {
      var indexA = (points[i].y * widthA + points[i].x) * 4;
      var indexB = (points[i].y * widthB + points[i].x) * 4;
      var pixelMax = 0;
      for (var channel = 0; channel < 4; channel += 1) {
        var diff = Math.abs(a[indexA + channel] - b[indexB + channel]);
        if (diff > pixelMax) pixelMax = diff;
        if (channel === 3 && diff > alphaMaxDiff) alphaMaxDiff = diff;
      }
      if (pixelMax > maxDiff) maxDiff = pixelMax;
      if (pixelMax > ALPHA_TOL) mismatches += 1;
      if (pixelMax > ALPHA_VERTEX_TOL) contractMismatches += 1;
    }
    return {
      samples: points.length,
      maxChannelDiff: maxDiff,
      maxAlphaDiff: alphaMaxDiff,
      mismatchesBeyondTolerance: mismatches,
      mismatchesBeyondContractTolerance: contractMismatches,
    };
  }

  function artworkMetrics(clearPixels, backgroundPixels, plainClearPixels, regionLocal, scale, backgroundRgb) {
    var points = regionDevicePoints(regionLocal, scale);
    var clearData = clearPixels.data;
    var backgroundData = backgroundPixels.data;
    var plainClearData = plainClearPixels.data;
    var width = clearPixels.width;
    var inventedFringe = 0;
    var erasedBackground = 0;
    var crackedCore = 0;
    for (var i = 0; i < points.length; i += 1) {
      var index = (points[i].y * width + points[i].x) * 4;
      var plainAlpha = plainClearData[index + 3];
      var warpedAlpha = clearData[index + 3];
      // Pixels that the ordinary image draw leaves fully transparent must stay
      // fully transparent after warping (no invented art / seam fringe).
      if (plainAlpha === 0 && warpedAlpha !== 0) inventedFringe += 1;
      // Pixels that the ordinary image draw leaves transparent over an opaque
      // backing must keep that backing exactly (lower layer not erased).
      if (plainAlpha === 0) {
        if (
          backgroundData[index] !== backgroundRgb[0] ||
          backgroundData[index + 1] !== backgroundRgb[1] ||
          backgroundData[index + 2] !== backgroundRgb[2] ||
          backgroundData[index + 3] !== 255
        ) {
          erasedBackground += 1;
        }
      }
      // An opaque artwork core must not crack into translucent seam lines.
      if (plainAlpha === 255) {
        if (warpedAlpha < 255 - ALPHA_VERTEX_TOL) crackedCore += 1;
      }
    }
    var equality = channelMetrics(clearPixels, plainClearPixels, points);
    return {
      samples: points.length,
      artworkEquality: equality,
      inventedFringe,
      erasedBackground,
      crackedCore,
    };
  }

  function run() {
    var cases = [];
    var restMesh = F.meshes.restMesh;
    var translationMesh = F.meshes.translationMesh;
    var curvedMesh = F.meshes.curvedMesh;

    // 1. Strict rest mesh must be byte-identical to the ordinary image draw.
    var restImage = makeSolidImage([200, 120, 40], 255);
    var restWarpTarget = makeTarget(1, null);
    paintWarp(restWarpTarget, restImage, restMesh);
    var restPlainTarget = makeTarget(1, null);
    paintPlain(restPlainTarget, restImage);
    var restPixels = readPixels(restWarpTarget);
    var restPlainPixels = readPixels(restPlainTarget);
    var restPoints = regionDevicePoints({ x: -ORIGIN, y: -ORIGIN, width: CANVAS, height: CANVAS }, 1);
    cases.push({
      name: 'rest-mesh-identical-to-plain',
      isRestMesh: api.isRestPinWarpMesh(restMesh),
      equality: channelMetrics(restPixels, restPlainPixels, restPoints),
    });

    // 2./3. Pure translation baseline: interior alpha must equal source alpha.
    [
      { name: 'translation-opaque', alpha: 255 },
      { name: 'translation-alpha128', alpha: 128 },
    ].forEach(function (config) {
      var image = makeSolidImage([200, 120, 40], config.alpha);
      var target = makeTarget(1, null);
      paintWarp(target, image, translationMesh);
      var points = translationInteriorPoints(translationMesh, 3, 1);
      var metrics = alphaMetrics(readPixels(target), points, config.alpha);
      cases.push({ name: config.name, alpha: metrics });
    });

    // 4./5. Curved non-rest pose: central interior alpha must equal source alpha.
    [
      { name: 'curved-opaque', alpha: 255 },
      { name: 'curved-alpha128', alpha: 128 },
    ].forEach(function (config) {
      var image = makeSolidImage([200, 120, 40], config.alpha);
      var target = makeTarget(1, null);
      paintWarp(target, image, curvedMesh);
      var region = { x: -20, y: -20, width: 40, height: 40 };
      var points = regionDevicePoints(region, 1);
      var metrics = alphaMetrics(readPixels(target), points, config.alpha);
      cases.push({ name: config.name, alpha: metrics });
    });

    // 6. Antialiased artwork edge + transparent area: a pure translation must
    // match the ordinary image draw exactly (alpha and color), including over an
    // opaque lower layer (one final blit; lower layer preserved).
    var backgroundRgb = [10, 90, 160];
    var artImage = makeDiscImage([210, 90, 50]);
    var translation = translationOf(translationMesh);
    var artRegion = {
      x: RECT.x + translation.x + 13,
      y: RECT.y + translation.y + 13,
      width: SIZE - 26,
      height: SIZE - 26,
    };
    var artWarpTarget = makeTarget(1, null);
    paintWarp(artWarpTarget, artImage, translationMesh);
    var artPlainTarget = makeTarget(1, null);
    paintPlain(artPlainTarget, artImage, translation);
    var artWorkBackground = makeTarget(1, backgroundRgb);
    paintWarp(artWorkBackground, artImage, translationMesh);
    var artPlainBackground = makeTarget(1, backgroundRgb);
    paintPlain(artPlainBackground, artImage, translation);
    cases.push({
      name: 'translation-artwork-edge',
      artwork: artworkMetrics(
        readPixels(artWarpTarget),
        readPixels(artWorkBackground),
        readPixels(artPlainTarget),
        artRegion,
        1,
        backgroundRgb,
      ),
      backgroundEquality: channelMetrics(
        readPixels(artWorkBackground),
        readPixels(artPlainBackground),
        regionDevicePoints(artRegion, 1),
      ),
    });

    // 7. Curved pose over the antialiased artwork: opaque core points stay
    // opaque (no cracks) and outside points stay transparent (no fringe).
    var curvedArtTarget = makeTarget(1, null);
    paintWarp(curvedArtTarget, makeDiscImage([210, 90, 50]), curvedMesh);
    var curvedArtPixels = readPixels(curvedArtTarget);
    var corePoints = F.artworkCorePoints.map(function (point) {
      return deviceOf(point.x, point.y, 1);
    });
    var fringePoints = F.artworkFringePoints.map(function (point) {
      return deviceOf(point.x, point.y, 1);
    });
    cases.push({
      name: 'curved-artwork-edge',
      core: alphaMetrics(curvedArtPixels, corePoints, 255),
      fringe: alphaMetrics(curvedArtPixels, fringePoints, 0),
    });

    // 8. Device-pixel-ratio 2 context: same translation contract at 2x.
    var dprImage = makeSolidImage([200, 120, 40], 128);
    var dprTarget = makeTarget(2, null);
    paintWarp(dprTarget, dprImage, translationMesh);
    var dprPoints = translationInteriorPoints(translationMesh, 3, 2);
    cases.push({
      name: 'translation-alpha128-device-scale-2',
      alpha: alphaMetrics(readPixels(dprTarget), dprPoints, 128),
    });

    // 9. Semi-transparent artwork over an opaque lower layer: exactly one
    // source-over composite (authored alpha blends once, never twice).
    var blendImage = makeSolidImage([200, 120, 40], 128);
    var blendTarget = makeTarget(1, backgroundRgb);
    paintWarp(blendTarget, blendImage, translationMesh);
    var blendPixels = readPixels(blendTarget);
    var blendRegion = {
      x: RECT.x + translation.x + 13,
      y: RECT.y + translation.y + 13,
      width: SIZE - 26,
      height: SIZE - 26,
    };
    var blendPoints = regionDevicePoints(blendRegion, 1);
    var sourceRgb = [200, 120, 40];
    var sourceAlphaFraction = 128 / 255;
    var expectedChannels = sourceRgb.map(function (value, channel) {
      return Math.round(
        value * sourceAlphaFraction + backgroundRgb[channel] * (1 - sourceAlphaFraction),
      );
    });
    var blendMaxDiff = 0;
    var blendAlphaMaxDiff = 0;
    for (var i = 0; i < blendPoints.length; i += 1) {
      var index = (blendPoints[i].y * blendPixels.width + blendPoints[i].x) * 4;
      for (var channel = 0; channel < 3; channel += 1) {
        var diff = Math.abs(blendPixels.data[index + channel] - expectedChannels[channel]);
        if (diff > blendMaxDiff) blendMaxDiff = diff;
      }
      var alphaDiff = Math.abs(blendPixels.data[index + 3] - 255);
      if (alphaDiff > blendAlphaMaxDiff) blendAlphaMaxDiff = alphaDiff;
    }
    cases.push({
      name: 'translation-alpha128-over-opaque-background',
      samples: blendPoints.length,
      expectedChannels: expectedChannels,
      maxChannelDiff: blendMaxDiff,
      maxAlphaDiff: blendAlphaMaxDiff,
    });

    // 10. #1479 G1 folded poses (top-middle pin dragged down 40/60/80/100/120 px):
    // per-depth flipped triangle count, alpha min/max/mean over the genuinely
    // overlapping interior, the number of overlap pixels additively saturated to
    // 255, plus the documented seam-band / outside-mesh / flipped-paint record.
    var foldImage = makeSolidImage([200, 120, 40], 128);
    F.folded.forEach(function (foldedEntry) {
      var foldedTarget = makeTarget(1, null);
      paintWarp(foldedTarget, foldImage, foldedEntry.mesh);
      var metrics = foldAlphaMetrics(
        foldedEntry.mesh,
        foldedEntry.flippedTriangleCount,
        foldedEntry.flippedTriangles,
        readPixels(foldedTarget),
        1,
        128,
      );
      cases.push({
        name: 'folded-alpha128-depth-' + foldedEntry.depth,
        depth: foldedEntry.depth,
        flippedTriangleCount: foldedEntry.flippedTriangleCount,
        flippedTriangles: foldedEntry.flippedTriangles,
        triangleCount: metrics.triangleCount,
        triangleCentroidAlphas: metrics.triangleCentroidAlphas,
        metrics: {
          overlapInterior: metrics.overlapInterior,
          singleInterior: metrics.singleInterior,
          flippedInterior: metrics.flippedInterior,
          seamBand: metrics.seamBand,
          allCovered: metrics.allCovered,
          farOutside: metrics.farOutside,
        },
      });
    });

    // 11. Folded pose over an opaque lower layer: the single final source-over
    // blit must not erase the background, and the folded overlap interior must
    // composite the authored 50% alpha exactly once (not as saturated coverage).
    var deepFold = F.folded[F.folded.length - 1];
    var foldBackgroundTarget = makeTarget(1, backgroundRgb);
    paintWarp(foldBackgroundTarget, foldImage, deepFold.mesh);
    var foldBackgroundPixels = readPixels(foldBackgroundTarget);
    var foldBackground = {
      name: 'folded-alpha128-over-opaque-background',
      depth: deepFold.depth,
      erasedBackground: 0,
      overlapSamples: 0,
      overlapColorMaxDiff: 0,
      overlapAlphaMaxDiff: 0,
    };
    classifyMeshSamples(
      deepFold.mesh,
      deepFold.flippedTriangles,
      foldBackgroundPixels,
      1,
      function (category, sample) {
        var data = foldBackgroundPixels.data;
        var index = (sample.y * foldBackgroundPixels.width + sample.x) * 4;
        if (category === 'farOutside') {
          if (
            data[index] !== backgroundRgb[0] ||
            data[index + 1] !== backgroundRgb[1] ||
            data[index + 2] !== backgroundRgb[2] ||
            data[index + 3] !== 255
          ) {
            foldBackground.erasedBackground += 1;
          }
          return;
        }
        if (category !== 'overlapInterior') return;
        foldBackground.overlapSamples += 1;
        for (var channel = 0; channel < 3; channel += 1) {
          var channelDiff = Math.abs(data[index + channel] - expectedChannels[channel]);
          if (channelDiff > foldBackground.overlapColorMaxDiff) {
            foldBackground.overlapColorMaxDiff = channelDiff;
          }
        }
        var alphaDiff = Math.abs(data[index + 3] - 255);
        if (alphaDiff > foldBackground.overlapAlphaMaxDiff) {
          foldBackground.overlapAlphaMaxDiff = alphaDiff;
        }
      },
    );
    cases.push(foldBackground);

    // 12. Folded antialiased artwork edge: a fully covered interior pixel whose
    // every covering triangle samples transparent source art must stay
    // transparent (no invented fringe); fully opaque art must not crack.
    var foldArtImage = makeDiscImage([210, 90, 50]);
    var foldArtSourcePixels = contextOf(foldArtImage).getImageData(0, 0, SIZE, SIZE);
    var foldArtTarget = makeTarget(1, null);
    paintWarp(foldArtTarget, foldArtImage, deepFold.mesh);
    var foldArtwork = foldArtworkMetrics(
      deepFold.mesh,
      foldArtSourcePixels,
      readPixels(foldArtTarget),
      1,
    );
    foldArtwork.name = 'folded-artwork-edge';
    foldArtwork.depth = deepFold.depth;
    cases.push(foldArtwork);

    // 13. Fold released: the rest mesh recovers the ordinary image draw exactly.
    var releasedTarget = makeTarget(1, null);
    paintWarp(releasedTarget, restImage, restMesh);
    var releasedPlainTarget = makeTarget(1, null);
    paintPlain(releasedPlainTarget, restImage);
    cases.push({
      name: 'fold-released-rest-identical-to-plain',
      isRestMesh: api.isRestPinWarpMesh(restMesh),
      equality: channelMetrics(
        readPixels(releasedTarget),
        readPixels(releasedPlainTarget),
        regionDevicePoints({ x: -ORIGIN, y: -ORIGIN, width: CANVAS, height: CANVAS }, 1),
      ),
    });

    return {
      userAgent: navigator.userAgent,
      triangleCount: F.triangleCount,
      seamOverlap: F.seamOverlap,
      cases: cases,
    };
  }

  var result;
  try {
    result = run();
    result.ok = true;
  } catch (error) {
    result = { ok: false, error: String((error && error.stack) || error) };
  }
  document.getElementById('result').textContent = JSON.stringify(result);
  document.title = result.ok ? 'PROBE-CAPTURED' : 'PROBE-ERROR';
})();
</script>
</body>
</html>`;
}

function runChrome(chromePath, htmlPath, workDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-dev-shm-usage',
    `--user-data-dir=${path.join(workDir, 'chrome-profile')}`,
    '--dump-dom',
    pathToFileURL(htmlPath).href,
  ];
  return execFileSync(chromePath, args, {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
}

function parseProbeResult(dom) {
  const match = dom.match(/<pre id="result">([\s\S]*?)<\/pre>/);
  if (!match) {
    throw new Error('Probe page did not emit <pre id="result">.');
  }
  const text = match[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return JSON.parse(text);
}

function evaluateContract(result) {
  const failures = [];
  const cases = result.cases || [];
  const byName = new Map(cases.map((entry) => [entry.name, entry]));
  const require = (condition, message) => {
    if (!condition) failures.push(message);
  };
  const alphaPass = (entry, label) => {
    const metrics = entry && entry.alpha;
    require(
      metrics && metrics.alphaAnomaliesBeyondContractTolerance === 0,
      `${label}: ${metrics ? metrics.alphaAnomaliesBeyondContractTolerance : 'missing'} interior alpha pixels deviate by more than ${ALPHA_VERTEX_TOLERANCE}/255 (raster-rounding contract)`,
    );
    require(
      metrics && metrics.alphaMin >= metrics.expectedAlpha - ALPHA_VERTEX_TOLERANCE,
      `${label}: alphaMin ${metrics && metrics.alphaMin} below expected ${metrics && metrics.expectedAlpha}`,
    );
    require(
      metrics && metrics.alphaMax <= metrics.expectedAlpha + ALPHA_VERTEX_TOLERANCE,
      `${label}: alphaMax ${metrics && metrics.alphaMax} above expected ${metrics && metrics.expectedAlpha}`,
    );
    require(
      metrics && Math.abs(metrics.alphaMean - metrics.expectedAlpha) <= 0.5,
      `${label}: mean alpha ${metrics && metrics.alphaMean} differs from authored ${metrics && metrics.expectedAlpha}`,
    );
  };

  const rest = byName.get('rest-mesh-identical-to-plain');
  require(rest && rest.isRestMesh === true, 'rest-mesh-identical-to-plain: mesh was not recognized as a strict rest mesh');
  require(
    rest && rest.equality.mismatchesBeyondTolerance === 0 && rest.equality.maxChannelDiff === 0,
    'rest-mesh-identical-to-plain: warped rest pixels are not byte-identical to the plain image draw',
  );

  alphaPass(byName.get('translation-opaque'), 'translation-opaque');
  alphaPass(byName.get('translation-alpha128'), 'translation-alpha128');
  alphaPass(byName.get('curved-opaque'), 'curved-opaque');
  alphaPass(byName.get('curved-alpha128'), 'curved-alpha128');
  alphaPass(byName.get('translation-alpha128-device-scale-2'), 'translation-alpha128-device-scale-2');

  const art = byName.get('translation-artwork-edge');
  require(art && art.artwork.artworkEquality.mismatchesBeyondContractTolerance === 0,
    'translation-artwork-edge: antialiased artwork edge does not match the plain image draw');
  require(art && art.artwork.artworkEquality.maxChannelDiff <= ALPHA_VERTEX_TOLERANCE,
    'translation-artwork-edge: antialiased artwork edge deviates beyond raster rounding');
  require(art && art.artwork.inventedFringe === 0,
    'translation-artwork-edge: warp invented fringe outside the artwork');
  require(art && art.artwork.erasedBackground === 0,
    'translation-artwork-edge: transparent artwork area erased the lower layer');
  require(art && art.artwork.crackedCore === 0,
    'translation-artwork-edge: opaque artwork core cracked into translucent lines');
  require(art && art.backgroundEquality.mismatchesBeyondContractTolerance === 0,
    'translation-artwork-edge: composited result over an opaque lower layer differs from the plain draw');

  const curvedArt = byName.get('curved-artwork-edge');
  require(curvedArt && curvedArt.core.alphaAnomaliesBeyondContractTolerance === 0,
    'curved-artwork-edge: opaque artwork core cracked after a curved warp');
  require(curvedArt && curvedArt.fringe.alphaMax <= ALPHA_TOLERANCE,
    'curved-artwork-edge: curved warp bleeds alpha into transparent artwork area');

  const blend = byName.get('translation-alpha128-over-opaque-background');
  require(blend && blend.maxAlphaDiff <= ALPHA_TOLERANCE,
    'translation-alpha128-over-opaque-background: lower opaque layer alpha changed');
  require(blend && blend.maxChannelDiff <= 2,
    'translation-alpha128-over-opaque-background: semi-transparent artwork did not composite exactly once');

  // ---- #1479 G1: folded / genuinely overlapping destination triangles --------
  for (const depth of FOLD_DEPTHS) {
    const entry = byName.get(`folded-alpha128-depth-${depth}`);
    require(entry, `folded-alpha128-depth-${depth}: case missing from the probe`);
    if (!entry) continue;
    const folded = FOLD_OVERLAP_DEPTHS.includes(depth);
    require(
      folded ? entry.flippedTriangleCount > 0 : entry.flippedTriangleCount === 0,
      `folded-alpha128-depth-${depth}: flippedTriangleCount ${entry.flippedTriangleCount} does not match the ${folded ? 'folded' : 'non-folding'} fixture`,
    );
    const report = `depth ${depth}px, flipped ${entry.flippedTriangleCount}`;
    require(entry.metrics.allCovered.saturatedAt255 === 0,
      `folded ${report}: ${entry.metrics.allCovered.saturatedAt255} pixels of the folded draw additively saturated the authored alpha 128 to 255`);
    if (folded) {
      const overlap = entry.metrics.overlapInterior;
      require(overlap.samples > 0,
        `folded ${report}: no fully covered overlap-interior pixel was found to measure`);
      require(overlap.saturatedAt255 === 0,
        `folded ${report}: ${overlap.saturatedAt255}/${overlap.samples} genuinely overlapping interior pixels additively saturated the authored alpha 128 to 255`);
      require(overlap.alphaMax <= 128 + ALPHA_TOLERANCE,
        `folded ${report}: overlap interior alphaMax ${overlap.alphaMax} exceeds the authored alpha 128`);
      require(overlap.alphaMin >= 128 - ALPHA_VERTEX_TOLERANCE,
        `folded ${report}: overlap interior alphaMin ${overlap.alphaMin} lost the authored alpha`);
      require(Math.abs(overlap.alphaMean - 128) <= 0.5,
        `folded ${report}: overlap interior alphaMean ${overlap.alphaMean} differs from the authored alpha 128`);
    } else {
      require(entry.metrics.overlapInterior.samples === 0,
        `non-folding ${report}: unexpected overlapping interior pixels on a tiling mesh`);
    }
    const single = entry.metrics.singleInterior;
    require(
      single.alphaMin >= 128 - ALPHA_TOLERANCE && single.alphaMax <= 128 + ALPHA_TOLERANCE,
      `folded ${report}: fully covered single-triangle interior lost the authored alpha (fold degradation leaked outside the documented seam band)`,
    );
    require(entry.metrics.farOutside.alphaMax === 0,
      `folded ${report}: the folded warp painted alpha outside the mesh`);
    const flippedAlphas = entry.flippedTriangles.map(
      (index) => entry.triangleCentroidAlphas[index],
    );
    require(
      flippedAlphas.every((alpha) => alpha !== null && alpha > 0),
      `folded ${report}: a flipped triangle was not painted (centroid alpha ${JSON.stringify(flippedAlphas)})`,
    );
  }
  const foldBackground = byName.get('folded-alpha128-over-opaque-background');
  require(foldBackground && foldBackground.overlapSamples > 0,
    'folded-alpha128-over-opaque-background: no folded overlap interior sampled');
  require(foldBackground && foldBackground.overlapAlphaMaxDiff <= ALPHA_TOLERANCE,
    'folded-alpha128-over-opaque-background: the final source-over blit changed the opaque lower layer');
  require(foldBackground && foldBackground.overlapColorMaxDiff <= 3,
    'folded-alpha128-over-opaque-background: the folded overlap composited the authored 50% alpha more than once');
  require(foldBackground && foldBackground.erasedBackground === 0,
    'folded-alpha128-over-opaque-background: the folded warp erased the lower layer outside the mesh');
  const foldArtwork = byName.get('folded-artwork-edge');
  require(foldArtwork && foldArtwork.transparentSamples > 0,
    'folded-artwork-edge: no fully transparent folded interior pixel was sampled');
  require(foldArtwork && foldArtwork.inventedFringe === 0,
    'folded-artwork-edge: the folded warp invented alpha where every covering triangle samples transparent artwork');
  require(foldArtwork && foldArtwork.opaqueCracks === 0,
    'folded-artwork-edge: the folded warp cracked an opaque artwork interior');
  const released = byName.get('fold-released-rest-identical-to-plain');
  require(released && released.isRestMesh === true,
    'fold-released-rest-identical-to-plain: the released mesh was not recognized as a strict rest mesh');
  require(
    released && released.equality.mismatchesBeyondTolerance === 0 && released.equality.maxChannelDiff === 0,
    'fold-released-rest-identical-to-plain: releasing the fold did not recover the ordinary image draw',
  );

  return failures;
}

function main() {
  const ts = loadTypeScript();
  const chromePath = resolveChrome();
  const painterJs = transpilePainter(ts);
  const domain = loadDomain(ts);
  const fixtures = buildFixtures(domain);
  const html = buildPage(painterJs, fixtures);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue1472-pin-warp-'));
  const htmlPath = path.join(workDir, 'probe.html');
  fs.writeFileSync(htmlPath, html, 'utf8');

  log('issue #1472 F1 pin-warp real-pixel probe (#1479 G1 folded poses included)');
  log(`chrome: ${chromePath}`);
  log(`painter: ${path.relative(ROOT, PAINTER_PATH)} (transpiled with node_modules/typescript; esbuild unavailable)`);
  log(
    `fixture: ${IMAGE_SIZE}x${IMAGE_SIZE} image, ${MESH_DENSITY.columns}x${MESH_DENSITY.rows} mesh / ${fixtures.triangleCount} triangles, seamOverlap=${fixtures.seamOverlap}, translation=10px`,
  );
  log(
    `fold fixture: top-middle pin down ${fixtures.foldDepths.join('/')}px -> flipped triangles ${fixtures.folded
      .map((entry) => `${entry.depth}px:${entry.flippedTriangleCount}`)
      .join(', ')}`,
  );

  let result;
  try {
    const dom = runChrome(chromePath, htmlPath, workDir);
    result = parseProbeResult(dom);
  } catch (error) {
    console.error('[FAIL] probe could not run:', error && error.message ? error.message : error);
    if (process.env.ISSUE1472_KEEP_ARTIFACTS === '1') {
      log(`artifacts kept: ${workDir}`);
    } else {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    process.exitCode = 1;
    return;
  }

  const failures = result.ok === false ? [result.error || 'probe page threw'] : evaluateContract(result);
  const summary = {
    ok: failures.length === 0,
    chrome: chromePath,
    painterCompiler: 'typescript (esbuild unavailable in this checkout)',
    fixture: {
      imageSize: IMAGE_SIZE,
      mesh: `${MESH_DENSITY.columns}x${MESH_DENSITY.rows}`,
      triangles: fixtures.triangleCount,
      seamOverlap: fixtures.seamOverlap,
      translation: 10,
    },
    tolerances: {
      reportedRounding: ALPHA_TOLERANCE,
      contractVertexRasterRounding: ALPHA_VERTEX_TOLERANCE,
    },
    cases: result.cases || [],
    failures,
  };
  log('RESULT_JSON ' + JSON.stringify(summary));
  log('');
  if (summary.ok) {
    log('[PASS] real-Chromium pin-warp pixel contract satisfied');
  } else {
    log(`[FAIL] real-Chromium pin-warp pixel contract failed with ${failures.length} issue(s):`);
    for (const failure of failures) log(`  - ${failure}`);
    process.exitCode = 1;
  }

  if (process.env.ISSUE1472_KEEP_ARTIFACTS === '1') {
    log(`artifacts kept: ${workDir}`);
  } else {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main();
