import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import models from '../lib/classifier-models.json' with { type: 'json' };

const destination = process.argv[2];
if (!destination) throw Error('Provide the local classifier model directory');
await Promise.all(Object.entries(models).flatMap(([kind, {repository, revision, files}]) => files.map(async file => {
    const target = path.join(destination, kind, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const url = `https://huggingface.co/${repository}/resolve/${revision}/${file}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw Error(`Could not install ${kind} model file ${file}: ${response.status}`);
    const temporary = target + '.partial';
    try {
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx' }));
        await fs.rename(temporary, target);
    } finally { await fs.rm(temporary, { force: true }); }
})));
