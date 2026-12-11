import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';

const formats = new Set(['pdf', 'docx', 'png', 'jpg', 'webp']);
const hash = () => createHash('sha256');

export async function verifyIntake(digest, checkFiles) {
    const handle = await fs.open('/intake/input.json', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let input;
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw Error('Invalid scan manifest');
        input = JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
    const { fields, files } = input;
    if (hash().update(JSON.stringify({ fields, files })).digest('hex') !== digest) throw Error('Scan manifest changed');
    if (checkFiles) {
        for (const [index, file] of files.entries()) {
            if (!formats.has(file.format)) throw Error('Unsupported scan file type');
            const handle = await fs.open('/intake/' + index, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            try {
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size !== file.size) throw Error('Scan file changed');
                const checksum = hash();
                for await (const chunk of handle.createReadStream({ autoClose: false })) checksum.update(chunk);
                if (checksum.digest('hex') !== file.sha256) throw Error('Scan file changed');
            } finally { await handle.close(); }
        }
    }
    return input;
}
