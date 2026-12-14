// The acceptance guard, Node form: the same rules as lib/guard.sh, as pure string checks. Every step calls
// `assertGuard(process.env)` before it does anything else, so a step started by hand is refused as well as the driver.
// `verifyBoxMountsWorkspace` is the one runtime check: it takes the JSON that `podman container inspect` printed for the
// named Box (the caller runs the command) and proves the Box mounts the named workspace at the same absolute path.

export const PROTECTED_BOXES = Object.freeze(['ploinky-box-file-parser-ccefd59995ab', 'ploinky-box-dp-e2e-20261209-c8e1bd31083d']);
export const PROTECTED_BOX_PREFIXES = Object.freeze(['ploinky-box-file-parser-', 'ploinky-box-dp-e2e-']);
export const PROTECTED_WORKSPACES = Object.freeze(['/Users/danielsava/work/file-parser', '/Users/danielsava/work/deep-proof', '/Users/danielsava/work/testExplorerFresh']);
export const PROTECTED_PORTS = Object.freeze(['8080', '8081', '7000', '7882']);
// The release gate's own fixture (ploinky/AGENTS.md): the only workspace, with the only Box name, for which the Router's default ports
// 8080 and 7882 are accepted. The workspace is compared as an exact string (a trailing slash or a dot segment is refused earlier); the
// caller also requires that it is its own real path (lib/context.mjs loadConfig, run.sh).
export const GATE_WORKSPACE = '/Users/danielsava/work/testExplorerFresh';
export const GATE_BOX_PATTERN = /^ploinky-box-testexplorerfresh-[0-9a-f]{12}$/;
export const GATE_PORTS = Object.freeze(['8080', '7882']);

const refuse = (reason) => ({ ok: false, reason });

export function checkGuard({ authorized, box, workspace, baseUrl } = {}) {
    if (authorized !== '1') return refuse('SECMON_ACCEPTANCE_AUTHORIZED=1 is required; running this material is reserved for the owner');

    const boxName = typeof box === 'string' ? box : '';
    if (!boxName) return refuse('SECMON_BOX_NAME is required');
    if (/[^A-Za-z0-9._-]/.test(boxName)) return refuse('SECMON_BOX_NAME has characters outside A-Za-z0-9._-');
    if (!boxName.startsWith('ploinky-box-')) return refuse('SECMON_BOX_NAME must start with ploinky-box-');
    const lowerBox = boxName.toLowerCase();
    if (PROTECTED_BOXES.includes(lowerBox)) return refuse(`${boxName} is a protected Box`);
    for (const prefix of PROTECTED_BOX_PREFIXES) {
        if (lowerBox.startsWith(prefix)) return refuse(`${boxName} belongs to a protected workspace family (${prefix})`);
    }
    if (lowerBox.includes('file-parser') || lowerBox.includes('dp-e2e')) return refuse(`${boxName} names a protected workspace`);

    const ws = typeof workspace === 'string' ? workspace : '';
    if (!ws) return refuse('SECMON_WORKSPACE is required');
    if (!ws.startsWith('/')) return refuse('SECMON_WORKSPACE must be an absolute path');
    if (/[^A-Za-z0-9._/-]/.test(ws)) return refuse('SECMON_WORKSPACE has characters outside A-Za-z0-9._/-');
    const withSlash = `${ws}/`;
    if (withSlash.includes('/../') || withSlash.includes('/./') || withSlash.includes('//')) {
        return refuse('SECMON_WORKSPACE must be a normalized path (no ., .. or empty segments)');
    }
    let trimmed = ws;
    while (trimmed.length > 1 && trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
    if (trimmed === '/') return refuse('SECMON_WORKSPACE must not be the root');
    let gate = false;
    if (trimmed === GATE_WORKSPACE) {
        if (!GATE_BOX_PATTERN.test(boxName)) return refuse(`the gate workspace ${GATE_WORKSPACE} needs a Box named ploinky-box-testexplorerfresh-<12 hex characters>`);
        gate = true;
    } else if (GATE_BOX_PATTERN.test(boxName)) {
        return refuse(`the Box name of the gate workspace is only accepted with ${GATE_WORKSPACE}`);
    }
    for (const protectedPath of PROTECTED_WORKSPACES) {
        // The gate workspace is the one entry that is lifted, and only when it matched exactly above.
        if (gate && protectedPath === GATE_WORKSPACE) continue;
        if (`${trimmed}/`.startsWith(`${protectedPath}/`)) return refuse(`SECMON_WORKSPACE is, or lies inside, the protected workspace ${protectedPath}`);
        if (`${protectedPath}/`.startsWith(`${trimmed}/`)) return refuse(`SECMON_WORKSPACE contains the protected workspace ${protectedPath}`);
    }
    const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    if (!gate) {
        if (!/^secmon-acceptance-.+$/.test(base)) return refuse(`the workspace folder must be named secmon-acceptance-<label> (got ${base})`);
        if (!boxName.includes(base)) return refuse(`the Box name must contain the workspace folder name ${base}`);
    }

    const url = typeof baseUrl === 'string' ? baseUrl : '';
    const match = /^http:\/\/(?:localhost|127\.0\.0\.1):([0-9]+)$/.exec(url);
    if (!match) return refuse('SECMON_BASE_URL must be http://localhost:<port> or http://127.0.0.1:<port>');
    const port = match[1];
    if (port.length < 4 || port.length > 5) return refuse('SECMON_BASE_URL port must have 4 or 5 digits');
    if (PROTECTED_PORTS.includes(port) && !(gate && GATE_PORTS.includes(port))) return refuse(`port ${port} is a default or protected port; use a dedicated port`);
    return { ok: true, reason: '', workspace: trimmed, port: Number(port) };
}

export function assertGuard(env = process.env) {
    const verdict = checkGuard({
        authorized: env.SECMON_ACCEPTANCE_AUTHORIZED,
        box: env.SECMON_BOX_NAME,
        workspace: env.SECMON_WORKSPACE,
        baseUrl: env.SECMON_BASE_URL,
    });
    if (!verdict.ok) throw new Error(`REFUSED: ${verdict.reason}`);
    return verdict;
}

// `inspected` is the parsed output of `podman container inspect <box>`: an array with one record. The Box must mount the
// workspace with the same absolute path inside and outside, as the existing Box scripts assume.
export function verifyBoxMountsWorkspace(inspected, { box, workspace }) {
    const record = Array.isArray(inspected) ? inspected[0] : inspected;
    if (!record || typeof record !== 'object') return refuse('the Box could not be inspected');
    const name = String(record.Name || '').replace(/^\//, '');
    if (name !== box) return refuse(`the inspected container is ${name || 'unnamed'}, not ${box}`);
    if (record.State?.Running !== true) return refuse(`the Box ${box} is not running`);
    const mounts = Array.isArray(record.Mounts) ? record.Mounts : [];
    const found = mounts.find((mount) => mount?.Source === workspace && mount?.Destination === workspace);
    if (!found) return refuse(`the Box ${box} does not mount ${workspace} at the same path`);
    return { ok: true, reason: '' };
}
