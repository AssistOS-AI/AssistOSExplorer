import { nativeEnvironment } from './alaEnvironment.mjs';
import { RoboWorkClient, spawnRoboWorkRun } from '../../../../server/run-client.mjs';
import { targetPath } from './alaRemote.mjs';
import { buildNativePrompt, buildTaskPrompt } from '../prompts.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { alaSkillMountArguments, reportTaskBlockedFolder, skillOverlayTargets } from './alaSkillMounts.mjs';
import { readAlaSession } from './alaTranscript.mjs';
import * as workspaceSettings from '../config/achillesSettings.mjs';
import { acquireExecutionLease } from '../storage/workspaceStateLock.mjs';
import { errorFields, logDiagnostic } from '../storage/copilotDiagnostics.mjs';
import { ACHILLES_PRIVATE_DIRECTORY_NAME, resolveAchillesWorkspaceRoot } from '../storage/privateDataRoot.mjs';
import { createPloinkyTaskContext, probeAgentLifecycle } from '../ploinky/ploinkyTaskContext.mjs';
import { agentLifecycleClient } from '../../../../server/agent-lifecycle-client.mjs';
import { createSanitizer } from '../skillRuntimePolicy.mjs';
import { webchatTurnLogUrl } from '../webchat/webchatTurnLog.mjs';
import { codingAgentLabel } from '../webchat/webchatProgressState.mjs';
import { createLiveTurn } from '../liveSessions/liveTurn.mjs';
import { captureRunProducer } from './runProducer.mjs';

const BACKENDS = ['codex', 'opencode', 'pi', 'omp', 'claude', 'vibe', 'agy', 'kiro', 'devin'];
const EVENT_PREFIX = '@@ALA_EVENT@@';
const MAX_OUTPUT = 16 * 1024 * 1024;

// Returns the backend to resume, or false when the conversation has no native
// continuation yet. The continuation is the last one in ALA's transcript.
function validateNativeSession(session, home, cwd) {
    const metadata = session.engine;
    if (metadata && (metadata.sessionId !== session.sessionId || metadata.home !== home || metadata.cwd !== cwd)) {
        throw new Error('ALA session home/cwd association mismatch; the existing conversation has not been replaced.');
    }
    let native;
    try { native = readAlaSession(cwd, session.sessionId); }
    catch (cause) {
        throw new Error(`ALA conversation transcript is corrupt for conversation ${session.sessionId}; restore it or create a new conversation.`, { cause });
    }
    if (!native) {
        if (metadata?.backend) throw new Error(`ALA conversation transcript is missing for conversation ${session.sessionId}; restore it or create a new conversation.`);
        return false;
    }
    if (!metadata) throw new Error('An unbound ALA conversation already exists; refusing to replace or adopt it.');
    if (!native.continuation) return false;
    if (!BACKENDS.includes(native.agent) || typeof native.continuation !== 'object' || Array.isArray(native.continuation)
        || (metadata.backend && native.agent !== metadata.backend)) {
        throw new Error('ALA native session backend/continuation mismatch; the existing conversation has not been replaced.');
    }
    const requiredFields = native.agent === 'codex' ? ['threadId']
        : native.agent === 'pi' ? ['sessionId', 'sessionFile'] : native.agent === 'agy' ? ['conversationId'] : ['sessionId'];
    if (requiredFields.some((field) => typeof native.continuation[field] !== 'string' || !native.continuation[field].trim())) {
        throw new Error('ALA native continuation is corrupt; restore it or create a new conversation.');
    }
    return native.agent;
}

function interrupted() {
    return Object.assign(new Error('Execution interrupted.'), { name: 'AbortError', code: 'ABORT_ERR', exitCode: 130 });
}

// A Live Sessions title from the first line of the user's message.
function liveTitle(text) {
    const first = String(text || '').trim().split(/\r?\n/u)[0].trim();
    return first ? `Copilot · ${first.length > 120 ? `${first.slice(0, 119)}…` : first}` : 'Copilot turn';
}

// ALA reports its own failure on lines that start with `ala: `; they carry the coding agent's error and the reason it
// states. The error names only those lines, while every diagnostic line, launch messages included, stays in the run's
// log as a diagnostic event. Without such a line all diagnostics are kept, as before.
export function alaFailureText(code, diagnostics = '') {
    const lines = String(diagnostics).split('\n').map(value => value.trim()).filter(Boolean);
    const own = lines.filter(value => value.startsWith('ala: ')).map(value => value.slice(5).trim()).filter(Boolean);
    if (own.length) return `ALA execution failed (${code}): ${own.join('\n')}`;
    return `ALA execution failed (${code}).${lines.length ? `\n${lines.join('\n')}` : ''}`;
}

