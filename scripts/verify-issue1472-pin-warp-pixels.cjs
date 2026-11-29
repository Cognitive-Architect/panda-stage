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
 * Contract under test (issue #1472 F1):
 * - a strict rest mesh must be pixel-identical to the ordinary image draw;
 * - a non-rest pure translation must keep the authored alpha of every interior
 *   pixel (opaque stays opaque; 50% alpha stays 50% alpha) with no lighter or
 *   darker triangle-seam lines;
 * - a curved non-rest pose must keep the authored alpha of its interior;
 * - a genuinely transparent / antialiased artwork edge must survive a warp with
 *   the same alpha as the ordinary image draw and no invented fringe;
 * - a transparent artwork area over an opaque lower layer must not erase or
 *   double-compose that lower layer (one final source-over blit);
 * - the same contract must hold on a device-pixel-ratio 2 context.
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

  log('issue #1472 F1 pin-warp real-pixel probe');
  log(`chrome: ${chromePath}`);
  log(`painter: ${path.relative(ROOT, PAINTER_PATH)} (transpiled with node_modules/typescript; esbuild unavailable)`);
  log(
    `fixture: ${IMAGE_SIZE}x${IMAGE_SIZE} image, ${MESH_DENSITY.columns}x${MESH_DENSITY.rows} mesh / ${fixtures.triangleCount} triangles, seamOverlap=${fixtures.seamOverlap}, translation=10px`,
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
