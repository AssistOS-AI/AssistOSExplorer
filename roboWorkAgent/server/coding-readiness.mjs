import { TOOL_SESSION_CHECK_MS } from './constants.mjs';

export async function prepareCodingEnvironment({ migrationReady, migration, robots, toolCache, runtimeBundle }) {
    await migrationReady;
    const records = (await robots.status()).robots;
    if (!records.length) throw new Error('Robot preparation is pending');
    for (const { id } of records) {
        if (migration.status(id).state !== 'complete') throw new Error('Robot migration is pending');
        const record = await robots.require(id);
        await robots.ensure({ robotId: id, name: record.name, codingAgents: record.codingAgents, seed: false });
    }
    // Default coding terminals need ALA and the shell tools, not Browser/Desktop images or static Bubblewrap.
    await Promise.all([
        toolCache.prepareShellTools(undefined, { maxAgeMs: TOOL_SESSION_CHECK_MS }),
        runtimeBundle.prepareAla(),
    ]);
}

// Readiness reads never start work. Startup owns preparation and retries, independently of HTTP probes.
export function createCodingReadiness({ prepare, schedule = setTimeout, cancel = clearTimeout, retryMs = 30_000 }) {
    let phase = 'preparing', pending = null, timer = null, closed = false;
    const start = () => {
        if (closed || pending || phase === 'ready') return pending;
        if (timer !== null) { cancel(timer); timer = null; }
        phase = 'preparing';
        pending = Promise.resolve().then(prepare).then(() => {
            if (!closed) phase = 'ready';
        }, () => {
            if (closed) return;
            phase = 'failed';
            timer = schedule(() => { timer = null; start(); }, retryMs);
            timer?.unref?.();
        }).finally(() => { pending = null; });
        return pending;
    };
    return {
        start,
        read: () => ({ ok: true, ready: !closed && phase === 'ready', phase }),
        close() { closed = true; phase = 'preparing'; if (timer !== null) cancel(timer); timer = null; },
    };
}
