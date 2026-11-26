import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const MAX_RESPONSE_BYTES = 1024 * 1024;

export async function applyUpdate({ repo, agent }, contextDirectory = '/workspace/ploinky-runtime') {
    const { token } = JSON.parse(await fs.readFile(path.join(contextDirectory, 'context.json'), 'utf8'));
    if (typeof token !== 'string' || !token) throw new Error('Invalid task callback context.');
    return new Promise((resolve, reject) => {
        const req = http.request({ socketPath: path.join(contextDirectory, 'request.sock'), path: '/update-agent',
            method: 'POST', headers: { 'content-type': 'application/json', 'x-task-capability': token },
            signal: AbortSignal.timeout(480000),
        }, async response => {
            try {
                const chunks = [];
                let size = 0;
                for await (const chunk of response) {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) throw new Error('Callback response is too large.');
                    chunks.push(chunk);
                }
                const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (response.statusCode !== 200) throw new Error(result.error || 'Task callback refused.');
                resolve(result);
            } catch (error) { reject(error); }
        });
        req.once('error', reject);
        req.end(JSON.stringify({ repo, agent }));
    });
}
