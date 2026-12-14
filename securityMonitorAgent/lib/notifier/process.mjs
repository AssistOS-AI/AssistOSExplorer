import { createCsvMailClient } from './csvMailClient.mjs';
import { createIpcFindingsSource } from './ipcSource.mjs';
import { createNotifier } from './notifier.mjs';
import { createIpcRepo } from './repos.mjs';

export const SETTINGS_OP = 'notify_settings_get';

// Wires the notifier for its own process: everything stored or read goes to core over IPC (`ipc.call(op, args)`), and
// CSV Mail is reached through Ploinky's agent client. Every dependency can be replaced, which is how the tests run it.
export function createNotifierProcess({ ipc, csvMail = createCsvMailClient(), clock = { now: () => Date.now() }, options = {}, log = () => {} }) {
    const call = (op, args) => ipc.call(op, args);
    return createNotifier({
        findingsSource: createIpcFindingsSource({ call }),
        csvMail,
        repo: createIpcRepo({ call }),
        getSettings: () => call(SETTINGS_OP, {}),
        clock,
        options,
        log,
    });
}
