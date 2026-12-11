// Lifecycle of the test agents only. The Ploinky command line runs from the test workspace, with the guard directory first
// on PATH (a host-side Ploinky stop path SIGTERMs whatever listens on :8080 with `lsof -t`, which on the Mac is the
// network proxy of the live Box; the guard refuses every `-t` lookup).
//
// Allowed commands, each naming only an agent of the fixture repository this run installed:
//   ploinky enable agent <fixtureRepo>/<agent> [global]
//   ploinky restart <agent>                    (<agent> is the bare name of a fixture agent)
//   ploinky disable agent <registry key>       (the key contains _<fixtureRepo>_)
//   ploinky install repo file://<workspace>/<fixtureRepo> <fixtureRepo>   (the fixture's own local repository only)
//   ploinky uninstall repo <fixtureRepo>
//   ploinky status                             (read only)
// Nothing else is accepted, so this module cannot touch the Security Monitor or any default agent.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mustSucceed, run } from './util.mjs';
import { filterFixtureContainers } from './fixture-names.mjs';
import { fixtureInventory } from './fixture-inventory.mjs';
import { verifyFixtureProvenance } from './fixture-provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GUARD_DIR = path.resolve(HERE, '..', 'guard');
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/;

export function createPloinky(config, { runner = run, fixtureAgents = ['strictAgent', 'plainAgent', 'grantAgent'] } = {}) {
    function validate(args) {
        const [verb, a, b, c] = args;
        const isFixtureRef = (value) => typeof value === 'string' && value.startsWith(`${config.fixtureRepo}/`) && NAME.test(value.slice(config.fixtureRepo.length + 1))
            && fixtureAgents.includes(value.slice(config.fixtureRepo.length + 1));
        if (verb === 'status' && args.length === 1) return;
        if (verb === 'install' && a === 'repo' && b === `file://${config.workspace}/${config.fixtureRepo}` && c === config.fixtureRepo && args.length === 4) return;
        if (verb === 'uninstall' && a === 'repo' && b === config.fixtureRepo && args.length === 3) return;
        if (verb === 'enable' && a === 'agent' && isFixtureRef(b) && (c === undefined || c === 'global') && args.length <= 4) return;
        if (verb === 'restart' && fixtureAgents.includes(a) && args.length === 2) return;
        if (verb === 'disable' && a === 'agent' && typeof b === 'string' && args.length === 3 && filterFixtureContainers([b], { repo: config.fixtureRepo, workspace: config.workspace, agents: fixtureAgents }).length === 1) return;
        throw new Error(`REFUSED: ploinky ${args.join(' ')} is not a command this run may issue`);
    }
    return {
        async run(args, { timeoutMs = 10 * 60_000 } = {}) {
            if (!config.ploinkyBin) throw new Error('SECMON_PLOINKY_BIN is required for a lifecycle step');
            validate(args);
            if (args[0] === 'disable' || args[0] === 'restart') {
                await verifyFixtureProvenance(config, { runner, clean: args[0] === 'disable' });
            }
            if (args[0] === 'disable') {
                const targets = await fixtureInventory(config, { runner, agents: fixtureAgents });
                if (!targets.some((target) => target.key === args[2])) throw new Error('REFUSED: disable target is not an owned fixture registry and physical identity');
                await verifyFixtureProvenance(config, { runner });
            }
            const env = { ...process.env, PATH: `${GUARD_DIR}:${process.env.PATH || ''}` };
            return mustSucceed(await runner(config.ploinkyBin, args, { cwd: config.workspace, env, timeoutMs }), `ploinky ${args.join(' ')}`);
        },
        validate,
    };
}
