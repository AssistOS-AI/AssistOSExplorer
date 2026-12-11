// The only door to podman. Everything goes through the named Box, as the user "podman" the existing Box scripts and the
// hardware-limits evidence use, and nothing here can stop, restart, remove or create a container: the only podman verbs are
// `container inspect`, `ps`, `exec` and `container exec` into the Box itself. Lifecycle of the test agents is in ploinky.mjs.
import crypto from 'node:crypto';
import path from 'node:path';

import { checkGuard, verifyBoxMountsWorkspace } from './guard.mjs';
import { mustSucceed, parseJson, run } from './util.mjs';
import { filterFixtureContainers } from './fixture-names.mjs';

const BOX_USER = 'podman';

export function createBox(config, { runner = run } = {}) {
    const guard = checkGuard({ authorized: '1', box: config.box, workspace: config.workspace, baseUrl: config.baseUrl });
    if (!guard.ok) throw new Error(`REFUSED: ${guard.reason}`);
    const execPrefixes = [
        `ploinky_${config.fixtureRepo}_`,
        'ploinky_AchillesIDE_securityMonitorAgent',
        'ploinky_AchillesIDE_roboWorkAgent',
        // Exec only, for the browser check's findings about the protected rows (the page offers no stop button for them).
        'ploinky_AchillesIDE_explorer',
        'ploinky_AchillesIDE_userPersistoAgent',
    ];
    const execAllowed = (name) => execPrefixes.some((prefix) => name === prefix.replace(/_$/, '') || name.startsWith(prefix.endsWith('_') ? prefix : `${prefix}_`));
    // A short run id for file names in the Box's /tmp: a long run id would put a 32-character token into a path, and the Router masks such
    // a token in a command line (commandMasking.mjs), so the path could no longer be found.
    const runKey = crypto.createHash('sha256').update(String(config.runId)).digest('hex').slice(0, 8);
    const ownedByRun = (name) => name.startsWith(`ploinky_${config.fixtureRepo}_`);

    // Box level: `podman container exec [-i] --user podman <box> <argv...>`.
    function boxExec(argv, { input = null, timeoutMs = 60_000, maxBytes, detach = false } = {}) {
        const args = ['container', 'exec', ...(detach ? ['-d'] : []), ...(input !== null ? ['-i'] : []), '--user', BOX_USER, config.box, ...argv];
        return runner('podman', args, { input, timeoutMs, maxBytes });
    }
    // The Box's own nested engine, the way the evidence helpers address it.
    function nested(args, options = {}) {
        return boxExec(['podman', '--cgroup-manager=cgroupfs', ...args], options);
    }

    return {
        boxExec,
        nested,
        execAllowed,
        ownedByRun,

        async inspectBox() {
            const result = await runner('podman', ['container', 'inspect', config.box], { timeoutMs: 30_000 });
            const inspected = parseJson(mustSucceed(result, 'podman container inspect'), 'podman container inspect');
            return inspected;
        },

        // The one runtime proof the guard needs: the named Box exists, runs and mounts the named workspace at the same path.
        async assertBoxMountsWorkspace() {
            const verdict = verifyBoxMountsWorkspace(await this.inspectBox(), { box: config.box, workspace: config.workspace });
            if (!verdict.ok) throw new Error(`REFUSED: ${verdict.reason}`);
            return verdict;
        },

        async listContainers() {
            const out = mustSucceed(await nested(['ps', '--format', '{{.Names}}'], { timeoutMs: 30_000 }), 'nested podman ps');
            return out.split('\n').map((line) => line.trim()).filter(Boolean).sort();
        },

        // Exactly one running container for `ploinky_<repo>_<agent>`; an ambiguous answer is an error, never a guess.
        async findContainer(repo, agent) {
            const base = `ploinky_${repo}_${agent}`;
            const all = await this.listContainers();
            const names = repo === config.fixtureRepo
                ? filterFixtureContainers(all, { repo, workspace: config.workspace, agents: [agent] })
                : all.filter((name) => name === base || name.startsWith(`${base}_`));
            if (names.length !== 1) throw new Error(`expected one running container for ${base}, found ${names.length}: ${names.join(', ') || 'none'}`);
            if (!execAllowed(names[0])) throw new Error(`${names[0]} is not a container this run may enter`);
            return names[0];
        },

        async inspectContainer(name) {
            if (!execAllowed(name)) throw new Error(`${name} is not a container this run may inspect`);
            return parseJson(mustSucceed(await nested(['container', 'inspect', name], { timeoutMs: 30_000 }), 'nested container inspect'), 'nested container inspect')[0];
        },

        // Runs a program inside an allowed container. `detach` starts it and returns at once (a planted program).
        async execIn(container, argv, { input = null, timeoutMs = 60_000, detach = false, maxBytes } = {}) {
            if (!execAllowed(container)) throw new Error(`${container} is not a container this run may enter`);
            const args = ['exec', ...(detach ? ['-d'] : []), ...(input !== null ? ['-i'] : []), container, ...argv];
            return nested(args, { input, timeoutMs, maxBytes });
        },

        async execInOk(container, argv, options = {}) {
            return mustSucceed(await this.execIn(container, argv, options), `exec in ${container}: ${argv[0]}`);
        },

        // Box-level file helpers. Only paths this run owns, or read-only /proc and the Router's pid file, are accepted.
        async boxReadProc(relative) {
            if (!/^[0-9]+\/(?:stat|status|cmdline|statm)$|^(?:meminfo|loadavg|uptime|stat)$/.test(relative)) throw new Error(`refused: /proc/${relative}`);
            return mustSucceed(await boxExec(['cat', `/proc/${relative}`], { timeoutMs: 15_000 }), `read /proc/${relative}`);
        },

        async boxReadRouterPid() {
            const file = path.join(config.workspace, '.ploinky', 'running', 'router.pid');
            const text = mustSucceed(await boxExec(['cat', file], { timeoutMs: 15_000 }), 'read the Router pid file').trim();
            if (!/^[0-9]{1,9}$/.test(text)) throw new Error(`the Router pid file holds ${JSON.stringify(text.slice(0, 40))}`);
            return Number(text);
        },

        // A canary file in the Box's /tmp, outside every agent's root, named for this run. Removed by exact name.
        outsideCanaryPath: (label) => `/tmp/secmon-outside-${runKey}-${label}.txt`,
        async boxWriteCanary(label, text) {
            const file = `/tmp/secmon-outside-${runKey}-${label.replace(/[^A-Za-z0-9_-]/g, '')}.txt`;
            mustSucceed(await boxExec(['sh', '-c', 'umask 077; printf %s "$1" > "$2"', 'sh', text, file], { timeoutMs: 15_000 }), 'write canary');
            return file;
        },
        async boxRemoveCanary(file) {
            if (!file.startsWith(`/tmp/secmon-outside-${runKey}-`) || file.includes('..')) throw new Error(`refused to remove ${file}`);
            return mustSucceed(await boxExec(['rm', '-f', '--', file], { timeoutMs: 15_000 }), 'remove canary');
        },

        // A benign program in the Box's own namespace (owner "ploinky"): a copy of sleep under this run's own /tmp name. Removed by
        // exact name with boxRemoveCanary once it has exited.
        async boxPlantSleep(label, seconds = 600) {
            const file = `/tmp/secmon-outside-${runKey}-${label.replace(/[^A-Za-z0-9_-]/g, '')}`;
            mustSucceed(await boxExec(['sh', '-c', 'cp /bin/sleep "$1" && chmod 755 "$1"', 'sh', file], { timeoutMs: 15_000 }), 'copy sleep in the Box');
            mustSucceed(await boxExec([file, String(seconds)], { detach: true, timeoutMs: 15_000 }), 'start the planted sleep in the Box');
            return file;
        },

        // Programs run by Node inside the Box (a /proc reader for the Router's CPU and memory). The source comes from stdin.
        async boxNode(source, args = [], { timeoutMs = 60_000 } = {}) {
            return mustSucceed(await boxExec(['node', '--input-type=module', '-', ...args], { input: source, timeoutMs }), 'node in the Box');
        },
    };
}
