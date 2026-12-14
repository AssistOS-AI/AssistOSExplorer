import { createHash } from 'node:crypto';
import { DEFAULTS, DELIVERY_ID_PATTERN, LIMITS } from './constants.mjs';
import { clipText, isoDay, isoTime, oneLine, toMs } from './util.mjs';

// E-mail text is built from an allow-list of published finding fields only (plan 4.5, A6 [7b]). The command text and
// the paths below are already masked by the stream; nothing else of the finding (owner details, notes, AI text, scan
// results, environment) is read, so it cannot reach the e-mail whatever else the finding object holds.

const FIELD_MAX = { title: 200, agent: 120, rule: 60, name: 120, cmd: 500, path: 300, id: 128, reason: 160 };

const text = (value, max) => (typeof value === 'string' || typeof value === 'number' ? oneLine(value, max) : '');

export function publishedFields(finding) {
    const f = finding && typeof finding === 'object' ? finding : {};
    const program = f.program && typeof f.program === 'object' ? f.program : {};
    const cmd = program.cmd && typeof program.cmd === 'object' ? program.cmd : {};
    return {
        id: text(f.id, FIELD_MAX.id),
        agent: text(f.agent, FIELD_MAX.agent),
        rule: text(f.rule, FIELD_MAX.rule),
        severity: text(f.severity, 16),
        title: text(f.title, FIELD_MAX.title),
        count: Number.isFinite(Number(f.count)) ? Number(f.count) : null,
        firstAt: toMs(f.firstAt),
        lastAt: toMs(f.lastAt),
        name: text(program.name, FIELD_MAX.name),
        cmd: text(cmd.text, FIELD_MAX.cmd),
        cmdTruncated: cmd.truncated === true,
        exePath: text(program.exe?.path, FIELD_MAX.path),
        scriptPath: text(program.script?.path, FIELD_MAX.path),
        origin: text(program.origin, 40),
        ownerKind: text(f.owner?.kind, 40),
    };
}

const when = (ms) => (ms === null || ms === undefined ? 'unknown' : isoTime(ms));

export function buildAlert(finding, { held = false, holdMs = DEFAULTS.holdMs } = {}) {
    const p = publishedFields(finding);
    const subject = oneLine(`High finding on ${p.agent || 'unknown agent'}: ${p.title || p.rule || 'finding'}`, LIMITS.subject);
    const lines = [
        'Security Monitor: High finding',
        '',
        `Agent: ${p.agent || 'unknown'}`,
        `Finding: ${p.title || 'untitled'}`,
        `Rule: ${p.rule || 'unknown'}`,
        `Severity: ${p.severity || 'high'}`,
        `First seen: ${when(p.firstAt)}`,
        `Last seen: ${when(p.lastAt)}`,
    ];
    if (p.count !== null) lines.push(`Count: ${p.count}`);
    if (p.name) lines.push(`Program: ${p.name}`);
    if (p.cmd) lines.push(`Command (as published, secrets masked): ${p.cmd}${p.cmdTruncated ? ' [truncated]' : ''}`);
    if (p.exePath) lines.push(`Executable: ${p.exePath}`);
    if (p.scriptPath) lines.push(`Script: ${p.scriptPath}`);
    if (p.origin) lines.push(`Origin: ${p.origin}`);
    if (p.ownerKind) lines.push(`Owner: ${p.ownerKind}`);
    if (p.id) lines.push(`Finding id: ${p.id}`);
    lines.push('', 'Review it on the Security Monitor page.');
    if (held) lines.push('This finding was held until the daily summary because an earlier alert for the same agent went out.');
    lines.push(`Further High findings for this agent are held for ${Math.round(holdMs / 60000)} minutes after this alert; `
        + 'they stay on the page and are listed in the daily summary.');
    return { subject, body: clipText(lines.join('\n'), LIMITS.body) };
}

function findingLine(finding, mark) {
    const p = publishedFields(finding);
    const parts = [`- [${p.agent || 'unknown'}] ${p.title || p.rule || 'finding'}`];
    if (p.rule) parts.push(`rule ${p.rule}`);
    if (p.count !== null) parts.push(`count ${p.count}`);
    parts.push(`first ${when(p.firstAt)}`);
    if (p.name) parts.push(`program ${p.name}`);
    if (p.id) parts.push(`id ${p.id}`);
    const line = parts.join(', ');
    return oneLine(mark ? `${line} (${mark})` : line, 400);
}

