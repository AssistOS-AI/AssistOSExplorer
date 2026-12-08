import { fail } from './robot-paths.mjs';

// Explorer owns its URL conventions; ALA owns delivery through each native
// agent's instruction channel. These instructions also apply to terminal-first
// sessions, since the same process can subsequently be opened in WebChat.
export function codingSessionInstructions({ workspaceRoot, directory, systemPrompt = '' }) {
    const instructions = [
        'Workspace links in assistant replies',
        `Workspace root (literal filesystem path): ${JSON.stringify(workspaceRoot)}`,
        `Session working folder (relative to that root): ${JSON.stringify(directory || '.')}`,
        'When referring to an existing workspace file or folder in a reply, write an explicit Markdown link, not just inline code or a bare path.',
        'Resolve the path from the session working folder, then express the URL path relative to the workspace root. Do not duplicate the working-folder prefix.',
        'For a file use [path/to/file.ext](/workspace-files/path/to/file.ext).',
        'For a folder use [path/to/folder/](/#file-exp/path/to/folder).',
        'For example, a README in the workspace folder My Project uses [My Project/README.md](/workspace-files/My%20Project/README.md); the folder uses [My Project/](/#file-exp/My%20Project).',
        'Percent-encode spaces, #, ?, %, parentheses and other URL-sensitive characters within each path segment; preserve slash separators.',
        'Use plain path labels. Do not wrap the link or its label in backticks, and do not put navigation links in code blocks.',
        'A line number may appear in the label, for example [src/main.js:42](/workspace-files/src/main.js); do not append it to the URL path.',
        'Use URLs starting with / as above, without a hostname, localhost, port, file:// prefix or absolute filesystem path.',
        'Only link paths inside this workspace that you have verified exist or have created. For paths outside it, use ordinary text. Keep code examples and shell commands unchanged.',
    ].join('\n');
    const combined = systemPrompt ? `${systemPrompt}\n\n${instructions}` : instructions;
    if (combined.includes('\0') || Buffer.byteLength(combined) > 16384) {
        throw fail('INVALID_INPUT', 'Combined session instructions exceed the 16 KiB limit. Shorten the supplied system prompt.', 400);
    }
    return combined;
}
