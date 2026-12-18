const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const sourcePath = path.join(
  root,
  'src',
  'shared',
  'export-preparation-support-source.json',
);
const outputPath = path.join(root, 'docs', 'export-support-matrix.md');
const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
const statusLabels = new Map(
  source.capabilityMatrix.statuses.map(({ id, label }) => [id, label]),
);
const layerLabels = new Map(
  source.capabilityMatrix.layers.map(({ id, label }) => [id, label]),
);

function linkEvidence(value) {
  if (value.startsWith('https://')) return `[${value}](${value})`;
  return `[${value}](../${value})`;
}

function statusCell(status) {
  const label = statusLabels.get(status);
  if (!label) throw new Error(`Unknown capability status: ${status}`);
  return `${label} <code>${status}</code>`;
}

function render() {
  const profile = source.profile;
  const layers = source.capabilityMatrix.layers;
  const lines = [
    '# Panda Stage support matrix',
    '',
    `Version: **${source.capabilityMatrix.version}**`,
    '',
    `This file is generated from [export-preparation-support-source.json](../src/shared/export-preparation-support-source.json) by \`pnpm docs:export-support-matrix\`. Main preflight, the Creator summary, and frozen export candidates use the same versioned profile.`,
    '',
    'Statuses describe repository code and recorded automated evidence. They do not claim human Gate B acceptance or packaged-installer acceptance.',
    '',
    '| Content / capability | Formats | ' + layers.map((layer) => layer.label).join(' | ') + ' | Scope and evidence |',
    '| --- | --- | ' + layers.map(() => '---').join(' | ') + ' | --- |',
  ];

  for (const entry of source.capabilityMatrix.entries) {
    const formats = entry.formats.join(', ') || '—';
    const statuses = layers.map(({ id }) => statusCell(entry.statuses[id]));
    const evidence = entry.evidence.map(linkEvidence).join('<br>');
    lines.push(
      `| ${entry.label} | ${formats} | ${statuses.join(' | ')} | ${entry.note}<br><br>Evidence: ${evidence} |`,
    );
  }

  lines.push(
    '',
    '## Export workbench output contract',
    '',
    `- Output families: ${source.workbenchOutput.formats.join(', ')}. Ranges: ${source.workbenchOutput.ranges.join(', ')}.`,
    '- One half-open source interval and one export-local sampling clock across formats. Video audio is optional and clipped to the same interval.',
    `- Configurable frame dimensions and selected-format frame rates. Limits: ${source.workbenchOutput.maximumFrameDimension}px per dimension, ${source.workbenchOutput.maximumFramePixels} pixels per frame, and ${source.workbenchOutput.maximumFrameCount} frames. Video 4:2:0 dimensions must be even.`,
    '- A visible image background is not required in the workbench. Fit and crop preserve proportions; source background layers are not removed.',
    `- ${source.workbenchOutput.videoPngPipe.join(' and ')} can stream PNG frames to FFmpeg; GIF retains its two-pass palette path. Audio and video are read from the frozen copy one source at a time; image IPC still uses a bounded aggregate.`,
    '- Transparent WebM checks mixed alpha against the actual FFmpeg encoder/decoder before use and decodes the output alpha track before publication. Unavailable alpha does not change or block regular WebM.',
    `- Workbench: at most ${source.workbenchOutput.maximumFrozenEntries} distinct frozen entries. Audio/video buffers are limited to ${source.workbenchOutput.maximumStagedAudioVideoAssetBytes / (1024 * 1024)} MiB per source and frozen files to ${source.workbenchOutput.maximumFrozenDiskBytes / (1024 * 1024)} MiB per task. Image limits remain 64 MiB per image and 256 MiB total because they are carried together to the render process.`,
    '- PNG and atlases stage together before publication. On Windows, new directories publish with a same-volume rename; elsewhere exclusive links never replace an existing target but publication can be briefly visible in progress.',
    '- Eligible existing video files require confirmation for the inspected identity and are protected in a sibling recovery directory until the new file publishes exclusively. Existing output directories require another location.',
    '- Fixed-column and compact atlases share PNG, PixiJS/portable JSON and trim metadata. Fixed columns allocate a slot for every frame, including empty frames.',

    '',
    '## Legacy/verification profile and retained resource boundaries',
    '',
    `- Output: ${source.renderSettings.width}×${source.renderSettings.height} at ${source.renderSettings.fps} fps.`,
    `- Shot count: ${profile.shotCount.minimum}–${profile.shotCount.maximum}; every Shot needs a visible image background.`,
    `- Camera modes: ${profile.cameraModes.join(', ')}. Character compositions: ${profile.characterCompositions.join(', ')}.`,
    `- Frozen media: at most ${profile.budgets.maximumAssets} used assets, ${profile.budgets.maximumSingleAssetBytes / (1024 * 1024)} MiB per asset, and ${profile.budgets.maximumTotalMediaBytes / (1024 * 1024)} MiB total. These aggregate limits describe the legacy verification profile; see the workbench limits above.`,
    `- Windows formal media target and same-directory staging paths are limited to ${source.windowsFormalOutputMaxPathCharacters} characters in the verified compatibility profile; multi-file checks include the actual naming prefix and staging path. Longer Windows paths are not claimed supported.`,
    '',
    'These are code protection limits, not measured performance promises. The matrix lists the narrow capability evidence for each content path; it does not imply that every Project within a limit will complete on every device.',
    '',
    'For opt-in Windows hardware H.264 and direct-target comparison, see [formal export diagnostics](development.md#formal-export-diagnostics).',
    '',
    'To check that this file matches its source, run `node scripts/generate-export-support-matrix.cjs --check`. The [R3 measurement plan and report](https://github.com/Cognitive-Architect/panda-stage/blob/9ae1a883ecd45c73aa78a0f6d57c7e71425c1c15/docs/evidence/issue-836-dl06-measurement.md) records the Windows device, build, project provenance, and unmeasured fields separately.',
    '',
  );

  if (layers.map(({ id }) => id).join(',') !== 'import,shot,preview,formalExport') {
    throw new Error('Capability matrix layer order or IDs changed; update the renderer contract deliberately.');
  }
  if (!layerLabels.has('formalExport')) {
    throw new Error('Formal export layer is missing from the capability matrix.');
  }
  return lines.join('\n');
}

const expected = render();
if (process.argv.includes('--check')) {
  const actual = fs.existsSync(outputPath)
    ? fs.readFileSync(outputPath, 'utf8')
    : '';
  if (actual !== expected) {
    console.error('docs/export-support-matrix.md is stale; run pnpm docs:export-support-matrix.');
    process.exitCode = 1;
  } else {
    console.log('Support matrix documentation matches its source.');
  }
} else {
  fs.writeFileSync(outputPath, expected, 'utf8');
  console.log(`Generated ${path.relative(root, outputPath)} (${source.capabilityMatrix.version}).`);
}