const SEVERITY_ORDER = ['high', 'medium', 'low'];

function section(title, rows, cap, noun) {
    const lines = [`${title} (${rows.length})`];
    if (!rows.length) lines.push('  None.');
    for (const row of rows.slice(0, cap)) lines.push(`  ${row}`);
    if (rows.length > cap) lines.push(`  ... and ${rows.length - cap} more ${noun}; see the Security Monitor page.`);
    return lines;
}

// `marks` maps a finding id to a short note such as "e-mailed at once" or "held after an earlier alert".
export function buildSummary({ findings = [], offAgents = [], gaps = [], from, to, marks = new Map(), cap = DEFAULTS.summaryListCap,
    gapCap = DEFAULTS.summaryGapCap }) {
    const bySeverity = new Map(SEVERITY_ORDER.map((severity) => [severity, []]));
    for (const finding of findings) {
        const severity = SEVERITY_ORDER.includes(finding?.severity) ? finding.severity : 'low';
        bySeverity.get(severity).push(finding);
    }
    const lines = ['Security Monitor: daily summary', '', `Period: ${when(from)} to ${when(to)}`, ''];
    lines.push(`Findings (${findings.length})`);
    if (!findings.length) lines.push('  None.');
    let remaining = cap;
    let omitted = 0;
    for (const severity of SEVERITY_ORDER) {
        const rows = bySeverity.get(severity);
        if (!rows.length) continue;
        lines.push(`  ${severity[0].toUpperCase()}${severity.slice(1)} (${rows.length})`);
        for (const finding of rows) {
            if (remaining <= 0) { omitted += 1; continue; }
            remaining -= 1;
            lines.push(`  ${findingLine(finding, marks.get(finding?.id))}`);
        }
    }
    if (omitted) lines.push(`  ... and ${omitted} more findings; see the Security Monitor page.`);
    lines.push('');
    lines.push(...section('Monitoring switched off', offAgents.map((a) => oneLine(
        `- ${text(a.agent, FIELD_MAX.agent) || 'unknown'}${toMs(a.since) !== null ? `, off since ${when(toMs(a.since))}` : ''}`, 300)),
    cap, 'agents'));
    lines.push('');
    lines.push(...section('Coverage gaps', gaps.map((g) => oneLine(
        `- ${text(g.agent ?? g.scope, FIELD_MAX.agent) || 'all agents'}, ${when(toMs(g.from))} to ${when(toMs(g.to))}`
        + `${text(g.reason, FIELD_MAX.reason) ? `, ${text(g.reason, FIELD_MAX.reason)}` : ''}`, 300)),
    gapCap, 'gaps'));
    const subject = oneLine(`Daily summary: ${findings.length} finding${findings.length === 1 ? '' : 's'}, `
        + `${offAgents.length} agent${offAgents.length === 1 ? '' : 's'} off, `
        + `${gaps.length} coverage gap${gaps.length === 1 ? '' : 's'}`, LIMITS.subject);
    return { subject, body: clipText(lines.join('\n'), LIMITS.body) };
}

// Delivery ids: letters, digits and . _ : - only, at most 128 characters. `instance` keeps ids of a rebuilt database from
// colliding with ids CSV Mail already stored.
export function makeDeliveryId(instance, kind, key) {
    const raw = String(key ?? '');
    let safe = raw.replace(/[^A-Za-z0-9._:-]+/g, '_').slice(0, 80) || 'x';
    // A lossy cleanup could make two keys collide, which CSV Mail would answer with the first one's stored result.
    if (safe !== raw) safe = `${safe.slice(0, 70)}-${createHash('sha256').update(raw).digest('hex').slice(0, 8)}`;
    const id = `secmon-${String(instance).replace(/[^A-Za-z0-9]/g, '').slice(0, 16)}-${kind}-${safe}`;
    if (!DELIVERY_ID_PATTERN.test(id)) throw new Error('delivery id could not be built');
    return id;
}

export const summaryKey = (ms, manual = false) => `${isoDay(ms).replace(/-/g, '')}${manual ? `-m${ms}` : ''}`;
