// Pure rules of the Security Monitor page: who gets a stop button, what the health banner says, how agent text is
// made safe to show, how settings are validated. Nothing here touches the DOM, the clock or the network.

import { STOP_OUTCOMES, text } from './security-monitor-contract.js';

export const STREAM_STALE_AFTER_MS = 15_000;
export const STORAGE_FULL_RATIO = 0.9;

// The browser projection only decides whether the account-menu entry shows, with Explorer's own meaning of an
// administrator (services/auth/adminUser.js: the admin role, the user name `admin` or the id `local:admin`), minus
// anyone with the guest role. The Router and the agent decide access: they require the admin role and refuse a
// guest, with no username shortcut. A user shown the entry without the role gets "access denied" from the tools.
export function isAdminProjection(user) {
    if (!user || typeof user !== 'object' || Array.isArray(user)) return false;
    const roles = Array.isArray(user.roles) ? user.roles.map((role) => String(role || '').trim().toLowerCase()) : [];
    if (roles.includes('guest')) return false;
    const username = String(user.username || '').trim().toLowerCase();
    const id = String(user.id || user.userId || '').trim().toLowerCase();
    return roles.includes('admin') || username === 'admin' || id === 'local:admin';
}

// Agent text is shown as text only. Control characters and the characters that reorder or hide text are shown as
// their code points, so a program name cannot masquerade as another one on screen.
const UNSAFE_CHARACTERS = new RegExp('[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u2028-\\u202E\\u2060-\\u2069\\uFEFF]', 'gu');

