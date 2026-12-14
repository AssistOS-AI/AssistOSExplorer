// Prints ALLOW or REFUSE for one guard input. Used only by guard-selftest.sh to compare this guard with lib/guard.sh.
// Pure: no file, no program, no network.
import { checkGuard } from './guard.mjs';

const [authorized = '', box = '', workspace = '', baseUrl = ''] = process.argv.slice(2);
const verdict = checkGuard({ authorized, box, workspace, baseUrl });
process.stdout.write(verdict.ok ? 'ALLOW\n' : `REFUSE\n`);
process.exitCode = verdict.ok ? 0 : 1;
