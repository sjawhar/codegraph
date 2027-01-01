// Output sizes of one c-r4-update generation (INFRA-6812, plan t3's measurement paragraph): the raw size of
// its database and its zstd level 9 size. The Job runs this after the measured update has ended, so the
// compression never counts in the update's time.
//
//   node measure.mjs <codegraph.db> <out.json> [generation]
//
// The size is libzstd's at level 9 in one thread (node:zlib, the CLI archive's own Node), with a content
// checksum, as `zstd -9 --single-thread` writes it; the frame headers can differ from the tool's by a few bytes.
import { createReadStream, statSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdCompress } from 'node:zlib';

export async function databaseSizes(path, { level = 9 } = {}) {
  const startedAt = new Date();
  const rawBytes = statSync(path).size;
  let zstdBytes = 0;
  await pipeline(
    createReadStream(path, { highWaterMark: 1 << 20 }),
    createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: level, [constants.ZSTD_c_checksumFlag]: 1 } }),
    new Writable({ write(chunk, _encoding, done) { zstdBytes += chunk.length; done(); } }),
  );
  const endedAt = new Date();
  return { rawBytes, zstdLevel: level, zstdBytes, startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(),
    seconds: (endedAt - startedAt) / 1000, zstd: process.versions.zstd ?? null };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [path, out, generation] = process.argv.slice(2);
  const sizes = { generation: generation ?? null, ...(await databaseSizes(path)) };
  writeFileSync(out, JSON.stringify(sizes, null, 1) + '\n');
  console.log(JSON.stringify({ rawBytes: sizes.rawBytes, zstdBytes: sizes.zstdBytes, seconds: sizes.seconds }));
}
