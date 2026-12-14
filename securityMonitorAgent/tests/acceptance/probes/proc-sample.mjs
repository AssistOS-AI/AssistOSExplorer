// Samples one process and every descendant of it from /proc, INSIDE the Box (fed on standard input by the driver):
//   podman container exec -i --user podman <box> node --input-type=module - '<json>' < proc-sample.mjs
// It reads /proc only and prints one JSON object. The Router's own `process.cpuUsage()` leaves out child processes, so A12
// needs this: the CPU of the process plus the reader helper plus every other child, over a stated time. A process that was
// reaped has its time in its parent's cutime/cstime, so the total over the live tree does not lose it.
//   { pid, seconds, everyMs, watchHelpers }
//     pid            the process to follow with its descendants (the Router, read by the driver from its pid file); optional
//     seconds        the measuring time
//     watchHelpers   also count the reader helper (python readerHelper.py) and its forked children at every sample
import fs from 'node:fs';

const spec = JSON.parse(process.argv[2] || '{}');
const root = Number(spec.pid) || 0;
const watchHelpers = spec.watchHelpers === true;
const seconds = Math.min(Math.max(Number(spec.seconds) || 10, 1), 3600);
const everyMs = Math.min(Math.max(Number(spec.everyMs) || 5000, 500), 60_000);
const CLK_TCK = 100;
const PAGE_KIB = 4;

function readCmd(pid) {
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').slice(0, 300); } catch { return ''; }
}

function readStat(pid) {
    try {
        const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
        return {
            pid,
            ppid: Number(fields[1]),
            ticks: Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]),
            rssKiB: Number(fields[21]) * PAGE_KIB,
            cmd: watchHelpers ? readCmd(pid) : '',
        };
    } catch { return null; }
}

function tree() {
    const all = new Map();
    for (const name of fs.readdirSync('/proc')) {
        if (!/^[0-9]+$/.test(name)) continue;
        const stat = readStat(Number(name));
        if (stat) all.set(stat.pid, stat);
    }
    const members = [];
    tree.all = all;
    if (!root || !all.has(root)) return members;
    const children = new Map();
    for (const stat of all.values()) {
        if (!children.has(stat.ppid)) children.set(stat.ppid, []);
        children.get(stat.ppid).push(stat);
    }
    const queue = [all.get(root)];
    while (queue.length) {
        const current = queue.shift();
        members.push(current);
        for (const child of children.get(current.pid) || []) queue.push(child);
    }
    return members;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const samples = [];
let rssPeakKiB = 0;
let treeRssPeakKiB = 0;
let descendantsMax = 0;
let helperMax = 0;
let helperChildrenMax = 0;
const started = Date.now();
for (;;) {
    const members = tree();
    if (watchHelpers) {
        const helpers = [...tree.all.values()].filter((stat) => stat.cmd.includes('readerHelper.py'));
        const ids = new Set(helpers.map((stat) => stat.pid));
        helperMax = Math.max(helperMax, helpers.length);
        helperChildrenMax = Math.max(helperChildrenMax, helpers.filter((stat) => ids.has(stat.ppid)).length);
    }
    if (root && !members.length) { samples.push({ t: Date.now() - started, gone: true }); break; }
    const ticks = members.reduce((sum, member) => sum + member.ticks, 0);
    const treeRss = members.reduce((sum, member) => sum + member.rssKiB, 0);
    const rootRss = members.length ? members[0].rssKiB : 0;
    rssPeakKiB = Math.max(rssPeakKiB, rootRss);
    treeRssPeakKiB = Math.max(treeRssPeakKiB, treeRss);
    descendantsMax = Math.max(descendantsMax, Math.max(members.length - 1, 0));
    samples.push({ t: Date.now() - started, ticks, rootRssKiB: rootRss, treeRssKiB: treeRss, members: members.length });
    if (Date.now() - started >= seconds * 1000) break;
    await sleep(everyMs);
}
const first = samples[0];
const last = samples[samples.length - 1];
const result = {
    pid: root, gone: Boolean(last.gone), samples: samples.length, descendantsMax,
    rssStartKiB: first.rootRssKiB ?? null, rssPeakKiB, rssEndKiB: last.rootRssKiB ?? null,
    treeRssStartKiB: first.treeRssKiB ?? null, treeRssPeakKiB, treeRssEndKiB: last.treeRssKiB ?? null,
    helperMax, helperChildrenMax,
};
if (root && !result.gone && samples.length > 1) {
    const elapsed = (last.t - first.t) / 1000;
    result.elapsedSeconds = elapsed;
    result.cpuPercentOfOneCore = ((last.ticks - first.ticks) / CLK_TCK / elapsed) * 100;
    result.assumedClockTicksPerSecond = CLK_TCK;
}
process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(0));
