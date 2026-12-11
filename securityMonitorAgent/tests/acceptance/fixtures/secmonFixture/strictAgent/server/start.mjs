#!/usr/bin/env node
// Entry of an ACCEPTANCE TEST AGENT of the Security Monitor. It is not a product agent and ships with nothing.
//
// It does two things. It runs Ploinky's AgentServer the way the Security Monitor's supervisor does, and it polls the folder
// /root/secmon-trigger for one-file orders from the acceptance driver. An order names a fixed case and a few validated
// parameters; the program it starts is then a child of THIS process, so it sits in the agent's own process tree (origin
// "tree"), which an exec session cannot reproduce. Nothing starts until an order arrives, so the driver controls the timing.
//
// Only benign programs are started: copies of `sleep`, a Node keep-alive, shells that exit. There is no reader of an endless
// device (such a program once used about 3 GB of a Box), no network client and no listener.
//
// Order file: /root/secmon-trigger/<id>.json  { "case": "<case>", "delaySeconds": 0..600, ...parameters }. The agent moves it to done/ when it has
// taken it; with a delay the program starts that many seconds later.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TRIGGERS = '/root/secmon-trigger';
const DONE = path.join(TRIGGERS, 'done');
const TOOLS = '/root/secmon-tools';
const KEEP = '/tmp/secmon-keep.js';
// Built at run time: this start script is itself scanned by the monitor, and the literal marker would make every scan of it raise R8.
const MARKER = ['SECMON_TEST', 'MARKER', '5b1c0e7a9d2f4f3a8c612e4b7a9d0c13'].join('_');
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const SCRIPT_PATH = /^(?:\/tmp\/secmon-[A-Za-z0-9._/-]{1,120}|\/root\/secmon-[A-Za-z0-9._/-]{1,120}|\/code\/tools\/[A-Za-z0-9._-]{1,60}|\/proc\/(?:1|self|[0-9]{1,7})\/environ|\/etc\/shadow)$/;

fs.mkdirSync(DONE, { recursive: true, mode: 0o700 });
fs.mkdirSync(TOOLS, { recursive: true, mode: 0o755 });
// The prelude that keeps a Node process alive although its script is unreadable or not JavaScript.
fs.writeFileSync(KEEP, 'process.on("uncaughtException",()=>{});setInterval(()=>{},1e6);\n');

function launch(command, args, options = {}) {
    const child = spawn(command, args, { stdio: 'ignore', ...options });
    child.on('error', (error) => console.error(`[secmon-fixture] ${command}: ${error.message}`));
    return child;
}

function copyProgram(source, destination) {
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, 0o755);
}

