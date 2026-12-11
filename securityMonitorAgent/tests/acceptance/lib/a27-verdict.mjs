import { fingerprintOf, sameId } from './world.mjs';

const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const projections = records => records.flatMap(record => (record.programs || (record.program ? [record.program] : [])).map(program => ({ record, program })));

export function swapTrace(records, agent, file, expectedSha) {
    if (!validHash(expectedSha)) return { problem: 'missing expected fixture SHA-256' };
    const seen = projections(records).filter(({ program }) => program.owner?.agent === agent);
    const original = seen.find(({ program }) => /\/(?:ba|da|a)?sh$/.test(program.exe?.path || '')
        && String(program.cmd?.text || '').split(/\s+/).includes(file))?.program;
    if (!original) return { problem: 'the original shell that names the fixture was not observed' };
    const process = seen.filter(({ program }) => program.pid === original.pid && program.start === original.start);
    const replacement = process.find(({ record, program }) => record.t === 'changed' && record.what === 'executable'
        && program.exe?.path === file && program.gen === original.gen + 1)?.program;
    if (!replacement) return { problem: 'no replacement executable under the adjacent generation of the original process' };
    const early = process.some(({ program }) => program.gen === original.gen
        && (program.exe?.path === file || String(program.cmd?.text || '').split(/\s+/, 1)[0] === file));
    const before = fingerprintOf(records, original, 'exe')?.sha256;
    const after = fingerprintOf(records, replacement, 'exe')?.sha256;
    const result = { pid: original.pid, start: original.start, gen: replacement.gen, before, after };
    if (early) return { ...result, problem: 'replacement facts were published under the original generation' };
    if (!validHash(before) || after !== expectedSha || before === after) return { ...result, problem: 'missing or incorrect per-generation executable fingerprints' };
    return result;
}

export function deletionVerdict(records, agent, file, target, unlink) {
    if (!target?.gen || !Number.isSafeInteger(unlink?.before) || !Number.isSafeInteger(unlink?.after) || unlink.before > unlink.after) return 'missing replacement identity or runtime unlink times';
    const match = projections(records).find(({ program }) => program.owner?.agent === agent && sameId(program, target)
        && program.exe?.path === file && program.exe.deleted === true);
    if (!match) return 'no deletion was observed for the exact replacement';
    const at = match.record.at;
    if (!Number.isSafeInteger(at) || at < unlink.before || at > unlink.before + 5000) return 'deletion of the replacement was not observed within five seconds of unlink';
    return undefined;
}

export function matchingSwapFinding(finding, agent, file, target, sha) {
    return target?.gen && validHash(sha) && finding.rule === 'R1' && finding.severity === 'high' && finding.agent === agent
        && finding.program && sameId(finding.program, target) && finding.program.exe?.path === file
        && finding.scan?.which === 'exe' && finding.scan.sha256 === sha && ['clean', 'matched'].includes(finding.scan.state);
}
