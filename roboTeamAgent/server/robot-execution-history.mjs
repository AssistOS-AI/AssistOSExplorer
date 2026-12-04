import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { availabilityFailure } from './availability-failure.mjs';
import { safeFailureMessage } from './robot-ala-failures.mjs';

const terminal = new Set(['completed', 'failed', 'paused', 'terminated']);
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

export class RobotExecutionHistory {
    constructor(file) { this.file = file; }
    initialize() {
        if (this.db) return;
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        if (fs.lstatSync(path.dirname(this.file)).isSymbolicLink() || (fs.existsSync(this.file) && fs.lstatSync(this.file).isSymbolicLink())) throw new Error('Unsafe execution history path');
        this.db = new DatabaseSync(this.file);
        this.db.function('history_lower', { deterministic: true }, value => String(value || '').toLowerCase());
        fs.chmodSync(this.file, 0o600);
        this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS executions (sequence INTEGER PRIMARY KEY AUTOINCREMENT, robot_id TEXT NOT NULL,
                task_id TEXT NOT NULL, ala_error INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL, UNIQUE(robot_id, task_id));
            CREATE INDEX IF NOT EXISTS executions_robot ON executions(robot_id, sequence DESC);
            CREATE TABLE IF NOT EXISTS seen_errors (robot_id TEXT NOT NULL, task_id TEXT NOT NULL, principal TEXT NOT NULL,
                PRIMARY KEY(robot_id, task_id, principal), FOREIGN KEY(robot_id, task_id) REFERENCES executions(robot_id, task_id) ON DELETE CASCADE);`);
    }
    record(input, { onlyMissing = false } = {}) {
        if (!input.robotId || !input.taskId) return;
        this.initialize();
        const row = this.db.prepare('SELECT record FROM executions WHERE robot_id=? AND task_id=?').get(input.robotId, input.taskId);
        const previous = row ? JSON.parse(row.record) : null;
        if (onlyMissing && previous) return;
        const native = availabilityFailure(input.failure);
        const now = new Date().toISOString();
        const record = { ...previous, taskId: input.taskId, robotId: input.robotId,
            occurredAt: previous?.occurredAt || input.occurredAt || now,
            state: previous?.endedAt && terminal.has(previous.state) && input.state && !terminal.has(input.state)
                ? previous.state : input.state || previous?.state || 'queued',
            agent: input.agent || native?.agent || previous?.agent || null,
            workflow: input.workflow || previous?.workflow || null,
            ...(input.endedAt ? { endedAt: input.endedAt } : {}),
            ...(input.replacementStatus ? { replacementStatus: input.replacementStatus } : {}),
            ...(input.error && !previous?.category ? { message: safeFailureMessage(input.error) } : {}),
            ...(native ? { category: native.category, message: safeFailureMessage(input.error) } : {}),
            ...(input.replacement ? { replacement: input.replacement } : {}) };
        if (record.replacement) record.replacementStatus = 'replaced';
        const serialized = JSON.stringify(record);
        if (row?.record === serialized) return;
        this.db.prepare(`INSERT INTO executions(robot_id,task_id,ala_error,record) VALUES(?,?,?,?)
            ON CONFLICT(robot_id,task_id) DO UPDATE SET ala_error=excluded.ala_error,record=excluded.record`)
            .run(input.robotId, input.taskId, record.category ? 1 : 0, serialized);
    }
    summary(robotId, principal) {
        this.initialize();
        return this.db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(e.ala_error=1 AND NOT EXISTS
            (SELECT 1 FROM seen_errors s WHERE s.robot_id=e.robot_id AND s.task_id=e.task_id AND s.principal=?)),0) AS unseenCount
            FROM executions e WHERE e.robot_id=?`).get(principal, robotId);
    }
    list(robotId, principal, cursor = null, limit = 10, query = '') {
        if (cursor !== null && (!/^\d+$/.test(String(cursor)) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < 1)) throw invalid('Invalid history cursor');
        if (typeof query !== 'string' || query.length > 200) throw invalid('Invalid workflow search');
        const search = query.trim().toLowerCase();
        this.initialize();
        const rows = this.db.prepare(`SELECT e.sequence,e.record,e.ala_error,EXISTS
            (SELECT 1 FROM seen_errors s WHERE s.robot_id=e.robot_id AND s.task_id=e.task_id AND s.principal=?) AS seen
            FROM executions e WHERE e.robot_id=? AND e.sequence<?
            AND (?='' OR instr(history_lower(json_extract(e.record,'$.workflow.name')),?)>0)
            ORDER BY e.sequence DESC LIMIT ?`)
            .all(principal, robotId, cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor), search, search, limit + 1);
        const page = rows.slice(0, limit);
        return { ...this.summary(robotId, principal), entries: page.map(row => ({ ...JSON.parse(row.record), unseen: row.ala_error === 1 && !row.seen })),
            nextCursor: rows.length > limit ? String(page.at(-1).sequence) : null };
    }
    markSeen(robotId, principal, taskIds) {
        if (!Array.isArray(taskIds) || !taskIds.length || taskIds.length > 100
            || taskIds.some(id => typeof id !== 'string' || !id || id.length > 128)) throw invalid('Expected 1 to 100 task IDs');
        this.initialize();
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const insert = this.db.prepare(`INSERT OR IGNORE INTO seen_errors(robot_id,task_id,principal)
                SELECT robot_id,task_id,? FROM executions WHERE robot_id=? AND task_id=? AND ala_error=1`);
            for (const id of taskIds) insert.run(principal, robotId, id);
            this.db.exec('COMMIT');
        } catch (error) { this.db.exec('ROLLBACK'); throw error; }
        return this.summary(robotId, principal);
    }
    syncFlow(flow, { recover = false } = {}) {
        for (const phase of flow.instances) {
            const workflow = { id: flow.id, name: flow.workflowName || flow.graph.name, instanceId: phase.id,
                phaseName: flow.graph.tasks.find(node => node.id === phase.taskId)?.name || phase.taskId };
            const attempts = phase.availabilityAttempts || [];
            for (let index = 0; index < attempts.length; index++) {
                const attempt = attempts[index];
                const next = attempts[index + 1] || (phase.runtimeTaskId !== attempt.runtimeTaskId ? phase : null);
                const replacement = next?.robotId && next?.runtimeTaskId
                    ? { robotId: next.robotId, robotName: next.robotName, taskId: next.runtimeTaskId } : null;
                this.record({ robotId: attempt.robotId, taskId: attempt.runtimeTaskId, workflow, state: 'failed', failure: attempt.failure,
                    occurredAt: attempt.endedAt || flow.createdAt, endedAt: attempt.endedAt,
                    error: `Native coding agent account failure (${attempt.failure?.category || 'unavailable'}). The original diagnostic was not retained.`,
                    replacementStatus: 'none', replacement }, { onlyMissing: true });
                // Recover a replacement link even if the controller stopped between dispatch and its history write.
                if (replacement) this.record({ robotId: attempt.robotId, taskId: attempt.runtimeTaskId, replacement });
            }
            if (!phase.robotId || !phase.runtimeTaskId) continue;
            this.record({ robotId: phase.robotId, taskId: phase.runtimeTaskId, workflow, state: phase.state,
                agent: phase.codingAgent, occurredAt: recover ? phase.startedAt || flow.createdAt : flow.updatedAt,
                endedAt: terminal.has(phase.state) ? phase.endedAt || flow.finishedAt : null, error: phase.error });
        }
    }
    deleteRobot(robotId) { this.initialize(); this.db.prepare('DELETE FROM executions WHERE robot_id=?').run(robotId); }
    close() { this.db?.close(); this.db = null; }
}
