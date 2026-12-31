/**
 * The TypeScript half of the streaming parity run: the detector's `streaming`
 * mode over one saved websocket tape. scripts/streaming_parity_check.py compares
 * its fires with the study's `streaming_fires` on the same tape.
 *
 *   npx tsx scripts/streaming-parity-dump.ts <tape-YYYY-MM-DD.jsonl.gz> <out.json>
 *
 * The day comes from the tape's name. scripts/_lib/streaming-parity-tape.ts
 * reads the tape and gives the fires.
 *
 * It reads the tape and writes <out.json>: no database, no .env file.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  chainFires,
  readTape,
  tapeSession,
} from './_lib/streaming-parity-tape.js';

async function main(): Promise<void> {
  const [tapePath, outPath] = process.argv.slice(2);
  if (tapePath == null || outPath == null) {
    throw new Error(
      'usage: streaming-parity-dump.ts <tape-YYYY-MM-DD.jsonl.gz> <out.json>',
    );
  }
  const { date, scanEndsMs } = tapeSession(tapePath);
  const { chains, ...counts } = await readTape(tapePath, date);
  const fires = [...chains.values()].flatMap((chain) =>
    chainFires(chain, scanEndsMs),
  );
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    `${JSON.stringify({ date, ...counts, fires }, null, 1)}\n`,
  );
  console.log(
    `${date}: kept ${counts.rowsKept} prints on ${chains.size} chains, ` +
      `${fires.length} fires -> ${outPath}`,
  );
}

await main();
