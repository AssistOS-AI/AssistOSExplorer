import test from 'node:test';
import assert from 'node:assert/strict';
import { p2Minutes, renewP2, selectP2Fleet } from './p2-learning.mjs';

const row = (agent, state = 'normal') => ({ agent, firstSeenAt: 1, monitoring: { enabled: true }, mode: 'strict', learning: { state, until: state === 'learning' ? 900000 : null }, knownPrograms: 3 });
const marketplace = [{ ref: 'repo/agent', running: true }, { ref: 'fixture/test', running: true }, { ref: 'optional/off', running: false }];
const observation = { hello: { policy: { off: [] } }, records: [{ t: 'snapshot', e: 'a', asOf: 1, part: 1, parts: 1, programs: [{ owner: { kind: 'ploinky' } }, { owner: { kind: 'agent', agent: 'repo/agent' } }, { owner: { kind: 'agent', agent: 'fixture/test' } }] }] };
const rows = [row('repo/agent'), row('fixture/test', 'learning'), row('ploinky'), row('old/agent')];
const selected = () => selectP2Fleet(marketplace, observation, rows, 'fixture');

test('P2 selection requires actual running, observed, enabled rows and excludes optional and historical rows', () => {
    assert.deepEqual(selected().map((r) => r.agent), ['repo/agent', 'fixture/test', 'ploinky']);
    const missing = structuredClone(observation); missing.records[0].programs.shift();
    assert.throws(() => selectP2Fleet(marketplace, missing, rows, 'fixture'), /ploinky/);
    assert.throws(() => selectP2Fleet(marketplace, observation, rows.map((r) => r.agent === 'ploinky' ? { ...r, firstSeenAt: null } : r), 'fixture'), /ploinky/);
    assert.throws(() => selectP2Fleet([...marketplace, marketplace[0]], observation, rows, 'fixture'), /duplicated/);
    assert.throws(() => selectP2Fleet(marketplace, { ...observation, hello: { policy: { off: ['repo/agent'] } } }, rows, 'fixture'), /repo\/agent/);
    assert.throws(() => selectP2Fleet(marketplace, { ...observation, records: [{ ...observation.records[0], parts: 2 }] }, rows, 'fixture'), /incomplete/);
    assert.throws(() => selectP2Fleet(marketplace, observation, rows.filter((r) => r.agent !== 'repo/agent'), 'fixture'), /repo\/agent/);
});

test('P2 duration is five minutes by default and rejects invalid or reduced runs', () => {
    assert.equal(p2Minutes(), 5); assert.equal(p2Minutes('15'), 15);
    for (const value of ['', '4', '5.1', 'Infinity', '1441']) assert.throws(() => p2Minutes(value));
});

function mock({ lost = false, compete = false, learningOverride = null, lostWrite = false } = {}) {
    let setting = 60; const calls = [];
    return { calls, get setting() { return setting; }, async tool(name, args) {
        if (name === 'security_monitor_settings_get') return { settings: { relearnMinutes: setting } };
        if (name === 'security_monitor_settings_update') { setting = args.relearnMinutes; calls.push(['setting', setting]); if (lostWrite && setting === 5) throw new Error('lost response'); return { settings: { relearnMinutes: setting } }; }
        if (name === 'security_monitor_agent_learn_again') { calls.push(['learn', args.agent]); return { agent: { ...rows.find((r) => r.agent === args.agent), learning: { state: 'learning', reason: 'admin-learn-again', until: 301000 } } }; }
        if (name === 'security_monitor_agents_list') { if (compete) setting = 7; return { agents: lost ? [] : selected().map((r) => ({ ...r, learning: learningOverride || { state: 'normal', until: 301000 } })) }; }
        throw new Error(name);
    } };
}
const wait = async (_label, probe) => { assert.equal(await probe(), true); };
const clock = () => { let calls = 0; return () => ++calls <= 6 ? 1000 : 301000; };

test('P2 renews normal and learning rows exactly once, retains known counts, reports shortened deadlines and restores settings', async () => {
    const session = mock(); let evidence;
    const result = await renewP2(session, selected(), 5, { save: (value) => { evidence = structuredClone(value); }, wait, now: clock() });
    assert.deepEqual(session.calls.filter(([kind]) => kind === 'learn').map(([, ref]) => ref), ['repo/agent', 'fixture/test', 'ploinky']);
    assert.equal(result.mode, 'standard'); assert.equal(evidence.renewed[1].shortenedFutureDeadline, true);
    assert.equal(result.after.length, 3); assert.equal(session.setting, 60);
});

test('P2 fails closed on lost rows and restores, but preserves competing settings edits', async () => {
    const lost = mock({ lost: true });
    await assert.rejects(renewP2(lost, selected(), 5, { save() {}, wait, now: clock() }), /lost/);
    assert.equal(lost.setting, 60);
    const competing = mock({ compete: true });
    await assert.rejects(renewP2(competing, selected(), 5, { save() {}, wait, now: clock() }), /concurrently/);
    assert.equal(competing.setting, 7);
});


test('P2 rejects premature normal, changed deadlines and changed active reason', async () => {
    for (const learning of [
        { state: 'normal', until: 301000, premature: true },
        { state: 'normal', until: 300999 }, { state: 'normal', until: 301001 },
        { state: 'learning', until: 301000, reason: 'monitoring-switched-on' },
    ]) {
        const session = mock({ learningOverride: learning });
        await assert.rejects(renewP2(session, selected(), 5, { save() {}, wait, now: learning.premature ? () => 1000 : clock() }), /window changed or ended prematurely/);
        assert.equal(session.setting, 60);
    }
});

test('P2 reconciles a committed temporary write whose response was lost', async () => {
    const session = mock({ lostWrite: true }); let evidence;
    await assert.rejects(renewP2(session, selected(), 5, { save(value) { evidence = structuredClone(value); }, wait, now: clock() }), /lost response/);
    assert.equal(session.setting, 60);
    assert.equal(evidence.restoration.state, 'restored-verified');
});
