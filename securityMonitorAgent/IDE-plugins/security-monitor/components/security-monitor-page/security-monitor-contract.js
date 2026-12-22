// The one place that names the Security Monitor tools, the arguments the page sends and the fields it reads.
// The tools are built in parallel with this page (contracts/explorer-agent-contract.md fixes only their names and
// the finding shape), so every assumption beyond that is listed here and nowhere else. Nothing in this file
// touches the DOM, the clock or the network.

export const TOOLS = Object.freeze({
    status: 'security_monitor_status_get',
    findingsList: 'security_monitor_findings_list',
    findingGet: 'security_monitor_finding_get',
    findingUpdate: 'security_monitor_finding_update',
    agentsList: 'security_monitor_agents_list',
    monitoringSet: 'security_monitor_agent_monitoring_set',
    modeSet: 'security_monitor_agent_mode_set',
    learnAgain: 'security_monitor_agent_learn_again',
    programsList: 'security_monitor_programs_list',
    programRemove: 'security_monitor_program_remove',
    settingsGet: 'security_monitor_settings_get',
    settingsUpdate: 'security_monitor_settings_update',
    aiModelsList: 'security_monitor_ai_models_list',
    behaviorGet: 'security_monitor_behavior_profile_get',
    behaviorUpdate: 'security_monitor_behavior_profile_update',
});

export const FINDING_STATUSES = Object.freeze(['open', 'acknowledged', 'dismissed', 'false_positive']);
export const FINDINGS_LIMIT = 500;
export const NOTE_MAX_LENGTH = 2_000;

// Rules an admin can list as exceptions for an agent. The tool validates the list; the page does not decide policy.
export const RULE_IDS = Object.freeze([
    'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'memory-executable', 'cmdline-over-limit', 'arguments-rewritten',
    'resource-cpu', 'resource-memory', 'resource-disk-io', 'resource-disk-written', 'resource-disk-footprint', 'resource-runtime',
]);
export const MODES = Object.freeze(['strict', 'relaxed']);

// Values of `stop_outcome`. `disabled`, `stale_target` and `instance_not_found` are answers from Ploinky; `refused` is any other
// answer; `no_answer` means the request left the browser and nothing came back, so the agent may be disabled;
// `not_sent` means the page could not build an authorised request.
export const STOP_OUTCOMES = Object.freeze({
    disabled: 'disabled',
    staleTarget: 'stale_target',
    instanceGone: 'instance_not_found',
    refused: 'refused',
    noAnswer: 'no_answer',
    notSent: 'not_sent',
});

export const args = Object.freeze({
    findingsList: (status, before) => ({ status, limit: FINDINGS_LIMIT, ...(before ? { before } : {}) }),
    findingUpdate: (id, action, extra = {}) => ({ id, action, ...extra }),
    learn: (id, { allowHigh = false } = {}) => ({ id, action: 'learn', ...(allowHigh ? { allowHigh: true } : {}) }),
    monitoringSet: (agent, enabled) => ({ agent, enabled: enabled === true }),
    // R6 has a switch of its own in the monitor's store (`r6Enabled`) and is also a rule id: it is sent both ways.
    // Ploinky's own programs have no mode: its call carries none.
    modeSet: (agent, mode, exceptions) => ({ agent, ...(mode ? { mode } : {}), exceptions, r6Enabled: !exceptions.includes('R6') }),
    learnAgain: (agent) => ({ agent }),
    programsList: (agent, { limit, offset } = {}) => ({ agent, ...(limit === undefined ? {} : { limit }), ...(offset === undefined ? {} : { offset }) }),
    programRemove: (agent, key) => ({ agent, key }),
});