export function displaySafe(value, maxLength = 8_192) {
    let result = typeof value === 'string' ? value : (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');
    let clipped = false;
    if (result.length > maxLength) {
        result = result.slice(0, maxLength);
        clipped = true;
    }
    result = result.replace(UNSAFE_CHARACTERS, (character) => `<U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
    return clipped ? `${result} …` : result;
}

// R7 uses the observations saved at detection. The normal list can change afterwards.
export function programNameAlert(finding) {
    if (finding.rule !== 'R7') return null;
    const { facts, program } = finding;
    const outside = facts.reasons.includes('system-name-outside-system-directory');
    const moved = facts.reasons.includes('known-name-other-path');
    const changed = facts.reasons.includes('known-name-other-fingerprint');
    const labels = [];
    const reasons = [];
    const evidence = [];
    if (outside) {
        labels.push('System command outside standard folders');
        reasons.push('The program used a system command name but ran outside the standard system folders. This can happen with a bundled interpreter or virtual environment.');
    }
    if (moved) {
        labels.push('Known program name at a different path');
        reasons.push('This agent had seen the same program name before, but none of its recorded executable paths matched this one.');
    }
    if (changed) {
        labels.push('Known program name with a different SHA-256');
        reasons.push('The executable’s SHA-256 differed from all fingerprints recorded for this name on this agent.');
    }
    if (!reasons.length) reasons.push('R7 checks program names against system folders and previously observed paths and fingerprints. The exact reason was not recorded.');
    const names = facts.names.length ? facts.names.join(', ') : program.name;
    if (names) evidence.push(['Program name', names]);
    if (outside || moved) {
        const path = facts.path || program.exe.path;
        evidence.push(['Observed path', path || (program.exe.pathWithheld ? 'Withheld by Ploinky' : 'Unavailable'), { id: Boolean(path) }]);
    }
    if (changed) evidence.push(['Observed SHA-256', facts.sha256 || program.exe.sha256, { id: true }]);
    for (const sample of facts.comparisons) {
        if (moved && sample.knownPath) evidence.push([`Earlier path for ${sample.name}`, sample.knownPath, { id: true }]);
        if (changed && sample.knownSha256) evidence.push([`Earlier SHA-256 for ${sample.name}`, sample.knownSha256, { id: true }]);
    }
    return { title: labels.join(' · ') || finding.title, explanation: reasons.join(' '), evidence };
}

export function formatTime(value) {
    if (value === null || value === undefined || value === '') return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : `${date.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

export function formatBytes(value) {
    if (!Number.isFinite(value)) return '—';
    const units = ['B', 'KiB', 'MiB', 'GiB'];
    let scaled = value;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) { scaled /= 1024; unit += 1; }
    return `${unit === 0 ? scaled : scaled.toFixed(1)} ${units[unit]}`;
}

// A generic, depth-limited view of an object the page has no fixed layout for (scan results, AI opinion). It returns [label, text] pairs of primitive values only: nested objects flatten into dotted labels and
// lists of primitives join with commas. No value is ever turned into markup.
export function describeFacts(value, { maxEntries = 40, maxDepth = 3 } = {}) {
    const facts = [];
    const walk = (current, prefix, depth) => {
        if (facts.length >= maxEntries || current === null || current === undefined) return;
        if (Array.isArray(current)) {
            if (current.every((item) => item === null || typeof item !== 'object')) {
                facts.push([prefix, current.map((item) => displaySafe(item === null ? '' : String(item), 512)).join(', ')]);
            } else {
                current.slice(0, 20).forEach((item, index) => walk(item, `${prefix}[${index + 1}]`, depth + 1));
            }
            return;
        }
        if (typeof current === 'object') {
            if (depth >= maxDepth) return;
            for (const [key, inner] of Object.entries(current)) walk(inner, prefix ? `${prefix}.${key}` : key, depth + 1);
            return;
        }
        facts.push([prefix, displaySafe(String(current), 2_048)]);
    };
    walk(value, '', 0);
    return facts;
}

// A finding's `scan` as the scanner stores it: { state, which, sha256, rulesVersion, scannedAt, bytes, matches[], evidence }.
// Returned as [label, text] pairs of plain text (matched rule names, authors and licences are text from the rule package).
const SCAN_STATES = Object.freeze({
    clean: 'Scanned: no rule matched',
    matched: 'Scanned: a rule matched',
    'not-scanned': 'Not scanned',
    refused: 'The file could not be read for scanning',
    unavailable: 'Scan unavailable',
});
const EVIDENCE_STATES = Object.freeze({
    stored: 'A copy of the file is kept',
    'storage-full': 'No copy kept: the evidence storage is full',
    'not-kept': 'No copy kept',
    deleted: 'The copy was deleted',
    expired: 'The copy expired and was removed',
});

export function scanFacts(scan) {
    if (!scan || typeof scan !== 'object' || Array.isArray(scan)) return [];
    const facts = [];
    const state = text(scan.state);
    facts.push(['Result', SCAN_STATES[state] || displaySafe(state, 64) || '—']);
    if (scan.which) facts.push(['File', scan.which === 'script' ? 'Script' : 'Executable']);
    if (scan.sha256) facts.push(['SHA-256', displaySafe(scan.sha256, 128)]);
    if (scan.rulesVersion) facts.push(['Rule set', displaySafe(scan.rulesVersion, 128)]);
    if (scan.scannedAt) facts.push(['Scanned', formatTime(scan.scannedAt)]);
    if (Number.isFinite(scan.bytes)) facts.push(['Size', formatBytes(scan.bytes)]);
    if (scan.reason) facts.push(['Reason', displaySafe(scan.reason, 300)]);
    const matches = Array.isArray(scan.matches) ? scan.matches : [];
    matches.slice(0, 20).forEach((match, index) => {
        const entry = match && typeof match === 'object' ? match : {};
        const name = [displaySafe(entry.namespace, 80), displaySafe(entry.rule, 200)].filter(Boolean).join(' / ') || '—';
        const credit = [entry.author ? `author ${displaySafe(entry.author, 120)}` : '', entry.license || entry.ruleLicense ? `licence ${displaySafe(entry.license || entry.ruleLicense, 80)}` : '', entry.set ? `set ${displaySafe(entry.set, 80)}` : ''].filter(Boolean).join(', ');
        facts.push([`Matched rule ${index + 1}`, credit ? `${name} (${credit})` : name]);
    });
    if (matches.length > 20 || (Number.isFinite(scan.matchCount) && scan.matchCount > matches.length)) {
        facts.push(['More rules', `${(Number.isFinite(scan.matchCount) ? scan.matchCount : matches.length) - Math.min(matches.length, 20)} more matched.`]);
    }
    const evidence = scan.evidence && typeof scan.evidence === 'object' ? scan.evidence : null;
    if (evidence) {
        facts.push(['Evidence copy', EVIDENCE_STATES[text(evidence.state)] || displaySafe(evidence.state, 64) || '—']);
        if (Number.isFinite(evidence.bytes)) facts.push(['Copy size', formatBytes(evidence.bytes)]);
        if (evidence.note) facts.push(['Copy note', displaySafe(evidence.note, 300)]);
    }
    return facts;
}

// The agent name is the part after the repository: the repository's name can differ between deployments.
const QUALIFIED_AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function parseAgentRef(value) {
    const ref = text(value).trim().replace(/^agent:/i, '');
    if (!QUALIFIED_AGENT.test(ref)) return null;
    const [repo, name] = ref.split('/');
    return { ref, repo, name };
}

const PROTECTED_AGENTS = Object.freeze({
    explorer: 'Disabling Explorer would take down this page and the whole workspace shell, so it has no stop button here. Use the Marketplace if it is really needed.',
    userpersistoagent: 'Disabling UserPersisto would end every sign-in, including the administrator\'s, so it has no stop button here. Use the Marketplace if it is really needed.',
    securitymonitoragent: 'The Security Monitor never holds stop power over itself: disabling it would end monitoring, so it has no stop button here. Use the Marketplace if it is really needed.',
});

export const NO_BUTTON_REASONS = Object.freeze({
    ploinky: 'These programs belong to Ploinky itself, not to an agent, so there is no agent to disable.',
    unknownOwner: 'Ploinky could not tell which agent owns this program, so there is nothing safe to disable.',
    canary: 'This program runs in a canary container. Ploinky\'s disable action does not select canary records, so there is no stop button.',
    noIdentity: 'This finding does not name the agent instance it was about, so the page cannot protect a newer instance from being disabled. Use the Marketplace.',
});

// The value is sent as published: it only has to be a non-blank string.
function stopIdentityValue(value) {
    return typeof value === 'string' && value.trim() ? value : null;
}

// Whether a finding gets a stop button, and the exact request when it does. Fail closed: every doubt is a reason.
export function stopEligibility(finding) {
    if (finding?.rule === 'behavior-anomaly') return { allowed: false, reason: 'A behavior episode summarizes an agent, not an individual process. Open a related finding to investigate it.' };
    const owner = finding?.owner || {};
    const kind = text(owner.kind);
    if (kind === 'ploinky' || text(finding?.agent) === 'ploinky') return { allowed: false, reason: NO_BUTTON_REASONS.ploinky };
    if (kind !== 'agent') return { allowed: false, reason: NO_BUTTON_REASONS.unknownOwner };
    // `agentRef` is `owner.agent` exactly as published; without it there is no button.
    const published = owner.agent;
    const parsed = parseAgentRef(published);
    // `agentRef` is sent exactly as published: a reference that needed normalising is not trusted.
    if (!parsed || parsed.ref !== published) return { allowed: false, reason: NO_BUTTON_REASONS.unknownOwner };
    const protectedReason = PROTECTED_AGENTS[parsed.name.toLowerCase()];
    if (protectedReason) return { allowed: false, reason: protectedReason };
    if (owner.canary === true) return { allowed: false, reason: NO_BUTTON_REASONS.canary };
    const instance = stopIdentityValue(owner.container);
    const expectedInstanceId = stopIdentityValue(owner.instance);
    const expectedEnableGeneration = stopIdentityValue(owner.enableGeneration);
    if (!instance || !expectedInstanceId || !expectedEnableGeneration) return { allowed: false, reason: NO_BUTTON_REASONS.noIdentity };
    return {
        allowed: true,
        reason: null,
        body: { action: 'disable_agent', agentRef: published, instance, expectedInstanceId, expectedEnableGeneration },
    };
}

export const STOP_MESSAGES = Object.freeze({
    disabled: 'Agent disabled. It stays down until an administrator enables it again in the Marketplace.',
    instanceGone: 'The agent instance this finding was about is no longer running, so nothing was disabled. Check the current state in the Marketplace.',
    staleTarget: 'This finding is about an earlier instance of the agent. A different instance is running now and was left running. Review the current instance in the Marketplace and disable it there if you mean to.',
    refused: 'Ploinky refused to disable the agent.',
    noAnswer: 'No answer came back from Ploinky, so the agent may or may not be disabled. Check its state in the Marketplace before pressing again.',
    notSent: 'The request was not sent: the page could not get Marketplace authorisation. Sign in again and retry.',
    auditFailed: 'The stop request could not be recorded in the monitor\'s audit trail, so nothing was sent to Ploinky.',
    unrecorded: 'The result could not be written to the audit trail, so the entry stays "outcome unknown". The result shown here is what Ploinky answered.',
    ignored: 'The result was audited but did not change the current stop state. Refresh the finding to see the latest state.',
});

export function stopOutcomeMessage(outcome, code = '') {
    switch (outcome) {
        case STOP_OUTCOMES.disabled: return STOP_MESSAGES.disabled;
        case STOP_OUTCOMES.staleTarget: return STOP_MESSAGES.staleTarget;
        case STOP_OUTCOMES.instanceGone: return STOP_MESSAGES.instanceGone;
        case STOP_OUTCOMES.refused: return code ? `${STOP_MESSAGES.refused} (${displaySafe(code, 64)})` : STOP_MESSAGES.refused;
        case STOP_OUTCOMES.noAnswer: return STOP_MESSAGES.noAnswer;
        case STOP_OUTCOMES.notSent: return STOP_MESSAGES.notSent;
        default: return outcome ? `Recorded outcome: ${displaySafe(outcome, 64)}.` : '';
    }
}

// What a finding's own `stop` record says, so the state survives a reload.
export function stopState(finding) {
    const stop = finding?.stop;
    if (!stop || !stop.requestedAt) return { state: 'none' };
    if (!stop.outcome) return { state: 'unknown' };
    return { state: stop.outcome === STOP_OUTCOMES.disabled ? 'disabled' : 'recorded', outcome: stop.outcome };
}

// A failed tool call as the page shows it. Explorer throws the tool's own `error` (the code) as the message; the tool's
// `message` says what was wrong. The answer arrives as `data` or, for an error result, as the JSON text of the message.
export function toolFailure(error) {
    let body = error?.data && typeof error.data === 'object' && error.data.ok === false ? error.data : null;
    if (!body) {
        try {
            const parsed = JSON.parse(String(error?.message || ''));
            body = parsed && typeof parsed === 'object' && parsed.ok === false ? parsed : null;
        } catch { body = null; }
    }
    const code = text(body?.error);
    return { code, message: text(body?.message) || code || String(error?.message || '') };
}

// The Marketplace refuses with `{ ok: false, error: <code>, message }`: read `error`, fall back to `code`, and
// tolerate `error.code` too.
export function errorCodeOf(data) {
    if (!data || typeof data !== 'object') return '';
    if (typeof data.error === 'string') return data.error;
    if (typeof data.code === 'string') return data.code;
    if (data.error && typeof data.error === 'object' && typeof data.error.code === 'string') return data.error.code;
    return '';
}

// Health banner: a pure function of the last status answer, the time of that answer and now.
export function streamAgeMs(status, now, fetchedAt) {
    const stream = status?.stream || {};
    const sinceFetch = Math.max(0, now - fetchedAt);
    if (Number.isFinite(stream.ageMs)) return stream.ageMs + sinceFetch;
    const last = stream.lastRecordAt === null || stream.lastRecordAt === undefined ? NaN : new Date(stream.lastRecordAt).getTime();
    if (!Number.isFinite(last)) return null;
    // Server time keeps a skewed browser clock out of the age when the tool reports it.
    const reference = Number.isFinite(stream.serverNow) ? stream.serverNow + sinceFetch : now;
    return Math.max(0, reference - last);
}

// The monitor lists gaps newest first, but the page does not depend on the order: the latest gap is the one that ends last.
function latestGap(gaps) {
    const endOf = (gap) => {
        const time = new Date(gap.to ?? gap.from ?? NaN).getTime();
        return Number.isFinite(time) ? time : -Infinity;
    };
    return gaps.reduce((best, gap) => (best === undefined || endOf(gap) > endOf(best) ? gap : best), undefined);
}

export function healthConditions(status, { now, fetchedAt, fetchError = null } = {}) {
    const conditions = [];
    if (fetchError) {
        conditions.push({ id: 'unreachable', level: 'error', text: `The Security Monitor did not answer: ${displaySafe(fetchError, 300)}. What is shown below may be out of date.` });
    }
    if (!status) return conditions;
    if (status.behavior?.warning) conditions.push({ id: 'behavior', level: 'warn', text: `Behavior observation: ${displaySafe(status.behavior.warning, 300)}` });
    if (status.banners?.some((banner) => banner.code === 'policy-not-applied')) {
        conditions.push({ id: 'policy-not-applied', level: 'error', text: 'The monitoring switch list in force was not set by the monitor: agents may be watched or unwatched against your settings until Ploinky’s Router restarts.' });
    }
    if (status.banners?.some((banner) => banner.code === 'late-answers-dropped')) {
        conditions.push({ id: 'late-answers-dropped', level: 'warn', text: 'Coverage is degraded: some late fingerprint answers were not judged because too many programs waited for one.' });
    }
    if (status.knowsStream === false) {
        conditions.push({ id: 'status', level: 'warn', text: 'The monitor\'s status answer says nothing about the process stream, so the health of monitoring cannot be judged.' });
    }
    if (status.deployment && status.deployment.supported === false) {
        const reason = displaySafe(status.deployment.reason, 300);
        conditions.push({ id: 'deployment', level: 'error', text: `Not available on this deployment type${reason ? `: ${reason}` : '.'} Nothing is being monitored.` });
    }
    const age = streamAgeMs(status, now, fetchedAt);
    if (status.stream?.connected === false) {
        conditions.push({ id: 'stream', level: 'error', text: 'The monitor is not connected to Ploinky\'s process stream. Programs are not being seen.' });
    } else if (age !== null && age > STREAM_STALE_AFTER_MS) {
        conditions.push({ id: 'stream', level: 'error', text: `The process stream is stale: the last record arrived ${Math.round(age / 1000)} seconds ago.` });
    }
    const gaps = status.coverage?.gaps || [];
    if (status.coverage?.degraded || gaps.length) {
        const latest = latestGap(gaps);
        const from = formatTime(latest?.from);
        const to = formatTime(latest?.to);
        const interval = from === to ? `at ${from}` : `from ${from} to ${to}`;
        const reason = latest?.reason ? ` (${displaySafe(latest.reason, 64)})` : '';
        const gap = latest ? `Latest coverage gap ${interval}${reason}.` : 'Coverage gap.';
        conditions.push({ id: 'coverage', level: 'warn', text: `${gap} Some program activity may be missing.` });
    }
    if (status.scanner?.coverage?.degraded === true || status.banners?.some((banner) => banner.code === 'scan-coverage-degraded')) {
        const reasons = (status.scanner?.coverage?.reasons || []).map((reason) => displaySafe(reason, 64)).filter(Boolean);
        conditions.push({ id: 'scan-coverage-degraded', level: 'warn', text: `Scan coverage is degraded: some files were not scanned${reasons.length ? ` (${reasons.join(', ')})` : ''}. The findings about those files say so.` });
    }
    // The Router says files of a scope are not fingerprinted or scanned (plain text; the monitor's own banner has the same words).
    for (const blocker of Array.isArray(status.fileCoverage?.blockers) ? status.fileCoverage.blockers : []) {
        conditions.push({ id: 'file-coverage-blocked', level: 'warn', text: `Agent files are not fingerprinted or scanned: ${displaySafe(blocker?.scope, 120)} (${displaySafe(blocker?.detail, 80)}). Recreating that agent with \`ploinky restart <agent>\` restores coverage.` });
    }
    const dropped = Number(status.ai?.dropped);
    if (Number.isFinite(dropped) && dropped > 0) {
        conditions.push({ id: 'ai-queue', level: 'warn', text: `${dropped} AI opinion request${dropped === 1 ? ' was' : 's were'} skipped because too many were waiting. Those findings keep their severity; ask for an opinion by hand if you need one.` });
    }
    const scannerState = text(status.scanner?.state);
    if (scannerState === 'unavailable') {
        const reason = displaySafe(status.scanner.reason, 200);
        conditions.push({ id: 'scanner', level: 'warn', text: `The file scanner is not available on this image, so files are fingerprinted but not scanned.${reason ? ` ${reason}` : ''}` });
    } else if (scannerState === 'not-running') {
        conditions.push({ id: 'scanner', level: 'warn', text: 'The file scanner has stopped reporting. Files are not being scanned.' });
    }
    const storage = status.storage || {};
    const ratio = Number.isFinite(storage.usedBytes) && Number.isFinite(storage.limitBytes) && storage.limitBytes > 0 ? storage.usedBytes / storage.limitBytes : 0;
    if (storage.nearlyFull || ratio >= STORAGE_FULL_RATIO) {
        conditions.push({ id: 'storage', level: 'error', text: 'Monitor storage is nearly full: start and exit records are no longer stored. Findings are still kept.' });
    }
    return conditions;
}

// Settings validation. Each returns { ok, value } or { ok: false, message }.
const SHA256 = /^[0-9a-f]{64}$/i;

export function splitLines(value) {
    return String(value || '').split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
}

export function parseFingerprints(value) {
    const entries = [...new Set(splitLines(value).map((entry) => entry.toLowerCase()))];
    const bad = entries.find((entry) => !SHA256.test(entry));
    if (bad) return { ok: false, message: `"${displaySafe(bad, 80)}" is not a SHA-256 fingerprint (64 hexadecimal characters).` };
    return { ok: true, value: entries };
}

// The monitor refuses a retention period above 3650 days (lib/settings.mjs).
export const RETENTION_MAX_DAYS = 3650;

export function parsePositiveInteger(value, label, { min = 1, max = 36_500 } = {}) {
    const trimmed = String(value ?? '').trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isInteger(parsed) || parsed < min || parsed > max) {
        return { ok: false, message: `${label} must be a whole number from ${min} to ${max}.` };
    }
    return { ok: true, value: parsed };
}

export const SEVERITY_ORDER = Object.freeze({ high: 0, medium: 1, low: 2 });

export const SUGGESTABLE_RULES = Object.freeze(['new-program', 'ploinky-new-program']);

// A stored AI answer that rates a never-seen-program finding low risk (DS004 "AI second opinion").
// Replaced scripts and changed programs (`program-changed`, `code-script-low`) are never labelled benign or suggested.
export function hasLowAiOpinion(finding) {
    const ai = finding?.ai;
    return SUGGESTABLE_RULES.includes(finding?.rule)
        && Boolean(ai) && typeof ai === 'object' && ai.status === 'ok' && ai.risk === 'low' && finding.severity !== 'high';
}

// Labels the finding and orders it after the others of its severity when no High finding exists for the program;
// it never hides a finding or changes its status.
export function isLikelyBenign(finding) {
    return hasLowAiOpinion(finding) && finding.learn?.relatedHigh !== true;
}

// An open never-seen-program finding the monitor would let an administrator learn, with every fingerprinted file scanned
// clean by YARA, a likely-benign AI answer, and no High finding for the same program. Approving it is still the
// administrator's `learn` action, with the monitor's own checks.
export function isAiSuggestion(finding) {
    return finding?.status === 'open' && finding.learn?.eligible === true && finding.learn?.suggestable === true
        && finding.learn?.scanClean === true && isLikelyBenign(finding);
}

export function compareFindings(left, right) {
    const bySeverity = (SEVERITY_ORDER[left.severity] ?? 3) - (SEVERITY_ORDER[right.severity] ?? 3);
    if (bySeverity) return bySeverity;
    const byOpinion = Number(isLikelyBenign(left)) - Number(isLikelyBenign(right));
    if (byOpinion) return byOpinion;
    return (new Date(right.lastAt).getTime() || 0) - (new Date(left.lastAt).getTime() || 0);
}

export function isScanCoverageFinding({ rule, facts }) {
    return ['scan-refused', 'scan-unavailable', 'scan-private-location'].includes(rule)
        || (rule === 'program-unverifiable' && facts.reason === 'known-path-fingerprint-unavailable');
}

function isUnverifiedMount(file) {
    return file.unavailable === 'restricted' && file.unavailableReason === 'mount origin could not be verified' && !file.sha256;
}

// Use the original evidence. The latest scan on a repeated finding can concern a different attempt.
function mountFailure(finding) {
    const { severity, agent, rule, program, facts } = finding;
    if (severity !== 'medium' || !agent.trim() || !isScanCoverageFinding(finding)) return false;
    if (rule === 'scan-refused') {
        return facts.reason === 'restricted' && ['exe', 'script'].includes(facts.which) && isUnverifiedMount(program[facts.which]);
    }
    if (rule !== 'program-unverifiable') return false;
    const missing = [program.exe, program.script].filter(file => file.unavailable);
    return missing.length > 0 && missing.every(isUnverifiedMount);
}

// Within a single status page, group first observations spanning at most one Router proof wait.
// A repeat updates lastAt and count but cannot pull a later incident into an old one.
const MOUNT_WINDOW_MS = 120_000;

export function coverageGroups(findings) {
    const candidates = findings.filter(mountFailure).map(finding => ({
        finding, at: typeof finding.firstAt === 'string' ? Date.parse(finding.firstAt) : finding.firstAt,
    })).filter(item => Number.isFinite(item.at)).sort((a, b) => a.at - b.at);
    const groups = new Map();
    for (let i = 0; i < candidates.length;) {
        const start = candidates[i].at;
        const members = [];
        while (i < candidates.length && candidates[i].at <= start + MOUNT_WINDOW_MS) {
            members.push(candidates[i++].finding);
        }
        const agents = new Set(members.map(f => f.agent)).size;
        if (agents < 2) continue;
        const group = {
            key: String(start), agents, firstAt: start, members: [], expanded: false,
            count: members.reduce((sum, f) => sum + f.count, 0),
        };
        for (const member of members) groups.set(member.id, group);
    }
    // Keep the tool's order, including its ID tie-breaker when several sightings share the same time.
    for (const finding of findings) groups.get(finding.id)?.members.push(finding);
    return groups;
}

export function agentDisplayName(ref) {
    const value = text(ref);
    if (value === 'ploinky') return 'Ploinky (its own programs)';
    if (value === 'unknown') return 'Unknown owner';
    return displaySafe(value, 200) || '—';
}

export function learningText(learning) {
    if (!learning?.state) return '—';
    if (learning.state === 'learning') {
        const until = learning.until === null || learning.until === undefined ? NaN : new Date(learning.until).getTime();
        return Number.isFinite(until) ? `Learning until ${formatTime(until)}` : 'Learning';
    }
    return displaySafe(learning.state, 64);
}
