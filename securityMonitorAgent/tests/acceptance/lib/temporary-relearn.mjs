// Journal a temporary setting before writes, including writes whose responses can be lost.
export function temporaryRelearn(session, original, save = () => {}, recovery = null) {
    if (!Number.isInteger(original) || (recovery && (recovery.original !== original || !Number.isInteger(recovery.previous) || !Number.isInteger(recovery.attempted)))) throw new Error('invalid relearnMinutes recovery journal');
    const journal = { original, previous: recovery?.previous ?? original, attempted: recovery?.attempted ?? original, history: Array.isArray(recovery?.history) ? [...recovery.history] : [], state: recovery ? 'recovery-pending' : 'unchanged' };
    const record = (state) => { journal.state = state; save({ ...journal }); };
    const read = async () => {
        const answer = await session.tool('security_monitor_settings_get', {});
        if (answer?.ok === false || !Number.isInteger(answer?.settings?.relearnMinutes)) throw new Error('cannot read relearnMinutes');
        return answer.settings.relearnMinutes;
    };
    const update = async (value) => {
        const answer = await session.tool('security_monitor_settings_update', { relearnMinutes: value });
        if (answer?.ok === false || answer?.settings?.relearnMinutes !== value) throw new Error('relearnMinutes update refused or invalid');
    };
    return {
        journal,
        async set(value) {
            const current = await read();
            if (current !== journal.attempted) throw new Error(`relearnMinutes changed concurrently to ${current}`);
            if (current === value) return;
            journal.previous = current;
            journal.attempted = value;
            journal.history.push({ previous: current, attempted: value });
            record('write-pending');
            await update(value);
            if (await read() !== value) throw new Error('relearnMinutes write was not verified');
            record('temporary-verified');
        },
        async restore() {
            try {
                const current = await read();
                journal.current = current;
                if (current === original) { journal.previous = original; journal.attempted = original; record('restored-verified'); return; }
                if (current !== journal.previous && current !== journal.attempted) throw new Error(`relearnMinutes changed concurrently to ${current}; restoration refused`);
                record('restore-pending');
                let updateError;
                try { await update(original); } catch (error) { updateError = error; }
                const verified = await read();
                journal.current = verified;
                if (updateError || verified !== original) throw updateError || new Error('relearnMinutes restore was not verified');
                journal.previous = original; journal.attempted = original;
                record('restored-verified');
            } catch (error) {
                journal.error = String(error?.message || error);
                record('cleanup-unresolved');
                throw error;
            }
        },
    };
}
