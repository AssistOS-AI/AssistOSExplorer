// A37 (the integrated part), the e-mail checks that the owner deferred (A10a, A10b, A19, A25, A32), and the reserved A23stall.
import { programsOf, sameId } from './common.mjs';

export async function A37(ctx, { world, admin, box }) {
    const session = await admin();
    const monitor = await world.monitorContainer();
    const published = ctx.config.scannerImage === 'published';
    const label = published ? '' : ` (image kind "${ctx.config.scannerImage}": a local image is not a release result)`;
    ctx.info('[2a] the image definition, native proofs on both architectures', 'component part: the container-image-builds repository\'s own tests and workflow (amd64 native proof was pending when this material was written)');
    const info = await box.inspectContainer(monitor);
    ctx.writeJson('monitor-container', { image: info.ImageName || info.Config?.Image, user: info.Config?.User });
    await ctx.check(`[4] the agent runs from the Security Monitor image and its user is 1000:1000${label}`, () => {
        const image = String(info.ImageName || info.Config?.Image || '');
        if (!/security-monitor@sha256:[0-9a-f]{64}$/.test(image) && !/security-monitor/.test(image)) return `the container's image is ${image}; the manifest still names another image`;
        if (published && !/@sha256:[0-9a-f]{64}$/.test(image)) return `the image is not pinned by digest: ${image}`;
        if (String(info.Config?.User) !== '1000:1000') return `the image user is ${info.Config?.User}`;
    });
    await ctx.check(`[4] yr --version works inside the agent${label}`, async () => {
        const out = await box.execInOk(monitor, ['yr', '--version']);
        if (!/\d+\.\d+\.\d+/.test(out)) return out;
    });
    await ctx.check(`[4] the database exists in the private home and the scanner reports ok with a rule-set version${label}`, async () => {
        await box.execInOk(monitor, ['test', '-s', '/root/security-monitor.sqlite']);
        const status = await world.status(session);
        if (status.scanner?.state !== 'ok' || !status.ruleSetVersion) return `scanner ${JSON.stringify(status.scanner)}, rule set ${JSON.stringify(status.ruleSetVersion)}`;
    });
    ctx.info('marker scan', 'the scan of the marker file under /tmp matching is proved live by A2 (R8 with an evidence copy)');
}

// The e-mail path is DEFERRED by the owner's decision of 2026-12-11 ("leave the csvMail part off the implementation for now; for now
// the admin should see the alerts in the UI"). These steps only record that. A deferred check is never a pass.
const DEFERRED_TEXT = 'DEFERRED by the owner (2026-12-11): the agent has no e-mail path; the administrator sees alerts in the page and in the account menu.';

export async function A10a(ctx) {
    ctx.deferred('A10a [7a] the send function sends once per delivery id; [7b] exactly one e-mail within 90 s, then none, with the not-connected and busy cases', DEFERRED_TEXT);
}

export async function A19(ctx) {
    ctx.deferred('A19 [7b] one daily summary listing two Medium findings, a switched-off agent and a gap', `${DEFERRED_TEXT} The page still shows findings, off agents and gaps (A4 and A29 read them from the tools).`);
}

export async function A32(ctx) {
    ctx.deferred('A32 [7a] allowance, restart and rejection cases; [7b] outbox and page show the same states', DEFERRED_TEXT);
}

export async function A10b(ctx) {
    ctx.deferred('A10b [10] QA: one real alert e-mail arrives and CSV Mail\'s mailbox check does not list it as a campaign conversation', `${DEFERRED_TEXT} QA only in any case; QA-phase10.md.`);
}

export async function A25(ctx) {
    ctx.deferred('A25 [10] QA: csvmail_alert_status returns a real result, not "Access denied"', `${DEFERRED_TEXT} QA only in any case; QA-phase10.md.`);
}

export async function A9browser(ctx) {
    ctx.reserved('A9 [5] the stop button, the audit order, the stale message and the missing buttons; A26 plain-text rendering', 'These are the browser checks of tests/smoke/specs/99-security-monitor-admin.spec.mjs (SMOKE_SECURITY_MONITOR=1). The HTTP parts of A9 are the step A9.');
}

// RESERVED, opt-in. The plan's last limit (section 5): the handling of a read that really stalls has no test on Linux, because it needs
// a FUSE server that never answers and the test containers are deliberately not given /dev/fuse. Giving a container /dev/fuse is the
// owner's decision, so this step builds nothing: with SECMON_FUSE_STALL_AUTHORIZED=1 it waits for the owner's fixture and then
// checks what the stream and the Router do. It is not part of `all`.
export async function A23stall(ctx, { world }) {
    if (process.env.SECMON_FUSE_STALL_AUTHORIZED !== '1') {
        ctx.reserved('A23 stall: a script on a file system whose server never answers a read', 'RESERVED for the owner (needs /dev/fuse in a container). To opt in: set SECMON_FUSE_STALL_AUTHORIZED=1 and run `run.sh run A23stall`; README.md "Reserved: the /dev/fuse stall fixture" lists what the owner builds first.');
        return;
    }
    const tag = process.env.SECMON_FUSE_STALL_TAG || 'secmonstall';
    const done = await ctx.gate('a23-fuse-stall', [
        'A23 stall (reserved). Build the fixture yourself; this driver gives no container /dev/fuse.',
        '1. An agent container of the test Box that runs a FUSE server whose read never answers, mounted at a path inside that agent.',
        `2. In that agent, start \`node -r /tmp/secmon-keep.js <a script path on that mount> ${tag}\` (the tag ${tag} must be in the command line).`,
        '3. Leave it running until this step has read the stream (about 60 seconds).',
    ].join('\n'));
    if (!done) return;
    const sampling = world.procSample(0, 45, 1000, { watchHelpers: true });
    const obs = await world.observe(45);
    const helpers = await sampling;
    ctx.writeJson('fuse-stall', { helperChildrenMax: helpers.helperChildrenMax, helperMax: helpers.helperMax });
    await ctx.check('[1] the stalled read is refused within 10 seconds, the stream keeps its rhythm and at most two reader children exist', () => {
        const program = programsOf(obs.records).filter((p) => String(p.cmd?.text || '').includes(tag)).pop();
        if (!program) return 'the stalled program was not seen';
        const answer = obs.records.find((r) => r.t === 'fingerprint' && r.which === 'script' && r.id && sameId(r.id, program) && r.unavailable);
        if (!answer) return 'no refusal for the script';
        const start = obs.records.find((r) => r.t === 'started' && r.program && sameId(r.program, program))?.at ?? obs.records[0].at;
        if (answer.at - start > 10_500) return `the answer took ${answer.at - start} ms`;
        const usage = obs.records.filter((r) => r.t === 'usage').map((r) => r.at);
        for (let i = 1; i < usage.length; i += 1) if (usage[i] - usage[i - 1] > 13_000) return `usage records ${usage[i] - usage[i - 1]} ms apart`;
        if (helpers.helperChildrenMax > 2) return `${helpers.helperChildrenMax} reader children at once`;
    });
}