export function text(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

function object(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function list(value) {
    return Array.isArray(value) ? value : [];
}

function number(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// The first array found under any of the keys. An answer with none of them is not "an empty list": it is an answer
// the page does not understand, and the caller shows it as a failed load.
export function pickList(payload, ...keys) {
    const body = object(payload);
    for (const key of keys) if (Array.isArray(body[key])) return body[key];
    throw new Error('The monitor answered in a form this page does not recognise.');
}

// A fingerprint may sit in `sha256` or in a nested `fingerprint` answer (Phase 0 results 5.1).
function fileFacts(raw) {
    const file = object(raw);
    const fingerprint = object(file.fingerprint);
    return {
        status: text(file.status),
        path: text(file.path),
        pathWithheld: file.pathWithheld === true,
        location: text(file.location),
        sha256: text(file.sha256) || text(fingerprint.sha256),
        unavailable: text(file.unavailable) || text(fingerprint.unavailable),
        unavailableReason: text(file.reason) || text(fingerprint.reason),
        deleted: file.deleted === true,
        memory: file.memory === true,
        dirWorldWritable: file.dirWorldWritable === true,
    };
}

function normalizeStop(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
        requestedAt: raw.requestedAt ?? null,
        requestedBy: text(raw.requestedBy),
        // The instance the request named; empty for a request of an earlier version.
        instance: text(object(raw.target).instance),
        outcome: text(raw.outcome),
        outcomeAt: raw.outcomeAt ?? null,
        // Set when the monitor settled an unknown outcome from what the stream showed (`new-instance`, `no-programs`,
        // `same-instance`); empty for an outcome the page recorded from Ploinky's answer.
        observed: text(raw.observed),
        // When the monitor stopped waiting for an outcome that never came.
        expiredAt: raw.expiredAt ?? null,
    };
}

function normalizeNote(raw) {
    if (typeof raw === 'string') return { at: null, by: '', text: raw };
    const note = object(raw);
    return { at: note.at ?? note.createdAt ?? null, by: text(note.by ?? note.author), text: text(note.text ?? note.note) };
}

export function normalizeFinding(raw) {
    const finding = object(raw);
    const facts = object(finding.facts);
    const program = object(finding.program);
    const cmd = object(program.cmd);
    const owner = object(finding.owner);
    return {
        id: text(finding.id),
        agent: text(finding.agent),
        rule: text(finding.rule),
        severity: text(finding.severity),
        status: text(finding.status),
        title: text(finding.title),
        facts: {
            episodeId: text(facts.episodeId),
            behavior: finding.rule === 'behavior-anomaly' ? facts : null,
            which: text(facts.which), reason: text(facts.reason),
            metric: text(facts.metric), value: number(facts.value), threshold: number(facts.threshold), unit: text(facts.unit),
            sustainSeconds: number(facts.sustainSeconds), observedSeconds: number(facts.observedSeconds), partial: facts.partial === true,
            names: list(facts.names).slice(0, 2).map(text).filter(Boolean),
            reasons: list(facts.reasons).filter((reason) => typeof reason === 'string'),
            path: text(facts.path),
            sha256: text(facts.sha256),
            comparisons: list(facts.comparisons).slice(0, 2).map((item) => ({
                name: text(item?.name), knownPath: text(item?.knownPath), knownSha256: text(item?.knownSha256),
            })),
        },
        count: number(finding.count) ?? 1,
        firstAt: finding.firstAt ?? null,
        lastAt: finding.lastAt ?? null,
        program: {
            pid: number(program.pid),
            name: text(program.name),
            uid: text(program.uid),
            origin: text(program.origin),
            nested: program.nested === true,
            cmd: { text: text(cmd.text), rawLength: number(cmd.rawLength), args: number(cmd.args), truncated: cmd.truncated === true },
            exe: fileFacts(program.exe),
            script: fileFacts(program.script),
        },
        owner: {
            kind: text(owner.kind),
            agent: text(owner.agent),
            // The identity values go to Ploinky exactly as the stream published them (strings); anything else is
            // dropped here, so the stop button fails closed instead of sending a converted value.
            container: typeof owner.container === 'string' ? owner.container : '',
            instance: typeof owner.instance === 'string' ? owner.instance : '',
            enableGeneration: typeof owner.enableGeneration === 'string' ? owner.enableGeneration : '',
            imageRef: text(owner.imageRef),
            canary: owner.canary === true,
        },
        // The other commands seen since the finding was last closed (R3, R4, R10).
        commands: list(finding.commands).slice(0, 10).map((entry) => ({ text: text(entry?.text), partial: entry?.partial === true, firstAt: entry?.firstAt ?? null, lastAt: entry?.lastAt ?? null })),
        moreCommands: finding.moreCommands === true,
        // Shown generically (see describeFacts in the model): the tools decide their shape.
        scan: finding.scan ?? null,
        ai: finding.ai ?? null,
        // Whether `learn` would be accepted, as the monitor decides it (lib/learn.mjs); the page never decides it itself.
        learn: {
            eligible: object(finding.learn).eligible === true,
            reason: text(object(finding.learn).reason),
            suggestable: object(finding.learn).suggestable === true,
            scanClean: object(finding.learn).scanClean === true,
            relatedHigh: object(finding.learn).relatedHigh === true,
        },
        notes: list(finding.notes).map(normalizeNote),
        stop: normalizeStop(finding.stop),
    };
}

export function normalizeFindings(payload) {
    return pickList(payload, 'findings', 'items').map(normalizeFinding).filter((finding) => finding.id);
}

export function normalizeAgent(raw, now = Date.now()) {
    const agent = object(raw);
    const monitoring = object(agent.monitoring);
    const learning = object(agent.learning);
    const enabled = typeof agent.monitoring === 'boolean' ? agent.monitoring : (monitoring.enabled ?? agent.enabled);
    return {
        agent: text(agent.agent ?? agent.ref),
        // Ploinky's own row has no switch: the tool marks it `kind: 'ploinky'` or the reference is `ploinky`.
        isPloinky: agent.kind === 'ploinky' || text(agent.agent ?? agent.ref) === 'ploinky',
        monitoringEnabled: enabled !== false,
        offSince: monitoring.offSince ?? monitoring.since ?? agent.offSince ?? agent.monitoringChangedAt ?? null,
        offBy: text(monitoring.offBy ?? monitoring.by ?? agent.offBy ?? agent.monitoringChangedBy),
        mode: MODES.includes(agent.mode) ? agent.mode : (text(agent.mode) || 'strict'),
        exceptions: list(agent.exceptions).map(text).filter(Boolean),
        r6Disabled: agent.r6Enabled === false,
        learning: learningOf(agent, learning, now),
        knownPrograms: number(agent.knownPrograms ?? agent.knownProgramCount) ?? 0,
        lastSeenAt: agent.lastSeenAt ?? agent.lastSeen ?? null,
        scanPrivateHome: agent.scanPrivateHome === true,
    };
}

// The tool may name the state itself; else it is "learning" while `learningUntil` lies in the future.
function learningOf(agent, learning, now) {
    const until = learning.until ?? agent.learningUntil ?? null;
    const state = text(learning.state ?? agent.learningState);
    if (state) return { state, until };
    const end = until === null ? NaN : new Date(until).getTime();
    return Number.isFinite(end) ? { state: end > now ? 'learning' : 'learned', until } : { state: '', until: null };
}

export function normalizeAgents(payload, now = Date.now()) {
    return pickList(payload, 'agents', 'items').map((agent) => normalizeAgent(agent, now)).filter((agent) => agent.agent);
}

export function normalizeProgram(raw) {
    const program = object(raw);
    const exe = object(program.exe);
    const script = object(program.script);
    return {
        key: text(program.key ?? program.id),
        name: text(program.name),
        exePath: text(program.exePath ?? exe.path),
        exeSha256: text(program.exeSha256 ?? exe.sha256),
        scriptPath: text(program.scriptPath ?? script.path),
        scriptSha256: text(program.scriptSha256 ?? script.sha256),
        firstSeenAt: program.firstSeenAt ?? program.firstSeen ?? null,
        lastSeenAt: program.lastSeenAt ?? program.lastSeen ?? null,
    };
}

export function normalizePrograms(payload) {
    return pickList(payload, 'programs', 'items').map(normalizeProgram).filter((program) => program.key);
}

// The number of known programs of the agent, as the monitor counts them (not the length of the page it sent).
export function programsTotal(payload) {
    const total = object(payload).total;
    return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

// The open findings by severity as non-negative integers; a value that is not one is 0, so the indicator never shows it.
export function normalizeOpenFindings(raw) {
    const counts = object(raw);
    const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0);
    return { high: count(counts.high), medium: count(counts.medium), low: count(counts.low) };
}

// `status_get` answers one object under `status` (or at the top level).
export function normalizeStatus(payload) {
    const body = object(payload);
    const status = object(body.status && typeof body.status === 'object' ? body.status : body);
    const stream = object(status.stream);
    const coverage = object(status.coverage);
    const storage = object(status.storage);
    const deployment = object(status.deployment);
    const scanner = object(status.scanner);
    const knowsStream = typeof stream.connected === 'boolean' || number(stream.ageMs) !== null || (stream.lastRecordAt ?? null) !== null;
    return {
        // False when the answer says nothing about the process stream: the page cannot call that healthy.
        knowsStream,
        stream: {
            connected: typeof stream.connected === 'boolean' ? stream.connected : null,
            ageMs: number(stream.ageMs),
            lastRecordAt: stream.lastRecordAt ?? null,
            serverNow: number(status.now ?? stream.now),
        },
        // `gaps` holds the gaps of the last 24 hours (the monitor's status answer), not all 13 months.
        coverage: { degraded: coverage.degraded === true, gaps: list(coverage.gaps).map((gap) => ({
            from: object(gap).from ?? null, to: object(gap).to ?? null, reason: text(object(gap).reason), scope: text(object(gap).scope),
        })) },
        // Scopes whose files are not fingerprinted or scanned (the Router's `file coverage blocked` gaps).
        fileCoverage: { blocked: object(status.fileCoverage).blocked === true, blockers: list(object(status.fileCoverage).blockers).map((blocker) => ({
            scope: text(object(blocker).scope), detail: text(object(blocker).detail), since: object(blocker).since ?? null,
        })) },
        storage: { nearlyFull: storage.nearlyFull === true || storage.degraded === true, usedBytes: number(storage.usedBytes), limitBytes: number(storage.limitBytes) },
        deployment: { supported: deployment.supported === false ? false : true, reason: text(deployment.reason) },
        ruleSetVersion: text(status.ruleSetVersion),
        // `state`: ok, unavailable (no scanner or no rules on this image), not-running, or unknown (nothing reported yet).
        scanner: {
            state: text(scanner.state), reason: text(scanner.reason),
            // The scanner's own account of files it could not scan (queue full, busy, ...).
            coverage: { degraded: object(scanner.coverage).degraded === true, reasons: list(object(scanner.coverage).reasons).map(text).filter(Boolean) },
        },
        // Open findings by severity, for the alert indicator: counts only (anything else is 0).
        openFindings: normalizeOpenFindings(status.openFindings),
        banners: list(status.banners).map((banner) => ({ code: text(object(banner).code) })),
        ai: { state: text(object(status.ai).state), model: text(object(status.ai).model), dropped: number(object(status.ai).dropped) ?? 0 },
        behavior: { warning: text(object(status.behavior).warning) },
    };
}

const RETENTION_LABELS = Object.freeze({
    recordsDays: 'Start and exit records (days)',
    countersDays: 'Hourly counters (days)',
    evidenceDays: 'Evidence copies (days)',
    gapsDays: 'Coverage gaps (days)',
    findingsDays: 'Findings and scan results (days)',
    auditDays: 'Audit trail (days)',
});

// Settings as the page edits them. `models` is the list the tool loaded when it answered.
export function normalizeSettings(payload) {
    const body = object(payload);
    const settings = object(body.settings && typeof body.settings === 'object' ? body.settings : body);
    const ai = object(settings.ai);
    const retention = object(settings.retention);
    return {
        aiRobotId: text(ai.robotId ?? settings.aiRobotId),
        aiCodingAgent: text(ai.codingAgent ?? settings.aiCodingAgent),
        aiModel: text(ai.model ?? settings.aiModel),
        aiDailyBudget: number(ai.dailyBudget ?? settings.aiDailyBudget),
        learningWindowHours: number(settings.learningWindowHours ?? object(settings.learning).windowHours),
        retention: Object.fromEntries(Object.entries(retention).filter(([, value]) => number(value) !== null)),
        resourceAlerts: settings.resourceAlerts && typeof settings.resourceAlerts === 'object' ? settings.resourceAlerts : null,
        resourceCoverage: object(body.resourceCoverage),
        knownBad: list(settings.knownBad).map(text).filter(Boolean),
    };
}

// Discovery is separate from settings so an unavailable robot never blocks the form.
export function normalizeAiCatalog(payload) {
    const body = object(payload);
    return {
        robots: list(body.robots).map((entry) => {
            const robot = object(entry);
            return { id: text(robot.id), name: text(robot.name), codingAgents: list(robot.codingAgents).filter((agent) => agent === 'claude' || agent === 'pi') };
        }).filter((robot) => robot.id),
        models: list(body.models).map((entry) => {
            const model = object(entry);
            return { id: text(model.id), label: text(model.label) };
        }).filter((model) => model.id),
        unavailable: text(body.unavailable),
    };
}

export function retentionLabel(key) {
    return RETENTION_LABELS[key] || key;
}

// The patch `settings_update` receives: the fields the page edits. The monitor refuses a field it does not know, so
// `privateHomeScan` (per-agent private-home scanning, which the monitor stores per agent, not among its settings) is
// sent only when an agent's choice changed. Where that value is really accepted is a contract request.
export function settingsPatch(settings, privateHomeChanges = {}, original = null) {
    const changed = (key) => !original || JSON.stringify(settings[key]) !== JSON.stringify(original[key]);
    const retention = Object.fromEntries(Object.entries(settings.retention).filter(([key, value]) => !original || value !== original.retention[key]));
    const resourceAlerts = Object.fromEntries(Object.entries(settings.resourceAlerts || {}).map(([key, value]) => [key,
        Object.fromEntries(Object.entries(value).filter(([leaf, entry]) => !original || entry !== original.resourceAlerts?.[key]?.[leaf])),
    ]).filter(([, value]) => Object.keys(value).length));
    return {
        // An empty string means the AI is off: Ploinky's AgentServer builds only single explicit types, so the tool's schema has no null.
        ...(['aiRobotId', 'aiCodingAgent', 'aiModel'].some(changed) ? { ai: { robotId: settings.aiRobotId || '', codingAgent: settings.aiCodingAgent || '', model: settings.aiModel || '' } } : {}),
        ...(changed('learningWindowHours') ? { learningWindowHours: settings.learningWindowHours } : {}),
        ...(!original || Object.keys(retention).length ? { retention } : {}),
        ...(Object.keys(resourceAlerts).length ? { resourceAlerts } : {}),
        ...(changed('knownBad') ? { knownBad: settings.knownBad } : {}),
        ...(Object.keys(privateHomeChanges).length ? { privateHomeScan: privateHomeChanges } : {}),
    };
}

export function policySaveMessage(policy, success) {
    return policy?.state === 'sent' ? success : 'Configuration saved, but Router policy is not acknowledged yet. Check monitor status and try again.';
}
