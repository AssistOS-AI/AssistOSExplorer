import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { evaluateLiveAdmissionGuard } from './guard.mjs';

export const PROBE_REF = 'security-probe-repo/securityProbeAgent';
export const VOLUMES = Object.freeze({
    'probe-volumes/meta': '/root/secprobe',
    'probe-volumes/home': '/root/secprobe/runs',
    'probe-volumes/tmp': '/tmp/secprobe/runs',
    'probe-trust': '/etc/security-probe',
});

export function dedicatedManifest(source, env) {
    const guard = evaluateLiveAdmissionGuard({ env });
    if (!guard.ok || guard.gate || env.SECMON_ENVIRONMENT !== 'disposable-test'
        || env.SECPROBE_LIVE_AUTHORIZED !== '1') throw new Error('Dedicated test workspace authorization required.');
    const role = source.profiles?.['disposable-limited'];
    if (!role || source.routerAccess || source.volumes || source.volumeOptions
        || role.volumeOptions?.['/etc/security-probe']?.readOnly !== true
        || Object.keys(role.volumes || {}).length !== Object.keys(VOLUMES).length
        || Object.entries(VOLUMES).some(([host, target]) => role.volumes[host] !== target)) {
        throw new Error('Unexpected fixture mount declaration.');
    }
    // The current Ploinky profile merge keeps hardwareLimits and env but drops volumes.
    // Materialize the allowlisted mounts only in the dedicated installation artifact.
    return { ...source, volumes: { ...VOLUMES }, volumeOptions: { '/etc/security-probe': { readOnly: true } } };
}

export function treeDigest(root) {
    const hash = createHash('sha256');
    const visit = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, 'en'))) {
            if (entry.name === 'node_modules' || entry.name === '.git') continue;
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) visit(fullPath);
            else if (entry.isFile()) {
                hash.update(createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex') + '  ' + path.relative(root, fullPath) + '\n');
            } else throw new Error('Unexpected link in accepted source.');
        }
    };
    visit(root);
    return hash.digest('hex');
}