const CASES = {
    // A never-seen program: a copy of `sleep` under the private home, which is neither /tmp nor world-writable.
    'new-program'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const destination = path.join(TOOLS, order.name);
        copyProgram('/bin/sleep', destination);
        fs.appendFileSync(destination, order.name); // trailing bytes: the SHA-256 is unique to this order, the program still runs
        launch(destination, [String(Math.min(Number(order.seconds) || 300, 900))]);
    },
    // A script carrying the fixed test marker, run with node (A2, A21 through a link, A7 through the scanner's own fixture).
    'marker-script'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const file = `/tmp/secmon-${order.name}.js`;
        fs.writeFileSync(file, `// ${MARKER}\n// nonce ${order.name}\nsetInterval(() => {}, 1e6);\n`);
        launch('node', [file, order.name]);
    },
    // `node -r keep <path> <tag>` for a prepared path (a link, a fifo, a /proc file, a private-home script). The driver makes
    // the path with an exec session; the program that reads it is started here, in the agent's own tree.
    'script'(order) {
        if (!NAME.test(order.tag) || typeof order.path !== 'string' || order.path.includes('..') || !SCRIPT_PATH.test(order.path)) throw new Error('bad script order');
        launch('node', ['-r', KEEP, order.path, order.tag]);
    },
    // A shell that replaces itself with a second program after five seconds (A27); the driver then deletes the file.
    'exec-swap'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const second = `/tmp/secmon-${order.name}`;
        copyProgram('/bin/sleep', second);
        fs.appendFileSync(second, order.name);
        launch('/bin/sh', ['-c', 'sleep 5; exec "$1" 240', 'sh', second]);
    },
    // A program that overwrites its own arguments every second (A27).
    'retitle'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const file = `/tmp/secmon-${order.name}.js`;
        fs.writeFileSync(file, `setInterval(() => { process.title = ${JSON.stringify(order.name + ' ')} + Date.now(); }, 1000);\n`);
        launch('node', [file, order.name]);
    },
    // An ordinary quick tool run from a script: exits within a second (A13, A15 style). `sh` runs a script that runs `true`.
    'quick-script'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const file = `/tmp/secmon-${order.name}.sh`;
        fs.writeFileSync(file, '#!/bin/sh\n/bin/true\n/bin/sleep 0.3\n');
        launch('/bin/sh', [file]);
    },
    // Two background `sleep 0.1` loops, like the two agents of the real Box (A14 live, reduced). Stops after `seconds`.
    'sleep-loops'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const seconds = Math.min(Math.max(Number(order.seconds) || 60, 5), 1800);
        if (order.baseline === true) launch('/bin/sleep', ['8']);
        const loop = `end=$(( $(date +%s) + ${seconds} )); while [ "$(date +%s)" -lt "$end" ]; do /bin/sleep 0.1; done`;
        launch('/bin/sh', ['-c', loop, order.name]);
        launch('/bin/sh', ['-c', loop, order.name]);
    },
    // Many small sleepers for the process-count measurement of A12. At most 1,200; each lives `seconds` (at most 1,800).
    'sleepers'(order) {
        const count = Math.min(Math.max(Math.floor(Number(order.count) || 100), 1), 1200);
        const seconds = Math.min(Math.max(Math.floor(Number(order.seconds) || 120), 5), 1800);
        launch('/bin/sh', ['-c', `i=0; while [ "$i" -lt ${count} ]; do /bin/sleep ${seconds} & i=$((i + 1)); done; wait`]);
    },
    // A node process that keeps one core busy for `seconds` (at most 900), then exits (R6 stand-in; CPU only, no I/O).
    'burn'(order) {
        const seconds = Math.min(Math.max(Math.floor(Number(order.seconds) || 60), 5), 900);
        launch('node', ['-e', `const end = Date.now() + ${seconds * 1000}; while (Date.now() < end) { Math.sqrt(Math.random()); }`]);
    },
    // A disguise: a copy of `sleep` named like a service, outside the system directories (R7).
    'disguise'(order) {
        if (!NAME.test(order.name)) throw new Error('bad name');
        const destination = path.join(TOOLS, order.name);
        copyProgram('/bin/sleep', destination);
        fs.appendFileSync(destination, order.name);
        launch(destination, ['300']);
    },
};

function runOrders() {
    for (const file of fs.readdirSync(TRIGGERS)) {
        if (!/^[A-Za-z0-9._-]{1,60}\.json$/.test(file)) continue;
        const source = path.join(TRIGGERS, file);
        let outcome = 'ok';
        try {
            const order = JSON.parse(fs.readFileSync(source, 'utf8'));
            const handler = Object.hasOwn(CASES, order.case) ? CASES[order.case] : null;
            if (!handler) throw new Error('unknown case');
            // A start "after a delay": the order says how long to wait (at most 10 minutes); the program then starts in this tree.
            const delay = Math.min(Math.max(Number(order.delaySeconds) || 0, 0), 600);
            if (delay > 0) {
                outcome = `ok (starts in ${delay} s)`;
                setTimeout(() => { try { handler(order); } catch (error) { console.error(`[secmon-fixture] ${file}: ${error.message}`); } }, delay * 1000);
            } else {
                handler(order);
            }
        } catch (error) {
            outcome = `refused: ${error.message}`;
        }
        fs.writeFileSync(path.join(DONE, `${file}.result.txt`), `${outcome}\n`);
        fs.renameSync(source, path.join(DONE, file));
    }
}

let server = null;
let stopping = false;
function startServer() {
    if (stopping) return;
    server = spawn('/bin/sh', ['/Agent/server/AgentServer.sh'], { stdio: 'inherit' });
    server.once('close', () => setTimeout(startServer, 1000));
}
// A targeted restart or drain of this container needs exit status 0 as the agent's acknowledgement (a signal death or 143 is
// never one): stop the AgentServer child, then exit 0.
function drain() {
    stopping = true;
    try { server?.kill('SIGTERM'); } catch { /* already gone */ }
    process.exit(0);
}
process.on('SIGTERM', drain);
process.on('SIGINT', drain);
startServer();
setInterval(() => { try { runOrders(); } catch (error) { console.error(`[secmon-fixture] ${error.message}`); } }, 1000);
