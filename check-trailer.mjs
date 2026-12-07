// Writes a new title to the Matroska cutscene (.mka) and the trailer WebM,
// then reads each file back and prints the container, codec, duration, title
// and artist for the release spreadsheet.
//
// Run from the repository root:  node check-trailer.mjs
//
// The script loads the TypeScript sources through tsx, a devDependency
// (`yarn install` provides it). The sample files are never edited: each new
// title is written in memory, and the written bytes are parsed again.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { register } from 'tsx/esm/api';

register();

const { parseBuffer, updateBuffer } = await import('./lib/index.ts');

/** The Chinese song title used for both the cutscene and the trailer. */
const TITLE = '实心地平线';

const samples = path.join(import.meta.dirname, 'test', 'samples', 'matroska');

const files = [
  {
    label: '过场（游戏内）',
    path: path.join(samples, '02 - Poxfil - Solid Ground (5 sec).mka'),
    expected: {
      container: 'EBML/matroska',
      codec: 'AAC',
      duration: 5.015511474,
      artist: 'Poxfil'
    },
    // Only the cutscene row records the label and track numbers.
    extra: common => [
      ['label', (common.labels ?? []).join(', ')],
      ['track', `${common.trackNumber ?? '?'} / ${common.trackTotal ?? '?'}`]
    ]
  },
  {
    label: '预告（成片音轨）',
    path: path.join(samples, '02 - Poxfil - Solid Ground (5 sec).opus.webm'),
    expected: {
      container: 'EBML/webm',
      codec: 'OPUS',
      duration: 5.006509896,
      artist: 'Poxfil'
    }
  }
];

let failed = false;

for (const file of files) {
  const original = new Uint8Array(await readFile(file.path));
  const updated = await updateBuffer(original, { title: TITLE });
  const { format, common } = await parseBuffer(updated);

  console.log(`\n${file.label}: ${path.basename(file.path)}`);
  console.log(`  container : ${format.container}`);
  console.log(`  codec     : ${format.codec}`);
  console.log(`  duration  : ${format.duration}`);
  console.log(`  title     : ${common.title}`);
  console.log(`  artist    : ${common.artist}`);
  for (const [name, value] of file.extra?.(common) ?? []) {
    console.log(`  ${name.padEnd(9)} : ${value}`);
  }

  const checks = [
    ['container', format.container, file.expected.container],
    ['codec', format.codec, file.expected.codec],
    ['duration', format.duration, file.expected.duration],
    ['title', common.title, TITLE],
    ['artist', common.artist, file.expected.artist]
  ];
  for (const [field, actual, expected] of checks) {
    if (actual !== expected) {
      failed = true;
      console.error(`  ✗ ${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
  }
}

if (failed) {
  console.error('\n核对失败，不要替换资源库里的文件。');
  process.exitCode = 1;
} else {
  console.log('\n两行均已对上，可以抄录到发布会表格。');
}
