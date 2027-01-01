# Third-Party Notices

This file records upstream sources that materially informed Panda Stage code.
It is intentionally small: only sources with a concrete implementation or
compatibility relationship belong here.

## FFmpeg & Studio-Range YUV 4:2:0 Conversion (#2729)

Formal media probing, muxing, audio rendering, and software H.264 (`libx264`,
including `superfast` CAVLC Baseline segments) run in an external FFmpeg child
process governed by [FFMPEG-NOTICE.txt](../resources/licenses/FFMPEG-NOTICE.txt).
The moving-camera planar I420 converter in `src/shared/rgba-to-i420.ts`
uses standard ITU-R BT.601 / BT.709 studio-range 8-bit integer matrix equations
(matching Chromium / libyuv conventions) without embedding third-party code.

## FLA stage search

Main uses [yauzl 3.4.0](https://github.com/thejoshwolfe/yauzl) and pend 1.2.0
(MIT) for on-demand ZIP entry reading. [saxes 6.0.0](https://github.com/lddubeau/saxes/tree/211fa0ebec9b628affc09219199639887174bfc3)
(ISC) and xmlchars 2.2.0 (MIT) parse the stage XML stream. The
[notices](../resources/licenses/FLA-STAGE-SEARCH-NOTICES.txt) ship with the desktop app.

## @resvg/resvg-wasm and @resvg/resvg-js 2.6.2

Main renders local SVG thumbnails and adopted PNGs with the unmodified WebAssembly
package. On Windows x64, dense actor fallback images also use the unmodified
native package and its platform binary, with WebAssembly as a fallback.
The desktop app includes the [Mozilla Public License 2.0](../resources/licenses/RESVG-WASM-MPL-2.0.txt)
and the location of the [corresponding source and build instructions](https://github.com/thx/resvg-js/tree/v2.6.2).
For drawings containing text, the host can use an installed fallback font.

## ag-psd 34.2.3

[Upstream source](https://github.com/Agamnentzar/ag-psd) (MIT), pinned in the
application lockfile. Main uses its read-only PSD layer structure and raster
channel decoder. Panda's adapter does not write PSDs, bake Photoshop effects,
or load linked smart objects. The [bundled license](../resources/licenses/AG-PSD-MIT.txt)
contains the original copyright and permission text.

## @noble/hashes 1.4.0

The renderer and Main use the same synchronous SHA-256 implementation for local
shot approval records. [Upstream source](https://github.com/paulmillr/noble-hashes/tree/1.4.0)

```text
The MIT License (MIT)

Copyright (c) 2022 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## lifeart/fla-viewer

- Upstream: https://github.com/lifeart/fla-viewer
- License declared by upstream: ISC (`package.json`)
- Reference file: `src/symbol-loop.ts`
- Reference revision used for the 2026-11-15 provenance audit:
  `b14fa1d1e3e2d2b035e174bde472a7941d385b17`
- Panda implementation:
  `src/shared/fla-graphic-playback.ts`

The Graphic playback revision above is separate from the initially vendored
parser pin. The [packaged parser notice](../resources/licenses/FLA-PARSER-NOTICE.txt)
records the parser provenance, exact dependency pins, and the separate
`LICENSE_INTENT_ONLY` status accepted under Issue #250.

### What Panda reuses

Panda's `evaluateFlaGraphicFrame()` follows the behavior of fla-viewer's
`graphicSymbolFrame()` for Animate Graphic playback:

- Loop
- Play Once
- Single Frame
- Loop Reverse
- Play Once Reverse
- `firstFrame`
- optional `lastFrame`
- wrap/hold behavior at playback boundaries

Panda keeps this as a small adapted implementation rather than importing the
viewer as a runtime dependency. Panda adds project-level validation and returns
an explicit error result for malformed frame inputs instead of relying on the
viewer's normalization behavior.

The Graphic evaluator, Character integration, History wiring, Stage/Preview/
Export integration, persistence schema, and UI are Panda Stage code.

### License note

The reviewed fla-viewer revision declares `"license": "ISC"` in its
`package.json`. At that revision the repository root does not contain a
standalone `LICENSE` file, so this notice records the upstream project,
declared license identifier, reference file, and reviewed revision without
inventing a license text or copyright notice that is not present upstream.

If a future fla-viewer revision adds or changes its license notice, update this
record before copying additional implementation code.

## Semantic references (no source code copied for the P1 Character adapter)

The STRUCT-05 P1 design was also checked against these projects for behavior and
architecture:

- Flare: https://github.com/Flare-Animate/Flare — BSD-3-Clause
- AniCraft: https://github.com/storytold/anicraft — Apache-2.0

For P1 these projects are semantic/architecture references (Definition /
Instance playback, undoable edits, and shared evaluation), not vendored source
code.

## d3/d3-ease

- Upstream: https://github.com/d3/d3-ease
- Documentation reference: https://d3js.org/d3-ease
- Upstream license file: https://github.com/d3/d3-ease/blob/main/LICENSE
- Reference source files: `src/sin.js`, `src/cubic.js`, `src/circle.js`,
  `src/poly.js` (quint / exponent 5), `src/back.js` (default overshoot
  `1.70158`), and `src/bounce.js`
- Provenance note: adapted from the upstream `d3/d3-ease` `main` formulas and
  documentation without adding an npm package dependency or pinning a package
  release tarball
- Panda implementation: `src/domain/geometry/richEasing.ts`
- Packaged binary distribution notice: `resources/licenses/D3-EASE-NOTICE.txt`
  (copied into packaged Windows builds under `licenses/` by
  `electron-builder.yml`)

### License text (BSD 3-Clause)

```text
Copyright 2010-2026 Mike Bostock
Copyright 2001 Robert Penner
All rights reserved.

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the name of the author nor the names of contributors may be used to
  endorse or promote products derived from this software without specific prior
  written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## R04 numeric fields

The scrub and precise-input interaction in src/renderer/ui/NumericField.tsx
adapts the Animora NumberField and OpenCut Classic control patterns reviewed in
prototype b2c6a4dc4a467b399c18cdfba546db92ccdc8ab6. Panda uses incremental
pointer deltas, a shared fine and coarse multiplier, and one formal commit.

- [Animora MIT license](licenses/animora-LICENSE)
- [OpenCut MIT license](licenses/opencut-LICENSE)

The property and camera Bézier editors use the reviewed Animora EasingEditor
and OpenCut Classic bezier-graph.tsx snapping guidance. Curve targets, bounds,
projection, and formal History remain in Panda Stage.
## excalidraw/excalidraw

- Upstream: https://github.com/excalidraw/excalidraw
- Upstream license file: https://github.com/excalidraw/excalidraw/blob/dabd83c4aa6b9e42d0dd0a42be62200eb8e3cce9/LICENSE
- Reference source files:
  - `packages/element/src/align.ts`
  - `packages/element/src/distribute.ts`
- Reference revision: `dabd83c4aa6b9e42d0dd0a42be62200eb8e3cce9`
- Panda implementation: `src/domain/layout/excalidrawBoundsMath.ts`

### What Panda reuses

Panda adapts Excalidraw's pure bounding-box alignment (`start`/`center`/`end`
along X/Y) and distribution (center-sorted equal-gap distribution with
center-distribution fallback on negative gaps) math without importing
Excalidraw's scene mutation, whiteboard bindings, or runtime store.

### License text (MIT)

```text
MIT License

Copyright (c) 2020 Excalidraw

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## RF-P5 Timeline & Curve Workspace (#1597–#1602)

The RF-P5 timeline and curve workspace adapts focused geometry, snapping,
selection, and micro-preview algorithms from the following upstream sources
without importing their runtimes or state stores; formal Project models,
evaluation, History, and IPC remain Panda Stage code.

### OpenCut Classic (`cf5e79e`, MIT)

- Upstream: https://github.com/OpenCut-app/OpenCut (commit `cf5e79e`)
- License: MIT ([OpenCut MIT license](licenses/opencut-LICENSE))
- Panda implementations:
  - `src/renderer/features/timeline/timelineSnapping.ts` (pixel-threshold snap
    candidate resolution and priority tie-break)
  - `src/renderer/features/timeline/dopeSheetSelection.ts` (marquee hit-test
    and pointer-threshold selection helpers)
  - `src/domain/services/TimelineClipGroupService.ts` (common feasible delta
    range for multi-clip group move preserving relative spacing)

### Godot Engine (`5ba7e0a`, MIT)

- Upstream: https://github.com/godotengine/godot (commit `5ba7e0a`)
- License: MIT (`LICENSE.txt`)
- Reference: `editor/animation/animation_bezier_editor.cpp`
- Panda implementation:
  - `src/renderer/features/timeline/graphEditorMath.ts` (Value Graph
    world-space ↔ normalized Bézier handle conversion, monotone time clamping,
    and curve viewport coordinate mapping)

### Flare (`1796982`, BSD-3-Clause)

- Upstream: https://github.com/Flare-Animate/Flare (commit `1796982`)
- License: BSD-3-Clause
- Reference: timeline cell/row culling, resizable lane header, and loop-range
  geometry
- Panda implementations:
  - `src/renderer/features/timeline/flaGraphicExposureModel.ts` (visible-range
    exposure cell/span projection)
  - `src/renderer/features/timeline/TimelineDock.tsx` (resizable lane label
    column and playback loop-range bar)

### Animora (`5866ed2`, MIT)

- Upstream: Animora (commit `5866ed2`)
- License: MIT ([Animora MIT license](licenses/animora-LICENSE))
- Panda implementation:
  - `src/renderer/features/timeline/AnimationCurvePanel.tsx` (micro-SVG easing
    preset selector grid)

## FLA Viewer evaluator behavior

Panda Stage's bounded XFL evaluator reimplements selected behavior studied at the fixed upstream revision [`lifeart/fla-viewer@b14fa1d1e3e2d2b035e174bde472a7941d385b17`](https://github.com/lifeart/fla-viewer/tree/b14fa1d1e3e2d2b035e174bde472a7941d385b17): Graphic playback in `src/symbol-loop.ts`, Classic Motion transform interpolation and matrix helpers in `src/layer-utils.ts`, and tween metadata/easing plus Rig matrix correction in `src/fla-parser.ts` and `src/renderer.ts`. Rigged child endpoint matrices are localized against their parent endpoint poses, interpolated in parent space, then composed with the parent's current pose; the adapter does not import the viewer renderer.

That revision's `package.json` declares `ISC` and its README carries an ISC badge, but no standalone `LICENSE` file is present at the pinned revision. This is `LICENSE_INTENT_ONLY` provenance, consistent with the prior repository review recorded in Issues #249 and #250; no separate upstream license text was available to copy. The Panda implementation is an independent adapter with explicit input validation and does not import the viewer's parser or renderer.

## Flare Classic Motion Sync behavior

Panda Stage's bounded nested Graphic playback adapts the Classic Motion Sync, Snap option, Rig parenting, and pivot-preserving interpolation behavior from [`Flare-Animate/Flare@a1f025f93f21df17c3de4d14d233880bb3838de5`](https://github.com/Flare-Animate/Flare/tree/a1f025f93f21df17c3de4d14d233880bb3838de5), principally `original/flare/sources/flarelib/model.rs` (`sync_first_frames`), `original/flare/sources/common/flash/ac_xfl_read.rs` (Classic Motion, Sync, and Snap metadata), `original/flare/sources/flarelib/mm_layer_tree.rs` (`rig_parent`), `original/flare/sources/flarelib/mm_layer_motion.rs` (`rig` / `object`), and `original/flare/sources/flarelib/mm_display.rs` (`lerp_instance`). Snap is read independently from `tweenType`; Rig ids are resolved from each `DOMFrame.parentLayerIndex` to a `DOMLayer.layerRiggingIndex`; the bounded runtime applies the parent's pose delta with a maximum parent depth of eight. Interior Classic Motion frames keep the authored pivot on the straight path between endpoint world positions while preserving the original endpoint matrices. Only normal Rig layers with one visible Graphic parent object and invertible endpoint poses are evaluated. The Panda implementation is a TypeScript adapter over its existing XFL frame and display-list model; it does not include or execute Flare's engine.

The upstream source is distributed under the BSD 3-Clause License. Its license text is reproduced below.

Copyright (c) 2016-2023, John Dancel (manongjohn)
Copyright (c) 2016-2026, DWANGO Co., Ltd.
Copyright (c) 2016-2026, the respective contributors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.


## mapbox/earcut (Project AutoRig V3 contour triangulation)

- Upstream: https://github.com/mapbox/earcut
- Pinned version: `earcut@3.2.4`
- License: ISC
- Panda implementation: `src/domain/character-bitmap-skin.ts`
- Packaged binary distribution notice: `resources/licenses/EARCUT-NOTICE.txt`
  (copied into packaged Windows builds under `licenses/` by `electron-builder.yml`)

## Local ONNX Runtime & Pose Model (Project AutoRig V2/V4, #1718 R011)

- **ONNX Runtime (`onnxruntime-node`)**:
  - Upstream: https://github.com/microsoft/onnxruntime
  - Pinned version: `onnxruntime-node@1.31.1`
  - License: MIT
  - Panda implementation: `src/main/services/autorig/LocalOnnxRuntimeService.ts` and `src/main/services/library-visual-encoder.ts`
  - Packaged binary distribution notice: `resources/licenses/ONNXRUNTIME-MIT.txt` (unpacked win32-x64 binding in `electron-builder.yml`)
- **DirectML 1.15.4 redistributable**: unmodified `DirectML.dll` already supplied by the pinned Windows x64 ONNX Runtime package. Separate [Microsoft DirectML license terms](https://www.nuget.org/packages/Microsoft.AI.DirectML/1.15.4/License), including Windows ML application redistribution rights; see [packaged notice](../resources/licenses/DIRECTML-NOTICE.txt). Only used if the creator opts into the bundled, available DirectML execution provider for the optional image/text model. The application does not install drivers or fetch models or enable WebGPU/CUDA; physical GPU use is not certified by session configuration.
- **MoveNet SinglePose Lightning v4 (`resources/models/pose-lite.onnx`)**:
  - Upstream model: Google TensorFlow Hub MoveNet SinglePose Lightning v4 (17 COCO keypoints, 192×192 RGB `int32` input)
  - ONNX conversion source: https://github.com/Kazuhito00/MoveNet-Python-Example (`onnx/movenet_singlepose_lightning_4.onnx`, 9,466,715 bytes)
  - License: Apache-2.0
  - Packaged model path: `resources/models/pose-lite.onnx` (bundled via `electron-builder.yml` `extraResources` into `models/pose-lite.onnx`)
  - Packaged binary distribution notice: `resources/licenses/MOVENET-APACHE-2.0.txt`
- Pose-model usage note: strictly local CPU inference; zero external model APIs, zero cloud uploads, and zero Python/CUDA requirements. If the model file or native binding is absent, Panda Stage degrades transparently to its built-in deterministic `silhouette-cv` analyzer.

## Paper.js 0.12.18

Panda Stage uses the Paper.js core distribution only for native Bézier path
union, difference, intersection, and exclusion. The resulting curve commands
are saved in Panda Stage's existing editable vector model; no Paper project or
raster output is persisted. [Upstream reference](https://paperjs.org/reference/pathitem/)
and [packaged MIT notice](../resources/licenses/PAPER-JS-MIT.txt).

## ImageTracerJS 1.2.6

Native bitmap tracing uses [ImageTracerJS](https://github.com/jankovicsandras/imagetracerjs)
on local RGBA pixels. The fitted contours are mapped into Panda Stage's existing
native Graphic model; the imported source image is not modified. Pinned
`imagetracerjs@1.2.6`; [packaged Unlicense notice](../resources/licenses/IMAGETRACERJS-UNLICENSE.txt).

## Optional local dialogue timing refinement (release staging only)

The recognizer can use the [sherpa-onnx v2.0.3 Windows x64 shared MD release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v2.0.3)
and the [zh-aishell3-pinyin model](https://github.com/k2-fsa/sherpa-onnx/releases/tag/fa-models).
The [upstream project](https://github.com/lars76/forced-alignment-chinese) lists MIT for its source.
Model redistribution rights and dependency notices still require release review.
This change ships no third-party executable or weights.

For isolated validation, place `sherpa-onnx-fa.exe`, `final.alimdl`, `lda.mat`,
`lexicon.txt`, `meta.json`, `phones.txt` and `tree` directly in
`resources/local-alignment` alongside the existing `resources/local-asr` directory.
The application checks the seven file digests before local execution.
Missing files or rejected timings preserve ordinary ASR review.

## Optional local dialogue recognition (release staging only)

[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) and the publisher's
[Chinese Zipformer CTC int8 model dated 2025-07-03](https://huggingface.co/csukuangfj/sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03)
(Apache-2.0) inform the optional CPU-only recognizer.
See the [offline CTC CLI documentation](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-ctc/icefall/zipformer.html)
and [offline CLI output source](https://github.com/k2-fsa/sherpa-onnx/blob/master/sherpa-onnx/csrc/sherpa-onnx-offline.cc).
No upstream binary or model weights are currently distributed by this change.
Release owners must review and pin the exact Windows runtime release, include its
and all dependencies' applicable original licenses/notices under resources/licenses,
and stage only the reviewed executable, required DLLs, model and tokens in
resources/local-asr. Its manifest.json uses engine "sherpa-onnx", exact runtime
version, modelRelease "sherpa-onnx-zipformer-ctc-zh-int8-2025-07-03", and a
files object mapping each staged filename to its reviewed SHA-256. Manifest
and runtime are shipped together as trusted application resources; do not
accept a manifest from a project or Renderer. Until these release artifacts
are approved and staged the recognizer is unavailable; no download or
network fallback occurs.

Local verification used the publisher's [v1.13.8 Windows x64 shared MD CPU
build without TTS](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.13.8)
([Apache-2.0](https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.8/LICENSE)),
the model release above including its bundled tokens.txt, and its sample speech.
The byte order for comparing Zipformer token pieces with the recognized text
follows the [sherpa-onnx byte alphabet generator](https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.8/scripts/bbpe/generate_bbpe_table.py).
The runtime archive includes [ONNX Runtime](https://github.com/microsoft/onnxruntime/blob/main/LICENSE)
(MIT). These test files remain outside the repository and the application package.
Testing this combination does not provision a distributable runtime.
