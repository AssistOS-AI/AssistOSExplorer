import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export function readFixture(name) {
    return fs.readFileSync(path.join(fixtures, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export const fixtureManifest = () => JSON.parse(fs.readFileSync(path.join(fixtures, 'manifest.json'), 'utf8'));

// What a Router that holds `records` (the first one is the hello) says to a subscriber with `cursor`: the hello at the
// cursor and every later record once when the cursor is usable, everything from the start otherwise.
export function routerView(records, cursor, { overlap = 0 } = {}) {
    const [hello, ...rest] = records;
    if (cursor && cursor.epoch === hello.e) {
        const from = Math.max(0, cursor.seq - overlap);
        return [{ ...hello, s: cursor.seq }, ...rest.filter((record) => record.s > from)];
    }
    return records;
}