export function createAlaEngine({ workingDir, sessionStore, skillCatalog, settings = workspaceSettings,
    interactions, backgroundTasks, installation, execution = {}, webchatLogsBase = '', modelCache = null, livePublisher = null,
    roboWork = new RoboWorkClient(), lifecycleClient = null } = {}) {
    if (!sessionStore || !skillCatalog) throw new TypeError('ALA requires a session store and Anthropic skill catalog.');
    const active = new Set();
    let closed = false;

    async function configuration(sessionId, env) {
        const session = sessionStore.loadSession(sessionId);
        if (session.engine?.robotId && session.engine.robotId !== execution.robotId) {
            throw new Error('This conversation uses another robot. Open it with that robot, or create a new session.');
        }
        // The conversation's folder is the one that holds its .roboteam. A robot can write the saved paths, so they are only checked.
        const cwd = await fs.realpath(workingDir);
        for (const saved of [session.engine?.cwd, session.cwd]) {
            if (saved && await fs.realpath(saved).catch(() => null) !== cwd) throw new Error('This conversation belongs to another folder. Open it there, or create a new session.');
        }
        const workspaceRoot = resolveAchillesWorkspaceRoot(cwd, env);
        // One persistent native home per robot. The robot home is mounted
        // writable and used directly, so credentials and native sessions never
        // diverge across a per-project copy.
        const robotId = execution.robotId || env.ROBOTEAM_COPILOT_ROBOT_ID;
        if (!robotId) throw new Error('A RoboTeam robot is required for execution.');
        const native = await roboWork.call('robot_config', { robotId });
        const home = native.homeTarget;
        const resumeBackend = session.remoteRun || execution.attach ? session.engine?.backend : validateNativeSession(session, home, cwd);
        const stored = settings.readAchillesSettings?.(cwd) || {};
        const permissionMode = execution.permissions || settings.getPermissionMode?.(cwd) || stored.permissionMode || 'full-access';
        if (!['ask-for-approval', 'full-access'].includes(permissionMode)) throw new Error('Invalid native permission mode.');
        // The robot's coding agent, models and efforts live in ALA's config in
        // the robot home; ALA reads it itself, RoboTeam reads it to know the backend.
        const models = { ...native.models };
        const efforts = { ...native.efforts };
        const envSnapshot = nativeEnvironment(env, home);
        const agents = native.agents || [];
        const isInstalled = (name) => agents.some((entry) => entry.name === name && entry.available);
        // A native session resumes only on its own installed agent.
        if (resumeBackend && !isInstalled(resumeBackend)) {
            throw new Error(`This conversation used ${codingAgentLabel(resumeBackend)}, which is unavailable on this robot. Create a new session.`);
        }
        // ALA resumes a conversation on its own agent; otherwise it uses the
        // configured agent, then the first available. An explicit task agent or a
        // conversation bound before its first native turn is passed as --ca.
        const requestedBackend = execution.backend || (!resumeBackend && (session.engine?.backend || session.modelOverride?.backend)) || null;
        const backend = resumeBackend || requestedBackend
            || (isInstalled(native.codingAgent) ? native.codingAgent : agents.find((entry) => entry.available)?.name);
        if (session.modelOverride) {
            if (session.modelOverride.backend !== backend) throw new Error('The session model belongs to another coding agent; reset /model or create a new session.');
            models[backend] = session.modelOverride.model;
            if (session.modelOverride.effort) efforts[backend] = session.modelOverride.effort;
            else delete efforts[backend];
        }
        if (execution.model) {
            if (execution.model !== models[backend]) delete efforts[backend];
            models[backend] = execution.model;
        }
        if (execution.effort !== undefined) {
            if (typeof execution.effort !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(execution.effort)) throw new Error('Invalid task effort');
            // Capability selection happens only when executing the turn. An
            // unsupported optional task override must leave robot defaults intact.
        }
        if (!backend || !isInstalled(backend)) {
            throw new Error(`ALA setup error: coding backend ${backend || 'auto'} is unavailable. Install/configure CODEX_BIN, OPENCODE_BIN, PI_BIN, OMP_BIN, CLAUDE_BIN, VIBE_BIN, AGY_BIN, KIRO_BIN or DEVIN_BIN and authenticate it in the dedicated ALA home.`);
        }
        return { cwd, home, workspaceRoot, session, resume: Boolean(resumeBackend), backend,
            requestedBackend: resumeBackend ? null : requestedBackend, models, efforts, permissionMode, agents, robotId, env: envSnapshot };
    }

    async function selectTaskEffort(config, signal) {
        if (execution.effort === undefined || !config.models[config.backend]) return;
        signal.throwIfAborted();
        {
            const { models } = await roboWork.call('robot_models', { robotId: config.robotId, agent: config.backend, cwd: config.cwd }, { timeoutMs: 90000 });
            const model = models.find(entry => typeof entry !== 'string' && entry.id === config.models[config.backend]);
            if (model?.efforts?.includes(execution.effort)) {
                config.efforts[config.backend] = execution.effort;
                config.taskEffortApplied = true;
            }
        }
    }

    async function executeTurn({ sessionId, turnId = randomUUID(), prompt, skillName, context = {}, signal, onEvent, onControl, attach = null } = {}) {
        const responseStarted = performance.now();
        if (closed) throw new Error('ALA engine is closed.');
        if (typeof prompt !== 'string') throw new TypeError('The turn prompt must be text.');
        context = { ...context,
            resources: structuredClone(context.resources || context.webchatResources || []),
            paths: structuredClone(context.paths || context.webchatPaths || []),
            origin: structuredClone(context.origin || context.webchatOrigin || {}),
            attachments: structuredClone(context.attachments || []),
            references: structuredClone(context.references || []) };
        const controller = new AbortController();
        const abort = () => controller.abort(signal?.reason || interrupted());
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        let finish;
        const operation = { controller, done: new Promise((resolve) => { finish = resolve; }) };
        active.add(operation);
        let release, catalogRelease, turn, scriptContext, child, childDone, failureChannel, forcedFailure;
        // The Live Sessions run of this turn, published from its first message
        // until its end, and the outcome it ends with.
        let live = null;
        let liveResult = null;
        // Diagnostics only: phase records with elapsed time, so a hang is a missing end and a throw an error record.
        const phase = (event, extra = {}) => logDiagnostic(workingDir, `turn.${event}`, { sessionId, turnId,
            elapsedMs: Math.round(performance.now() - responseStarted), ...extra });
        const step = async (name, action) => {
            const started = performance.now();
            phase('finally.step.start', { step: name });
            try {
                const value = await action();
                phase('finally.step.end', { step: name, ms: Math.round(performance.now() - started) });
                return value;
            } catch (error) {
                phase('finally.step.error', { step: name, ms: Math.round(performance.now() - started), ...errorFields(error) });
                throw error;
            }
        };
        phase('start');
        const env = { ...process.env };
        const sanitize = createSanitizer(context, env);
        const emit = async (event) => {
            const clean = sanitize(event);
            live?.event(clean);
            await onEvent?.(clean);
        };
        try {
            controller.signal.throwIfAborted();
            const robotName = String(process.env.ROBOTEAM_COPILOT_ROBOT_NAME || '').trim();
            await emit({ type: 'progress', reason: robotName ? `Connecting to robot "${robotName}"` : 'Connecting to robot' });
            try {
                release = await acquireExecutionLease(workingDir, `session:${sessionId}`, { label: 'alaEngine.executeTurn' });
            } catch (error) {
                phase('lease.error', errorFields(error));
                throw error;
            }
            phase('lease.acquired');
            const config = await configuration(sessionId, env);
            await selectTaskEffort(config, controller.signal);
            const { cwd, home, backend, api, permissionMode } = config;
            // Pi, OMP, Mistral Vibe, Antigravity, Kiro and Devin adapters have no ask mode. Reject before transcript or native state creation.
            if (['pi', 'omp', 'vibe', 'agy', 'kiro', 'devin'].includes(backend) && permissionMode === 'ask-for-approval') {
                throw new Error(`${codingAgentLabel(backend)} does not support ask-for-approval; select full-access or use Codex, OpenCode or Claude Code.`);
            }
            // One scope probe per execution: the catalog resolves twice in a turn and must agree. Nothing is kept between executions.
            const lifecycle = lifecycleClient || await agentLifecycleClient(env).catch(() => null);
            const agentLifecycle = await probeAgentLifecycle({ client: lifecycle, workingFolder: path.relative(config.workspaceRoot, cwd),
                onDiagnostic: message => emit({ type: 'diagnostic', category: 'skill-catalog', message }) });
            const snapshot = await skillCatalog.refresh(sessionId, { execution: true, cwd, agentLifecycle });
            catalogRelease = snapshot.release;
            if (snapshot.revision) await emit({ type: 'skill-catalog', revision: snapshot.revision, policyVersion: snapshot.policyVersion });
            for (const diagnostic of snapshot.diagnostics || []) await emit({ type: 'diagnostic', category: 'skill-catalog', message: `${diagnostic.state}: ${diagnostic.message}` });
            const skills = snapshot.skills.filter((skill) => skill.enabled);
            const selectedSkillName = skillName;
            const selected = selectedSkillName ? skills.find((skill) => skill.name === selectedSkillName) : null;
            if (selectedSkillName && !selected) throw new Error(`Skill "${selectedSkillName}" is missing or disabled.`);
            controller.signal.throwIfAborted();
            const savedRun = attach || config.session.remoteRun;
            if (savedRun) {
                const runs = await roboWork.call('run_list', { robotId: config.robotId });
                const trusted = runs.find(run => run.runId === savedRun.runId && run.robotId === config.robotId
                    && run.tag?.sessionId === sessionId && run.tag?.turnId === savedRun.turnId);
                if (!trusted) throw new Error('The saved run is not owned by this conversation.');
                turnId = savedRun.turnId;
                turn = { turnId, userMessageId: savedRun.userMessageId, assistantMessageId: savedRun.assistantMessageId, session: config.session };
            } else turn = await sessionStore.beginTurn({ sessionId, turnId, text: sanitize(context.rawText || prompt),
                attachments: sanitize(context.attachments || []), references: sanitize(context.references || []) });
            phase('turn.begun');
            // The run and its transcript link exist before ALA starts, so a
            // failed or stopped turn still links its recorded output.
            live = createLiveTurn(livePublisher, { title: sanitize(liveTitle(context.rawText || prompt)), cwd, owner: context.liveOwner || null,
                robot: robotName || execution.robotId || '',
                transcriptUrl: webchatLogsBase && execution.captureTurnLogs !== false
                    ? webchatTurnLogUrl(webchatLogsBase, sessionId, turn.assistantMessageId) : '',
                abort: () => controller.abort(interrupted()) });
            await emit({ type: 'turn-started', ...turn, turnId });
            const captured = { ...context, workingDir: cwd, sessionId, turnId,
                assistantMessageId: turn.assistantMessageId, signal: controller.signal,
                resources: structuredClone(context.resources || context.webchatResources || []),
                paths: structuredClone(context.paths || context.webchatPaths || []),
                origin: structuredClone(context.origin || context.webchatOrigin || {}) };
            // A turn that runs in another agent's container keeps its callback sockets under /data, which that
            // container sees through the workspace.
            scriptContext = await createPloinkyTaskContext({ context: captured, robotId: config.robotId, robotName,
                workspaceRoot: config.workspaceRoot, lifecycleClient: agentLifecycle ? lifecycle : null,
                env, onTask: (task) => backgroundTasks?.observeScriptTask(task, captured) });
            let nativePrompt = buildNativePrompt({ prompt, resume: config.resume,
                selectedSkillName: selected?.name, systemPrompt: execution.systemPrompt });
            controller.signal.throwIfAborted();
            await sessionStore.bindEngine(sessionId, { home, cwd, backend, robotId: execution.robotId });
            // ALA reads defaults from the robot home. Only explicit session or
            // task overrides are passed as arguments; no derived config is written.
            const folders = [];
            // The writable cwd is the --cwd grant; RoboWork adds the workspace around it, read-only with its private entries
            // masked. These are the folders RoboTeam adds: skill sources, which a mask may hide at their canonical path.
            if (snapshot.skillsDirectory) {
                const { targets, skipped } = await skillOverlayTargets(cwd);
                for (const name of skipped) await emit({ type: 'diagnostic', category: 'skill-catalog', message: `invalid: Session skills are not available at ${name}` });
                const skillArgs = alaSkillMountArguments({ snapshot, cwd, targets });
                for (let i = 0; i < skillArgs.length;) {
                    i++;
                    const source = await targetPath(skillArgs[i++], config.workspaceRoot);
                    const folder = { source };
                    if (skillArgs[i] === 'at' || skillArgs[i] === 'as') folder[skillArgs[i++] === 'at' ? 'at' : 'alias'] = skillArgs[i++];
                    if (skillArgs[i] === 'expose') { folder.expose = true; i++; }
                    folders.push(folder);
                }
            }
            const channels = [{ name: 'ploinky-runtime', context: scriptContext.context }];
            if (env.ROBOTEAM_HUMAN_INPUT_DIRECTORY) channels.push({ name: 'human-input', context: {} });
            const failureSkill = skills.find(skill => skill.name === 'report-task-blocked');
            if (execution.workflowExecution && failureSkill) {
                folders.push(reportTaskBlockedFolder(await targetPath(failureSkill.skillDir, config.workspaceRoot)));
                nativePrompt += '\n\nRead /workspace/report-task-blocked/SKILL.md. Use this required skill if missing resources, access or capabilities prevent fulfilling the agreed task and plan.';
                channels.push({ name: 'task-failure', context: {} });
                failureChannel = { close: async () => {}, request: async ({ message }) => {
                    if (!forcedFailure) {
                        forcedFailure = new Error(sanitize(message));
                        try { await emit({ type: 'task-failed', message: forcedFailure.message }); }
                        finally { controller.abort(forcedFailure); }
                    }
                    return {};
                } };
            }
            await emit({ type: 'progress', reason: 'Starting ALA' });
            const producer = savedRun ? null : await captureRunProducer();
            const remoteRun = savedRun || { runId: randomUUID(), turnId, userMessageId: turn.userMessageId, assistantMessageId: turn.assistantMessageId };
            await sessionStore.updateSession(sessionId, session => { session.remoteRun = remoteRun; });
            await emit({ type: 'run-started', runId: remoteRun.runId });
            const runTag = { kind: env.ROBOTEAM_TASK_TAG ? 'task' : 'copilot', sessionId, turnId,
                userMessageId: turn.userMessageId, assistantMessageId: turn.assistantMessageId,
                ...(env.ROBOTEAM_TASK_TAG ? JSON.parse(env.ROBOTEAM_TASK_TAG) : {}),
                ...(context.ownerPrincipal ? { ownerPrincipal: context.ownerPrincipal } : {}),
                ...(producer ? { producer } : {}) };
            child = await spawnRoboWorkRun({ client: roboWork, attach: Boolean(savedRun), waitForService: execution.workflowExecution === true, input: {
                runId: remoteRun.runId, robotId: config.robotId, cwd,
                ala: { sessionId, turnId, permissions: permissionMode, ca: backend, resume: config.resume,
                    ...(config.session.modelOverride || execution.model || config.taskEffortApplied
                        ? { model: config.models[backend], effort: config.efforts[backend] || 'default' } : {}),
                    workflowExecution: Boolean(execution.workflowExecution),
                    ...(execution.mcpServers ? { mcpServers: execution.mcpServers } : {}) },
                folders, ignore: [path.resolve(cwd, ACHILLES_PRIVATE_DIRECTORY_NAME)], channels,
                ...(execution.gui ? { gui: execution.gui } : {}),
                ...(execution.environment ? { environment: execution.environment } : {}), tag: runTag,
            }, onCallback: async callback => {
                if (callback.channel === 'ploinky-runtime') return scriptContext.dispatch(callback);
                if (callback.channel === 'human-input' && env.ROBOTEAM_HUMAN_INPUT_DIRECTORY) {
                    const { relayLocalHumanInput } = await import('../../../../server/human-input-channel.mjs');
                    return relayLocalHumanInput(env.ROBOTEAM_HUMAN_INPUT_DIRECTORY, callback);
                }
                if (callback.channel === 'task-failure' && failureChannel && callback.path === '/report-task-blocked') {
                    const message = callback.body?.message;
                    if (typeof message !== 'string' || !message.trim() || message.length > 8000) throw new Error('Invalid failure message');
                    return failureChannel.request({ message: message.trim() });
                }
                throw new Error('Callback is not permitted');
            } });
            phase('child.spawned', { childPid: child.pid ?? null });
            // The turn prompt is the first control record: ALA starts the coding
            // agent with `prompt` and records `displayText` as the user's message.
            if (!savedRun) child.stdin.write(`${JSON.stringify({ type: 'prompt', prompt: sanitize(nativePrompt),
                displayText: sanitize(context.rawText || prompt) })}\n`);
            // Control records follow the prompt. Live Sessions messages use the
            // same writer, with the control request id as the ALA message id.
            const writeControl = (message) => {
                if (message.type === 'message') message = { ...message, displayText: message.message, message: buildTaskPrompt({ task: message.message }) };
                if (child.stdin.destroyed || controller.signal.aborted) return false;
                child.stdin.write(JSON.stringify(message) + '\n');
                return true;
            };
            onControl?.(writeControl);
            live?.attach(writeControl);
            childDone = consumeChild(child, { config: { ...config, skillExecution: snapshot.revision ? { revision: snapshot.revision, catalogId: snapshot.catalogId } : null }, controller, context: captured, sessionId, turnId,
                assistantMessageId: turn.assistantMessageId, emit, sanitize });
            const outputText = await childDone;
            live?.childExited();
            phase('childDone.resolved');
            if (failureChannel) {
                await failureChannel.close();
                failureChannel = null;
                phase('failureChannel.closed');
            }
            if (forcedFailure) throw forcedFailure;
            if (scriptContext) {
                const completedContext = scriptContext;
                scriptContext = null;
                await completedContext.close();
                phase('scriptContext.closed');
            }
            controller.signal.throwIfAborted();
            let finalText = outputText;
            let thinkingUrl = '';
            if (captured.sourceTabId && webchatLogsBase && execution.captureTurnLogs !== false) {
                const recorded = readAlaSession(cwd, sessionId)?.turns.find((entry) => entry.turnId === turnId);
                if (recorded?.messages?.length || recorded?.tools?.length) {
                    thinkingUrl = webchatTurnLogUrl(webchatLogsBase, sessionId, turn.assistantMessageId);
                    finalText = `${outputText}\n\n[View Thinking](${thinkingUrl})`;
                }
            }
            const completed = await sessionStore.completeTurn(sessionId, turn.assistantMessageId, outputText,
                { durationMs: Math.max(0, Math.round(performance.now() - responseStarted)), thinkingUrl });
            await sessionStore.updateSession(sessionId, session => { delete session.remoteRun; });
            await roboWork.call('run_release', { runId: remoteRun.runId }).catch(() => {});
            phase('completeTurn.done');
            liveResult = { status: 'finished', code: 0 };
            return { outputText: finalText, session: completed, turnId, userMessageId: turn.userMessageId,
                assistantMessageId: turn.assistantMessageId, backend };
        } catch (cause) {
            phase('catch', errorFields(cause));
            const cancelled = !forcedFailure && (controller.signal.aborted || cause?.exitCode === 130);
            const error = forcedFailure || (cancelled ? interrupted() : new Error(sanitize(cause?.message || String(cause)), { cause }));
            if (!cancelled && !forcedFailure && cause?.exitCode !== undefined) error.exitCode = cause.exitCode;
            if (!cancelled && !forcedFailure && cause?.availabilityFailure) error.availabilityFailure = cause.availabilityFailure;
            if (!controller.signal.aborted && !forcedFailure && cause?.systemInterruption === true) error.systemInterruption = true;
            liveResult = cancelled ? { status: 'stopped', reason: 'stopped' }
                : { status: 'failed', reason: error.message, ...(Number.isSafeInteger(error.exitCode) ? { code: error.exitCode } : {}) };
            if (turn) {
                error.session = await sessionStore.completeTurn(sessionId, turn.assistantMessageId, error.message,
                    { status: cancelled ? 'interrupted' : 'failed', durationMs: Math.max(0, Math.round(performance.now() - responseStarted)) });
                error.turnId = turnId;
                error.assistantMessageId = turn.assistantMessageId;
                if (child && child.exitCode !== null) {
                    const runId = child?.remote?.runId;
                    await sessionStore.updateSession(sessionId, session => { delete session.remoteRun; });
                    if (runId) await roboWork.call('run_release', { runId }).catch(() => {});
                }
                // A refused start never created the run; a kept record would hide the refusal behind "not owned".
                else if (!child && ['CWD_REFUSED', 'FOLDER_REFUSED'].includes(cause?.code)) {
                    await sessionStore.updateSession(sessionId, session => { delete session.remoteRun; });
                }
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', abort);
            interactions?.cancelTurn(turnId);
            phase('finally.entered', { hasLease: Boolean(release), hasChild: Boolean(childDone) });
            try {
                if (childDone) await step('childDone.catch', () => childDone.catch(() => {}));
                live?.childExited();
                if (failureChannel) await step('failureChannel.close', () => failureChannel.close());
                if (scriptContext) await step('scriptContext.close', () => scriptContext.close());
            } finally {
                try { if (catalogRelease) await step('catalogRelease', () => catalogRelease()); } finally {
                    try { if (release) await step('release', () => release()); } finally {
                        phase('finally.step.start', { step: 'active.delete/finish' });
                        active.delete(operation); finish();
                        phase('finally.step.end', { step: 'active.delete/finish' });
                        // Last, after the task notification channel closed, so
                        // delegated tasks of this turn start before it ends.
                        live?.end(liveResult || { status: 'failed', reason: 'The turn ended unexpectedly.' });
                    }
                }
            }
        }
    }

    async function consumeChild(child, { config, controller, context, sessionId, turnId, emit, sanitize }) {
        let stdout = '', stderr = '', diagnostics = '', finalText = null, selected = false, protocolError = null;
        let queued = Promise.resolve();
        let remainingFinals = 1;
        let killTimer;
        let settled = false;
        const pendingRequests = new Set();
        const decoder = new StringDecoder('utf8');
        const outputDecoder = new StringDecoder('utf8');
        const sendSignal = (name) => {
            // A process in another agent's container is stopped by the Router (SIGTERM, then SIGKILL).
            if (child.remote) { child.kill(name); return; }
            if (!child.pid) return;
            try { process.kill(-child.pid, name); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        };
        const stop = () => {
            if (settled) return;
            sendSignal('SIGINT');
            killTimer ??= setTimeout(() => sendSignal('SIGKILL'), 3000);
            killTimer.unref();
        };
        const fail = (error) => { if (!settled) { protocolError ||= error; stop(); } };
        const reply = (id, optionId) => {
            if (!pendingRequests.delete(id) || settled || child.stdin.destroyed || controller.signal.aborted) return;
            child.stdin.write(`${JSON.stringify({ type: 'interaction-response', id,
                ...(optionId === null ? { cancelled: true } : { optionId }) })}\n`);
        };
        const handle = async (event) => {
            // The wrapper publishes the policy applied to this turn. A pinned envelope may carry an older policy version.
            if (event.type === 'skill-catalog' && config.skillExecution) {
                if (/^[a-f0-9]{64}$/.test(config.skillExecution.catalogId) && event.revision !== config.skillExecution.revision) throw new Error('ALA received a different execution catalog revision.');
                return;
            }
            if (!event || typeof event.type !== 'string') throw new Error('Malformed mandatory ALA event.');
            if (event.type === 'coding-agent-selected') {
                if (event.agent !== config.backend || event.permissionMode !== config.permissionMode) throw new Error('ALA selected an unexpected backend or permission policy.');
                selected = true;
                // ALA names the model only when the robot configures one; RoboTeam knows the same configuration.
                event = { ...event, model: event.model || config.models[config.backend] || null, effort: config.efforts[config.backend] || null };
                await sessionStore.bindEngine(sessionId, { home: config.home, cwd: config.cwd, backend: event.agent, robotId: execution.robotId });
            } else if (event.type === 'coding-agent-final') {
                if (remainingFinals <= 0 || event.agent !== config.backend || typeof event.message !== 'string') throw new Error('Malformed or duplicate ALA final event.');
                remainingFinals--;
                finalText = event.message;
            } else if (event.type === 'message-accepted' && event.delivery === 'queued') {
                remainingFinals++;
            } else if (event.type === 'session-ready' && event.sessionId !== sessionId) {
                throw new Error('ALA returned a different conversation UUID.');
            } else if (event.type === 'coding-agent-request') {
                if (typeof event.id !== 'string' || event.agent !== config.backend || event.kind !== 'permission'
                    || !Array.isArray(event.options) || !event.options.length
                    || event.options.some((option) => typeof option.id !== 'string' || typeof option.label !== 'string')) {
                    throw new Error('Malformed mandatory ALA permission request.');
                }
                if (pendingRequests.has(event.id)) throw new Error('Duplicate native permission request ID.');
                pendingRequests.add(event.id);
                Promise.resolve().then(() => interactions?.request(sanitize(event), { context, signal: controller.signal, turnId }) ?? null)
                    .then((optionId) => {
                        if (optionId !== null && !event.options.some((option) => option.id === optionId)) throw new Error('Unadvertised native permission response.');
                        reply(event.id, optionId);
                    }).catch(fail);
            } else if (event.type === 'coding-agent-request-resolved') {
                pendingRequests.delete(event.id);
                interactions?.resolve(event.id, event.reason);
            }
            // ALA records coding-agent output in its transcript. Progress is delivered as a transient WebChat status, never persisted on the message.
            await emit(event);
        };
        const line = (value) => {
            if (protocolError) return;
            if (value.length > 1024 * 1024) { fail(new Error('ALA event record exceeded the 1 MiB limit.')); return; }
            if (!value.startsWith(EVENT_PREFIX)) {
                diagnostics = (diagnostics + sanitize(value) + '\n').slice(-32768);
                if (value.trim()) queued = queued.then(() => emit({ type: 'diagnostic', message: sanitize(value) })).catch(fail);
                return;
            }
            let event;
            try { event = JSON.parse(value.slice(EVENT_PREFIX.length)); } catch { fail(new Error('Malformed mandatory ALA event JSON.')); return; }
            if (child.remote?.replayed) event.replayed = true;
            queued = queued.then(() => handle(event)).catch(fail);
        };
        controller.signal.addEventListener('abort', stop, { once: true });
        child.stdin.on('error', (error) => { if (!controller.signal.aborted && error.code !== 'EPIPE') fail(error); });
        child.stdout.on('data', (chunk) => {
            if (protocolError) return;
            stdout += outputDecoder.write(chunk);
            if (stdout.length > MAX_OUTPUT) fail(new Error('ALA final output exceeded the 16 MiB limit.'));
        });
        child.stderr.on('data', (chunk) => {
            if (protocolError) return;
            stderr += decoder.write(chunk);
            let end;
            while ((end = stderr.indexOf('\n')) !== -1) { const value = stderr.slice(0, end).replace(/\r$/, ''); stderr = stderr.slice(end + 1); line(value); }
            if (stderr.length > 1024 * 1024) fail(new Error('ALA event record exceeded the 1 MiB limit.'));
        });
        if (controller.signal.aborted) stop();
        let outcome;
        try {
            outcome = await new Promise((resolve) => {
                child.once('error', (error) => { protocolError ||= error; });
                child.once('close', (code, signal) => resolve({ code, signal }));
            });
            stdout += outputDecoder.end();
            stderr += decoder.end();
            if (stderr) line(stderr);
            await queued;
        } finally {
            settled = true;
            pendingRequests.clear();
            clearTimeout(killTimer);
            controller.signal.removeEventListener('abort', stop);
            interactions?.cancelTurn(turnId);
        }
        if (controller.signal.aborted) throw controller.signal.reason || interrupted();
        if (protocolError) throw protocolError;
        if (outcome.signal === 'SERVICE_RESTART') throw Object.assign(interrupted(), { systemInterruption: true });
        if (outcome.code === 130) throw interrupted();
        if (outcome.code !== 0) throw Object.assign(new Error(alaFailureText(outcome.code ?? outcome.signal, diagnostics)), {
            exitCode: outcome.code, ...(!outcome.signal && child.remote?.availabilityFailure ? { availabilityFailure: child.remote.availabilityFailure } : {}),
        });
        if (!selected || finalText === null || !stdout.trim() || stdout.trimEnd() !== finalText.trimEnd()) {
            throw new Error('ALA completed without a valid matching native final result.');
        }
        validateNativeSession(sessionStore.loadSession(sessionId), config.home, config.cwd);
        return sanitize(stdout.trimEnd());
    }

    return Object.freeze({
        executeTurn,
        async getModel({ sessionId } = {}) {
            const config = await configuration(sessionId, { ...process.env });
            return { backend: config.backend, model: config.models[config.backend] || null,
                effort: config.efforts[config.backend] || null };
        },
        async setModel({ sessionId, backend, model, effort = null } = {}) {
            const config = await configuration(sessionId, { ...process.env });
            if (backend !== config.backend) throw new Error('The conversation backend changed; reload /model.');
            await sessionStore.updateSession(sessionId, session => {
                if (model === null) delete session.modelOverride;
                else session.modelOverride = { backend, model, effort };
            });
            const updated = await configuration(sessionId, { ...process.env });
            return { backend: updated.backend, model: updated.models[updated.backend] || null, effort: updated.efforts[updated.backend] || null };
        },
        async listModels({ sessionId, signal } = {}) {
            if (closed) throw new Error('ALA engine is closed.');
            const controller = new AbortController();
            const abort = () => controller.abort(signal.reason);
            signal?.addEventListener('abort', abort, { once: true });
            if (signal?.aborted) abort();
            let finish;
            const operation = { controller, done: new Promise((resolve) => { finish = resolve; }) };
            active.add(operation);
            try {
                controller.signal.throwIfAborted();
                const config = await configuration(sessionId, { ...process.env });
                controller.signal.throwIfAborted();
                // OpenCode takes seconds to start, so its list is reused while every input it
                // derives from is unchanged; any failure to establish that lists as before.
                const selection = { model: config.models[config.backend] || null, effort: config.efforts[config.backend] || null };
                // The caller's ceiling ends the wait here; RoboWork's own call keeps its longer timeout.
                const aborted = new Promise((_, reject) => {
                    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
                });
                const { models } = await Promise.race([
                    roboWork.call('robot_models', { robotId: config.robotId, agent: config.backend, cwd: config.cwd }, { timeoutMs: 90000 }),
                    aborted,
                ]);
                return { backend: config.backend, models, ...selection };
            } finally {
                signal?.removeEventListener('abort', abort);
                active.delete(operation);
                finish();
            }
        },
        async close() {
            closed = true;
            const operations = [...active];
            for (const operation of operations) operation.controller.abort(interrupted());
            await Promise.all(operations.map((operation) => operation.done));
        },
    });
}
