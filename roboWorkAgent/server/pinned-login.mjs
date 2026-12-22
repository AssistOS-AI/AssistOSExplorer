import fs from 'node:fs/promises';

export const LOGIN_LIMIT = 1024 * 1024;
// A CLI renews an OAuth login shortly before it expires, and a refresh token works once. The sandbox cannot save a
// renewed login, so the robot would be signed out. An opinion itself lasts at most 20 seconds.
export const RENEWAL_MARGIN_MS = 10 * 60 * 1000;

// Reopen only the regular file pinned by O_PATH. Do not follow the original path again or rely on its prior size.
export async function readPinnedLogin(pinned, use, descriptors = '/proc/self/fd') {
    const file = await fs.open(`${descriptors}/${pinned.fd}`, 'r');
    const bytes = Buffer.alloc(LOGIN_LIMIT + 1);
    try {
        let length = 0;
        while (length < bytes.length) {
            const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
            if (!bytesRead) break;
            length += bytesRead;
        }
        return use(bytes.subarray(0, length));
    } finally {
        bytes.fill(0);
        await file.close();
    }
}
