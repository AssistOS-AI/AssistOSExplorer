export const FINDINGS_PAGE_LIMIT = 500;

function isPlain(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Of(file) {
    if (!isPlain(file)) return null;
    const fp = file.fingerprint;
    if (typeof fp === 'string' && fp.length > 0) return fp;
    if (isPlain(fp) && typeof fp.sha256 === 'string' && fp.sha256.length > 0) return fp.sha256;
    return null;
}

export function validateFindingsPageCompleteness(response) {
    if (!isPlain(response)) {
        return { complete: false, reason: 'missing_response', ids: [] };
    }
    if (!Array.isArray(response.findings)) {
        return { complete: false, reason: 'missing_findings_array', ids: [] };
    }
    if (response.findings.length >= FINDINGS_PAGE_LIMIT) {
        return { complete: false, reason: 'page_limit_reached', ids: [] };
    }
    if (!Number.isSafeInteger(response.count) || response.count !== response.findings.length) {
        return { complete: false, reason: 'count_mismatch', ids: [] };
    }
    const ids = [];
    const seen = new Set();
    for (const item of response.findings) {
        if (!isPlain(item)) {
            return { complete: false, reason: 'invalid_finding_row', ids: [] };
        }
        const id = item.id === undefined || item.id === null ? '' : String(item.id).trim();
        if (!id || seen.has(id)) {
            return { complete: false, reason: 'invalid_or_duplicate_id', ids: [] };
        }
        seen.add(id);
        ids.push(id);
    }
    return { complete: true, reason: null, ids };
}

export function validateProgramsCompleteness(response) {
    if (!isPlain(response)) {
        return { complete: false, reason: 'missing_response', keys: [] };
    }
    if (!Array.isArray(response.programs)) {
        return { complete: false, reason: 'missing_programs_array', keys: [] };
    }
    if (!Number.isSafeInteger(response.total) || response.total !== response.programs.length) {
        return { complete: false, reason: 'total_mismatch', keys: [] };
    }
    const keys = [];
    const seen = new Set();
    for (const entry of response.programs) {
        if (!isPlain(entry) || typeof entry.key !== 'string' || !entry.key) {
            return { complete: false, reason: 'invalid_program_entry', keys: [] };
        }
        if (seen.has(entry.key)) {
            return { complete: false, reason: 'duplicate_program_key', keys: [] };
        }
        seen.add(entry.key);
        keys.push(entry.key);
    }
    return { complete: true, reason: null, keys };
}

export function extractArtifactIdentity(finding) {
    if (!isPlain(finding)) return null;
    const program = isPlain(finding.program) ? finding.program : null;
    const exe = isPlain(program?.exe) ? program.exe : null;
    const script = isPlain(program?.script) ? program.script : null;
    const cmd = isPlain(program?.cmd) ? program.cmd : null;
    return {
        pid: Number.isSafeInteger(program?.pid) ? program.pid : null,
        start: Number.isSafeInteger(program?.start) ? program.start : null,
        gen: Number.isSafeInteger(program?.gen) ? program.gen : null,
        name: typeof program?.name === 'string' ? program.name : null,
        cmd: cmd ? {
            text: typeof cmd.text === 'string' ? cmd.text : null,
            rawLength: Number.isSafeInteger(cmd.rawLength) ? cmd.rawLength : null,
            args: Number.isSafeInteger(cmd.args) ? cmd.args : null,
            truncated: cmd.truncated === true,
        } : null,
        exe: {
            path: typeof exe?.path === 'string' ? exe.path : null,
            pathWithheld: exe?.pathWithheld === true,
            location: typeof exe?.location === 'string' ? exe.location : null,
            dirWorldWritable: typeof exe?.dirWorldWritable === 'boolean' ? exe.dirWorldWritable : null,
            deleted: typeof exe?.deleted === 'boolean' ? exe.deleted : null,
            memory: exe?.memory === true,
            sha256: sha256Of(exe),
            unavailable: isPlain(exe?.fingerprint) && typeof exe.fingerprint.unavailable === 'string' ? exe.fingerprint.unavailable : null,
        },
        script: {
            status: typeof script?.status === 'string' ? script.status : null,
            path: typeof script?.path === 'string' ? script.path : null,
            pathWithheld: script?.pathWithheld === true,
            location: typeof script?.location === 'string' ? script.location : null,
            dirWorldWritable: typeof script?.dirWorldWritable === 'boolean' ? script.dirWorldWritable : null,
            sha256: sha256Of(script),
            unavailable: isPlain(script?.fingerprint) && typeof script.fingerprint.unavailable === 'string' ? script.fingerprint.unavailable : null,
        },
        signals: isPlain(program?.signals) ? { ...program.signals } : null,
        owner: isPlain(finding.owner) ? { ...finding.owner } : null,
        scan: isPlain(finding.scan) ? { ...finding.scan } : null,
        learn: isPlain(finding.learn) ? { ...finding.learn } : null,
        ai: isPlain(finding.ai) ? { ...finding.ai } : null,
    };
}

export function baselineFindingCounts(findingsResponse) {
    const check = validateFindingsPageCompleteness(findingsResponse);
    if (!check.complete) return null;
    const bySeverity = { high: 0, medium: 0, low: 0 };
    const counts = {
        total: findingsResponse.findings.length,
        open: 0,
        acknowledged: 0,
        dismissed: 0,
        false_positive: 0,
        bySeverity,
        byId: {},
    };
    for (const raw of findingsResponse.findings) {
        const id = String(raw.id);
        const status = raw.status;
        if (Object.hasOwn(counts, status)) counts[status] += 1;
        if (Object.hasOwn(bySeverity, raw.severity)) bySeverity[raw.severity] += 1;
        counts.byId[id] = Number.isFinite(raw.count) ? raw.count : 1;
    }
    return counts;
}

export function adaptStatus(response) {
    const raw = isPlain(response?.status) ? response.status : (isPlain(response) ? response : null);
    if (!raw) return null;
    const stream = isPlain(raw.stream) ? raw.stream : {};
    const cursor = isPlain(stream.cursor) ? stream.cursor : null;
    const policy = isPlain(raw.policy) ? raw.policy : {};
    const scanner = isPlain(raw.scanner) ? raw.scanner : {};
    const processor = isPlain(raw.processor) ? raw.processor : {};
    const coverage = isPlain(raw.coverage) ? raw.coverage : {};
    const fileCoverage = isPlain(raw.fileCoverage) ? raw.fileCoverage : {};
    const storage = isPlain(raw.storage) ? raw.storage : {};
    const ai = isPlain(raw.ai) ? raw.ai : {};
    const deployment = isPlain(raw.deployment) ? raw.deployment : {};
    return {
        now: Number.isFinite(raw.now) ? raw.now : null,
        deployment: {
            supported: deployment.supported !== false,
            reason: typeof deployment.reason === 'string' ? deployment.reason : '',
        },
        stream: {
            connected: stream.connected === true,
            state: typeof stream.state === 'string' ? stream.state : null,
            ageMs: Number.isFinite(stream.ageMs) ? stream.ageMs : null,
            lastRecordAt: Number.isFinite(stream.lastRecordAt) ? stream.lastRecordAt : null,
            epoch: typeof stream.epoch === 'string' ? stream.epoch : null,
            cursor: cursor ? { epoch: cursor.epoch ?? null, seq: Number.isSafeInteger(cursor.seq) ? cursor.seq : null } : null,
            recordsReceived: Number(stream.recordsReceived ?? 0),
            reconnects: Number(stream.reconnects ?? 0),
            lastError: stream.lastError ?? null,
            processingError: stream.processingError ?? null,
            holders: Array.isArray(stream.holders) ? [...stream.holders] : [],
        },
        coverage: {
            degraded: coverage.degraded === true,
            gaps: Array.isArray(coverage.gaps) ? [...coverage.gaps] : [],
        },
        fileCoverage: {
            blocked: fileCoverage.blocked === true,
            blockers: Array.isArray(fileCoverage.blockers) ? [...fileCoverage.blockers] : [],
        },
        storage: {
            state: typeof storage.state === 'string' ? storage.state : null,
            nearlyFull: storage.nearlyFull === true,
            usedBytes: Number.isFinite(storage.usedBytes) ? storage.usedBytes : null,
            limitBytes: Number.isFinite(storage.limitBytes) ? storage.limitBytes : null,
            reserveBytes: Number.isFinite(storage.reserveBytes) ? storage.reserveBytes : null,
            walBytes: Number.isFinite(storage.walBytes) ? storage.walBytes : null,
            trimmedRows: Number.isFinite(storage.trimmedRows) ? storage.trimmedRows : null,
        },
        policy: {
            revision: Number.isSafeInteger(policy.revision) ? policy.revision : null,
            sentAt: Number.isFinite(policy.sentAt) ? policy.sentAt : null,
            ackedAt: Number.isFinite(policy.ackedAt) ? policy.ackedAt : null,
            error: policy.error ?? null,
            notApplied: policy.notApplied === true,
            foreignRevision: Number.isSafeInteger(policy.foreignRevision) ? policy.foreignRevision : null,
            diskUnsupported: policy.diskUnsupported === true,
            off: Array.isArray(policy.off) ? [...policy.off] : [],
        },
        ai: {
            state: typeof ai.state === 'string' ? ai.state : 'off',
            robotId: typeof ai.robotId === 'string' ? ai.robotId : '',
            codingAgent: typeof ai.codingAgent === 'string' ? ai.codingAgent : '',
            model: typeof ai.model === 'string' ? ai.model : '',
            dropped: Number(ai.dropped ?? 0),
        },
        ruleSetVersion: typeof raw.ruleSetVersion === 'string' ? raw.ruleSetVersion : '',
        scanner: {
            state: typeof scanner.state === 'string' ? scanner.state : 'unknown',
            reason: typeof scanner.reason === 'string' ? scanner.reason : '',
            ruleSetVersion: typeof scanner.ruleSetVersion === 'string' ? scanner.ruleSetVersion : null,
            yaraVersion: typeof scanner.yaraVersion === 'string' ? scanner.yaraVersion : null,
            lastHeartbeatAt: Number.isFinite(scanner.lastHeartbeatAt) ? scanner.lastHeartbeatAt : null,
            queued: Number(scanner.queued ?? 0),
            inFlight: Number(scanner.inFlight ?? 0),
            lastScanAt: Number.isFinite(scanner.lastScanAt) ? scanner.lastScanAt : null,
            lastFetchError: scanner.lastFetchError ?? null,
            coverage: isPlain(scanner.coverage) ? { ...scanner.coverage } : null,
            stats: isPlain(scanner.stats) ? { ...scanner.stats } : null,
            evidence: isPlain(scanner.evidence) ? { ...scanner.evidence } : null,
        },
        findings: isPlain(raw.findings) ? { ...raw.findings } : null,
        openFindings: isPlain(raw.openFindings) ? { ...raw.openFindings } : null,
        learning: Array.isArray(raw.learning) ? [...raw.learning] : [],
        processor: {
            records: Number(processor.records ?? 0),
            duplicates: Number(processor.duplicates ?? 0),
            droppedOff: Number(processor.droppedOff ?? 0),
            orphans: Number(processor.orphans ?? 0),
            errors: Number(processor.errors ?? 0),
            evicted: Number(processor.evicted ?? 0),
            provisionalEvicted: Number(processor.provisionalEvicted ?? 0),
            lastError: processor.lastError ?? null,
            live: Number(processor.live ?? 0),
            pending: Number(processor.pending ?? 0),
            knownTotal: Number(processor.knownTotal ?? 0),
        },
        behavior: isPlain(raw.behavior) ? { ...raw.behavior } : null,
        resourceCoverage: isPlain(raw.resourceCoverage) ? { ...raw.resourceCoverage } : null,
        banners: Array.isArray(raw.banners) ? [...raw.banners] : [],
    };
}

export function adaptAgents(response) {
    const list = Array.isArray(response) ? response : (Array.isArray(response?.agents) ? response.agents : []);
    return list.filter(isPlain).map((row) => {
        const monitoringEnabled = isPlain(row.monitoring) ? row.monitoring.enabled === true : row.monitoring !== false;
        const learning = isPlain(row.learning) ? row.learning : null;
        const image = isPlain(row.image) ? row.image : null;
        return {
            agent: String(row.agent || ''),
            kind: row.kind || (row.agent === 'ploinky' ? 'ploinky' : 'agent'),
            monitoring: {
                enabled: monitoringEnabled,
                offSince: isPlain(row.monitoring) ? (row.monitoring.offSince ?? null) : (row.monitoringChangedAt ?? null),
                offBy: isPlain(row.monitoring) ? (row.monitoring.offBy ?? '') : (row.monitoringChangedBy ?? ''),
            },
            mode: typeof row.mode === 'string' ? row.mode : 'strict',
            exceptions: Array.isArray(row.exceptions) ? [...row.exceptions] : [],
            r6Enabled: row.r6Enabled !== false,
            scanPrivateHome: row.scanPrivateHome === true,
            learning: {
                state: learning?.state ?? (Number.isFinite(row.learningUntil) && row.learningUntil > 0 ? 'learning' : 'normal'),
                until: learning ? (learning.until ?? null) : (row.learningUntil ?? null),
                reason: learning ? (learning.reason ?? '') : (row.learningReason ?? ''),
            },
            knownPrograms: Number(row.knownPrograms ?? 0),
            firstSeenAt: row.firstSeenAt ?? row.firstSeen ?? null,
            lastSeenAt: row.lastSeenAt ?? row.lastSeen ?? null,
            image: {
                ref: image ? (image.ref ?? null) : (row.imageRef ?? null),
                id: image ? (image.id ?? null) : (row.imageId ?? null),
            },
        };
    });
}

export function findAgent(agentsResponse, agentRef) {
    return adaptAgents(agentsResponse).find((item) => item.agent === agentRef) || null;
}

export function adaptSettings(response) {
    const raw = isPlain(response?.settings) ? response.settings : (isPlain(response) ? response : null);
    if (!raw) return null;
    return {
        learningWindowHours: Number(raw.learningWindowHours ?? 24),
        relearnMinutes: Number(raw.relearnMinutes ?? 60),
        retention: isPlain(raw.retention) ? { ...raw.retention } : {},
        knownBad: Array.isArray(raw.knownBad) ? [...raw.knownBad] : [],
        ai: isPlain(raw.ai) ? { ...raw.ai } : { robotId: '', codingAgent: '', model: '', dailyBudget: 0 },
        resourceAlerts: isPlain(raw.resourceAlerts) ? structuredClone(raw.resourceAlerts) : {},
        privateHomeScan: isPlain(raw.privateHomeScan) ? { ...raw.privateHomeScan } : {},
        resourceCoverage: isPlain(response?.resourceCoverage) ? { ...response.resourceCoverage } : null,
    };
}

export function adaptFinding(raw) {
    if (!isPlain(raw)) return null;
    return {
        id: raw.id === undefined || raw.id === null ? '' : String(raw.id),
        agent: typeof raw.agent === 'string' ? raw.agent : '',
        rule: typeof raw.rule === 'string' ? raw.rule : '',
        severity: typeof raw.severity === 'string' ? raw.severity : '',
        status: typeof raw.status === 'string' ? raw.status : '',
        title: typeof raw.title === 'string' ? raw.title : '',
        count: Number.isFinite(raw.count) ? raw.count : 1,
        firstAt: Number.isFinite(raw.firstAt) ? raw.firstAt : null,
        lastAt: Number.isFinite(raw.lastAt) ? raw.lastAt : null,
        dedupeKey: typeof raw.dedupeKey === 'string' ? raw.dedupeKey : '',
        event: raw.event ?? null,
        facts: isPlain(raw.facts) ? { ...raw.facts } : null,
        notes: Array.isArray(raw.notes) ? [...raw.notes] : [],
        stop: isPlain(raw.stop) ? { ...raw.stop } : null,
        context: isPlain(raw.context) ? { ...raw.context } : null,
        program: isPlain(raw.program) ? structuredClone(raw.program) : null,
        owner: isPlain(raw.owner) ? { ...raw.owner } : null,
        scan: isPlain(raw.scan) ? structuredClone(raw.scan) : null,
        ai: isPlain(raw.ai) ? { ...raw.ai } : null,
        learn: isPlain(raw.learn) ? { ...raw.learn } : null,
        identity: extractArtifactIdentity(raw),
    };
}

export function adaptFindingsList(response) {
    const completeness = validateFindingsPageCompleteness(response);
    const findings = Array.isArray(response?.findings) ? response.findings.map(adaptFinding).filter(Boolean) : [];
    return {
        complete: completeness.complete,
        reason: completeness.reason,
        count: Number.isSafeInteger(response?.count) ? response.count : findings.length,
        ids: completeness.ids,
        findings,
    };
}

export function adaptFindingDetail(response) {
    const raw = isPlain(response?.finding) ? response.finding : response;
    return adaptFinding(raw);
}

export function adaptProgramsList(response) {
    const completeness = validateProgramsCompleteness(response);
    const programs = Array.isArray(response?.programs)
        ? response.programs.filter(isPlain).map((entry) => ({
            key: String(entry.key || ''),
            name: entry.name ?? null,
            exePath: entry.exePath ?? null,
            exeSha256: entry.exeSha256 ?? null,
            scriptPath: entry.scriptPath ?? null,
            scriptSha256: entry.scriptSha256 ?? null,
            firstSeenAt: entry.firstSeenAt ?? entry.firstSeen ?? null,
            lastSeenAt: entry.lastSeenAt ?? entry.lastSeen ?? null,
        }))
        : [];
    return {
        agent: typeof response?.agent === 'string' ? response.agent : null,
        complete: completeness.complete,
        reason: completeness.reason,
        total: Number.isSafeInteger(response?.total) ? response.total : null,
        programs,
    };
}

export function adaptBehaviorProfile(response) {
    if (
        response?.code === 'not_found'
        || response?.error?.code === 'not_found'
        || response?.state === 'not_found'
        || response?.notFound === true
        || (isPlain(response) && 'profile' in response && response.profile === null)
    ) {
        return { state: 'not_found', profile: null, episode: null };
    }
    const rawProfile = isPlain(response?.profile)
        ? response.profile
        : (isPlain(response) && typeof response.agent === 'string' && Number.isSafeInteger(response.revision) ? response : null);
    if (!rawProfile) {
        return { state: 'unavailable', profile: null, episode: null };
    }
    return {
        state: 'ok',
        profile: {
            agent: rawProfile.agent,
            revision: rawProfile.revision,
            mode: rawProfile.mode ?? 'off',
            reason: rawProfile.reason ?? null,
            release: isPlain(rawProfile.release) ? { ...rawProfile.release } : { alerts: false, ai: false },
            autoOpinion: rawProfile.autoOpinion === true,
            exceptions: Array.isArray(rawProfile.exceptions) ? [...rawProfile.exceptions] : [],
            readyToStart: rawProfile.readyToStart === true,
            compatible: rawProfile.compatible === true,
            coverage: isPlain(rawProfile.coverage) ? { ...rawProfile.coverage } : null,
            current: isPlain(rawProfile.current) ? structuredClone(rawProfile.current) : null,
            active: isPlain(rawProfile.active) ? structuredClone(rawProfile.active) : null,
            candidate: isPlain(rawProfile.candidate) ? structuredClone(rawProfile.candidate) : null,
            rollback: isPlain(rawProfile.rollback) ? structuredClone(rawProfile.rollback) : null,
            features: Array.isArray(rawProfile.features) ? [...rawProfile.features] : [],
            drift: isPlain(rawProfile.drift) ? structuredClone(rawProfile.drift) : null,
            episodes: isPlain(rawProfile.episodes)
                ? {
                    active: isPlain(rawProfile.episodes.active) ? structuredClone(rawProfile.episodes.active) : null,
                    recent: Array.isArray(rawProfile.episodes.recent) ? structuredClone(rawProfile.episodes.recent) : [],
                    suppressed: Number(rawProfile.episodes.suppressed ?? 0),
                }
                : { active: null, recent: [], suppressed: 0 },
        },
        episode: isPlain(response?.episode) ? structuredClone(response.episode) : null,
    };
}

export function adaptStreamRecord(item) {
    const raw = isPlain(item?.record) ? item.record : item;
    if (!isPlain(raw) || typeof raw.t !== 'string') return null;
    const base = {
        type: raw.t,
        epoch: typeof raw.e === 'string' ? raw.e : null,
        seq: Number.isSafeInteger(raw.s) ? raw.s : null,
        at: Number.isFinite(raw.at) ? raw.at : null,
        unnumbered: item?.unnumbered === true,
    };
    switch (raw.t) {
        case 'hello':
            return {
                ...base,
                schema: raw.schema ?? null,
                inlineKey: raw.inlineKey ?? null,
                supported: raw.supported !== false,
                reason: raw.reason ?? null,
                holders: Array.isArray(raw.holders) ? [...raw.holders] : [],
                policy: isPlain(raw.policy) ? structuredClone(raw.policy) : null,
                intervalMs: Number.isFinite(raw.intervalMs) ? raw.intervalMs : null,
            };
        case 'gap':
            return {
                ...base,
                from: Number.isFinite(raw.from) ? raw.from : null,
                to: Number.isFinite(raw.to) ? raw.to : null,
                reason: typeof raw.reason === 'string' ? raw.reason : 'unknown',
                scope: typeof raw.scope === 'string' ? raw.scope : 'all',
                detail: typeof raw.detail === 'string' ? raw.detail : null,
            };
        case 'snapshot':
            return {
                ...base,
                asOf: Number.isSafeInteger(raw.asOf) ? raw.asOf : null,
                part: Number.isSafeInteger(raw.part) ? raw.part : 1,
                parts: Number.isSafeInteger(raw.parts) ? raw.parts : 1,
                scope: typeof raw.scope === 'string' ? raw.scope : null,
                programs: Array.isArray(raw.programs) ? raw.programs : [],
            };
        case 'started':
            return { ...base, program: isPlain(raw.program) ? structuredClone(raw.program) : null };
        case 'exited':
            return { ...base, id: isPlain(raw.id) ? { ...raw.id } : null };
        case 'changed':
            return {
                ...base,
                id: isPlain(raw.id) ? { ...raw.id } : null,
                what: typeof raw.what === 'string' ? raw.what : null,
                count: Number.isFinite(raw.count) ? raw.count : null,
                program: isPlain(raw.program) ? structuredClone(raw.program) : null,
            };
        case 'fingerprint':
            return {
                ...base,
                id: isPlain(raw.id) ? { ...raw.id } : null,
                which: raw.which === 'exe' || raw.which === 'script' ? raw.which : null,
                sha256: typeof raw.sha256 === 'string' ? raw.sha256 : null,
                bytes: Number.isSafeInteger(raw.bytes) ? raw.bytes : null,
                unavailable: typeof raw.unavailable === 'string' ? raw.unavailable : null,
                reason: typeof raw.reason === 'string' ? raw.reason : null,
            };
        case 'usage':
            return {
                ...base,
                sampledAt: Number.isFinite(raw.sampledAt) ? raw.sampledAt : base.at,
                samples: Array.isArray(raw.samples) ? raw.samples : [],
            };
        default:
            return { ...base, raw: structuredClone(raw) };
    }
}
