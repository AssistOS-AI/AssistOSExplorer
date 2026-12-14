// A Router stand-in in a process of its own, so that a test can measure the memory of the client alone (A38). It serves one
// generated file through the same code as the in-process server (tests/scannerHelpers.mjs) and prints one JSON line:
//   { url, sha256, size, real }
// Usage: node scannerFileServerChild.mjs <size-in-bytes> <seed> <pid> <start> <gen> <which>
import { FILE_RESPONSE, keyOf, patternEntry, startFileServer } from './scannerHelpers.mjs';

const [size, seed, pid, start, gen, which] = process.argv.slice(2);
const entry = patternEntry(Number(size), { seed: Number(seed) });
const server = await startFileServer({ after() {} }, { entries: new Map([[keyOf({ pid: Number(pid), start: Number(start), gen: Number(gen) }, which), entry]]) });
console.log(JSON.stringify({ url: server.url, sha256: entry.sha256, size: entry.size, real: FILE_RESPONSE.real }));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
