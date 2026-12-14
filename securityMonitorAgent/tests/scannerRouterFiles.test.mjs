// The client of the Router's `file` operation against a local server that hands bytes over through Ploinky's real
// fileResponse.mjs when it can be imported (FILE_RESPONSE.real), else through a faithful copy of its contract.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { createScratch } from '../lib/evidence.mjs';
import { OUTCOMES, SIZE_LIMITS, createRouterFiles, kindOf } from '../lib/routerFiles.mjs';
import { tempDir } from './helpers.mjs';
import {
    FILE_RESPONSE, createSigner, fakeSendFile, fileEntry, keyOf, sha256Of, startFileServer,
} from './scannerHelpers.mjs';

const ID = { pid: 4242, start: 777, gen: 1 };

async function setup(t, { entries = new Map(), idleMs = 30_000, clientIdleMs = 30_000, scratchLimit, maxFiles } = {}) {
    const directory = await tempDir(t, 'sm-routerfiles-');
    const server = await startFileServer(t, { entries, idleMs, ...(maxFiles ? { maxFiles } : {}) });
    const signer = createSigner();
    const scratch = createScratch({ dir: path.join(directory, 'scratch'), ...(scratchLimit ? { limitBytes: scratchLimit } : {}) });
    await scratch.ensure();
    const client = createRouterFiles({ env: server.env, signImpl: signer.sign, idleMs: clientIdleMs });
    const scratchFiles = async () => fs.readdir(scratch.dir);
    return { server, signer, scratch, client, scratchFiles, directory };
}

function fetchOf(world, entry, which = 'exe', id = ID, extra = {}) {
    return world.client.fetchVerified({ id, which, sha256: entry.sha256, scratch: world.scratch, ...extra });
}

test(`which hand-over code runs: ${FILE_RESPONSE.real ? 'the real fileResponse.mjs' : 'the fallback copy of its contract'}`, () => {
    assert.equal(typeof FILE_RESPONSE.sendFile, 'function');
    if (!FILE_RESPONSE.real) console.error('NOTE: Ploinky fileResponse.mjs not importable; using the fallback built from the contract');
});

test('a verified file arrives in a 0600 scratch file; the request carries exactly the contract fields and is signed over its bytes', async (t) => {
    const entry = fileEntry(Buffer.concat([Buffer.from('#!/bin/sh\n'), Buffer.alloc(200_000, 7)]));
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), entry]]) });
    const result = await fetchOf(world, entry);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.sha256, entry.sha256);
    assert.equal(result.bytes, entry.size);
    assert.equal(sha256Of(await fs.readFile(result.path)), entry.sha256);
    assert.equal((await fs.stat(result.path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(world.server.requests[0].body), { action: 'file', id: ID, which: 'exe', sha256: entry.sha256 });
    assert.equal(world.server.requests[0].path, '/api/edge/workspace-processes');
    assert.equal(world.server.requests[0].query, '');
    assert.equal(world.server.malformed, 0, 'signed over method, path, query and the exact body');
    assert.equal(world.signer.signed.length, 1);
    await t.test('the connection is released: no file slot stays taken', async () => {
        await until(() => world.server.open === 0);
    });
});

async function until(check, ms = 2000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('condition not reached in time');
}

test('an empty file is a valid file', async (t) => {
    const entry = fileEntry(Buffer.alloc(0));
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'script'), entry]]) });
    const result = await fetchOf(world, entry, 'script');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.bytes, 0);
});

test('bytes that do not have the requested fingerprint: the Router destroys the connection, and nothing stays in scratch', async (t) => {
    const entry = fileEntry('the bytes the Router holds');
    const asked = { ...entry, sha256: sha256Of('another file') };
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), entry]]) });
    const result = await fetchOf(world, asked);
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'unavailable', JSON.stringify(result));
    assert.deepEqual(await world.scratchFiles(), []);
});

test('a Router that sends other bytes under the right headers is caught by the client digest', async (t) => {
    const wanted = fileEntry('the file that was observed');
    const entry = {
        ...wanted,
        serve(_req, res) {
            const body = Buffer.from('the file that was observed'.replace('observed', 'obscured!'.slice(0, 8)));
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, 'ploinky-file-sha256': wanted.sha256 });
            res.end(body);
        },
    };
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), entry]]) });
    const result = await fetchOf(world, wanted);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'digest_mismatch');
    assert.equal(result.kind, 'unavailable');
    assert.deepEqual(await world.scratchFiles(), []);
});

test('a digest header that is not the requested fingerprint is refused before the body is read', async (t) => {
    const wanted = fileEntry('payload');
    const entry = {
        ...wanted,
        serve(_req, res) {
            res.writeHead(200, { 'Content-Length': wanted.size, 'ploinky-file-sha256': sha256Of('something else') });
            res.end(Buffer.from('payload'));
        },
    };
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), entry]]) });
    const result = await fetchOf(world, wanted);
    assert.equal(result.outcome, 'header_mismatch');
    assert.deepEqual(await world.scratchFiles(), []);
});

test('a missing Content-Length, a missing digest header and an encoded body are refused', async (t) => {
    const wanted = fileEntry('payload');
    const serve = (headers, body = Buffer.from('payload')) => (_req, res) => { res.writeHead(200, headers); res.end(body); };
    const entries = new Map([
        [keyOf({ ...ID, pid: 1 }, 'exe'), { ...wanted, serve: serve({ 'ploinky-file-sha256': wanted.sha256, 'Transfer-Encoding': 'chunked' }) }],
        [keyOf({ ...ID, pid: 2 }, 'exe'), { ...wanted, serve: serve({ 'Content-Length': 7 }) }],
        [keyOf({ ...ID, pid: 3 }, 'exe'), { ...wanted, serve: serve({ 'Content-Length': 7, 'Content-Encoding': 'gzip', 'ploinky-file-sha256': wanted.sha256 }) }],
    ]);
    const world = await setup(t, { entries });
    assert.equal((await fetchOf(world, wanted, 'exe', { ...ID, pid: 1 })).outcome, 'size_mismatch');
    assert.equal((await fetchOf(world, wanted, 'exe', { ...ID, pid: 2 })).outcome, 'header_mismatch');
    assert.equal((await fetchOf(world, wanted, 'exe', { ...ID, pid: 3 })).outcome, 'size_mismatch');
    assert.deepEqual(await world.scratchFiles(), []);
});

test('a connection destroyed before the last chunk, and an answer that ends early, are "scan unavailable"', async (t) => {
    const wanted = fileEntry(Buffer.alloc(300_000, 9));
    const half = wanted.size / 2;
    const entries = new Map([
        [keyOf({ ...ID, pid: 1 }, 'exe'), { ...wanted, serve(_req, res) { res.writeHead(200, { 'Content-Length': wanted.size, 'ploinky-file-sha256': wanted.sha256 }); res.write(Buffer.alloc(half, 9), () => res.destroy()); } }],
        [keyOf({ ...ID, pid: 2 }, 'exe'), { ...wanted, serve(_req, res) { res.writeHead(200, { 'Content-Length': wanted.size, 'ploinky-file-sha256': wanted.sha256 }); res.write(Buffer.alloc(half, 9), () => res.socket.end()); } }],
    ]);
    const world = await setup(t, { entries });
    for (const pid of [1, 2]) {
        const result = await fetchOf(world, wanted, 'exe', { ...ID, pid });
        assert.equal(result.ok, false, `pid ${pid}`);
        assert.equal(result.kind, 'unavailable', JSON.stringify(result));
    }
    assert.deepEqual(await world.scratchFiles(), []);
    await until(() => world.server.open === 0);
});

test('a stalled transfer is cut by the client idle limit and gives its slot back', async (t) => {
    const wanted = fileEntry(Buffer.alloc(300_000, 3));
    const entry = {
        ...wanted,
        serve(_req, res) { res.writeHead(200, { 'Content-Length': wanted.size, 'ploinky-file-sha256': wanted.sha256 }); res.write(Buffer.alloc(1000, 3)); },
    };
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), entry]]), clientIdleMs: 150 });
    const started = Date.now();
    const result = await fetchOf(world, wanted);
    assert.equal(result.outcome, 'idle_timeout');
    assert.equal(result.kind, 'unavailable');
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(await world.scratchFiles(), []);
    await until(() => world.server.open === 0);
});

test('the size limit is applied from the announced length, before a byte is read', async (t) => {
    const wanted = fileEntry(Buffer.alloc(5000, 1));
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'script'), wanted]]) });
    const result = await fetchOf(world, wanted, 'script', ID, { maxBytes: 4999 });
    assert.equal(result.outcome, 'too_large');
    assert.equal(result.kind, 'refused');
    assert.equal(SIZE_LIMITS.exe, 256 * 1024 * 1024);
    assert.equal(SIZE_LIMITS.script, 16 * 1024 * 1024);
    assert.deepEqual(await world.scratchFiles(), []);
    // At the limit it is accepted.
    assert.equal((await fetchOf(world, wanted, 'script', ID, { maxBytes: 5000 })).ok, true);
});

const REFUSALS = [
    // [status, code, outcome, kind]
    [409, 'version_changed', 'version_changed', 'program'],
    [404, 'unknown_program', 'unknown_program', 'program'],
    [409, 'monitoring_off', 'monitoring_off', 'off'],
    [403, 'restricted_location', 'restricted_location', 'refused'],
    [413, 'too_large', 'too_large', 'refused'],
    [503, 'reader_unavailable', 'reader_unavailable', 'retry'],
    [504, 'read_timeout', 'read_timeout', 'retry'],
    [503, 'edge_generation_changed', 'edge_generation_changed', 'busy'],
    [503, 'workspace_processes_unavailable', 'workspace_processes_unavailable', 'busy'],
    [429, 'too_many_files', 'too_many_files', 'busy'],
    [400, 'invalid_request', 'invalid_request', 'error'],
    [413, 'request_too_large', 'request_too_large', 'error'],
    // A 403 that is about the caller says nothing about the file.
    [403, 'caller_required', 'request_failed', 'error'],
    [403, 'access_denied', 'request_failed', 'error'],
    [401, 'unauthorized', 'request_failed', 'error'],
    [500, 'something_new', 'request_failed', 'error'],
];

for (const shape of ['code', 'error', 'ok-error', 'text']) {
    test(`every refusal is read from the body shape "${shape}" by its code, never by the status alone`, async (t) => {
        const wanted = fileEntry('x');
        const entries = new Map();
        REFUSALS.forEach(([status, code], index) => entries.set(keyOf({ ...ID, pid: 100 + index }, 'exe'), { ...wanted, refusal: { status, shape, code } }));
        const world = await setup(t, { entries });
        for (const [index, [status, code, outcome, kind]] of REFUSALS.entries()) {
            const result = await fetchOf(world, wanted, 'exe', { ...ID, pid: 100 + index });
            assert.equal(result.ok, false);
            // A plain text body carries no code: only the status is left, and a status alone never names a file problem.
            const [expectedOutcome, expectedKind] = shape === 'text' ? (status === 429 ? ['too_many_files', 'busy'] : ['request_failed', 'error']) : [outcome, kind];
            assert.equal(result.outcome, expectedOutcome, `${status} ${code}`);
            assert.equal(result.kind, expectedKind, `${status} ${code}`);
            assert.equal(result.status, status);
        }
        assert.deepEqual(await world.scratchFiles(), []);
    });
}

test('an unknown program answers 404 unknown_program and a 429 with no readable code is still "busy"', async (t) => {
    const wanted = fileEntry('x');
    const entries = new Map([[keyOf(ID, 'exe'), { ...wanted, serve(_req, res) { res.writeHead(429, { 'content-type': 'text/plain' }); res.end('slow down'); } }]]);
    const world = await setup(t, { entries });
    assert.equal((await fetchOf(world, wanted, 'exe', { ...ID, pid: 9 })).outcome, 'unknown_program');
    const busy = await fetchOf(world, wanted);
    assert.equal(busy.outcome, 'too_many_files');
    assert.equal(busy.kind, 'busy');
});

test('the fifth open transfer of a caller is answered 429 and passes once the others are cancelled; none of them leaks a slot', async (t) => {
    const wanted = fileEntry(Buffer.alloc(100_000, 5));
    const stall = (_req, res) => { res.writeHead(200, { 'Content-Length': wanted.size, 'ploinky-file-sha256': wanted.sha256 }); res.write(Buffer.alloc(100, 5)); };
    const entries = new Map();
    for (let i = 1; i <= 4; i += 1) entries.set(keyOf({ ...ID, pid: i }, 'exe'), { ...wanted, serve: stall });
    entries.set(keyOf({ ...ID, pid: 5 }, 'exe'), wanted);
    const world = await setup(t, { entries });
    const controllers = [1, 2, 3, 4].map(() => new AbortController());
    const running = controllers.map((controller, index) => fetchOf(world, wanted, 'exe', { ...ID, pid: index + 1 }, { signal: controller.signal }));
    await until(() => world.server.open === 4);
    const fifth = await fetchOf(world, wanted, 'exe', { ...ID, pid: 5 });
    assert.equal(fifth.outcome, 'too_many_files');
    assert.equal(fifth.kind, 'busy');
    for (const controller of controllers) controller.abort();
    const results = await Promise.all(running);
    assert.ok(results.every((result) => result.ok === false));
    await until(() => world.server.open === 0);
    const last = await fetchOf(world, wanted, 'exe', { ...ID, pid: 5 });
    assert.equal(last.ok, true);
    assert.deepEqual(await world.scratchFiles(), [last.name], 'only the accepted file is left; the four cancelled transfers left nothing');
});

test('malformed requests are refused locally and send nothing', async (t) => {
    const wanted = fileEntry('x');
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), wanted]]) });
    for (const bad of [
        { id: null, which: 'exe', sha256: wanted.sha256 },
        { id: { pid: 0, start: 1, gen: 1 }, which: 'exe', sha256: wanted.sha256 },
        { id: ID, which: 'path', sha256: wanted.sha256 },
        { id: ID, which: 'exe', sha256: 'ABC' },
        { id: { pid: 1, start: -1, gen: 1 }, which: 'exe', sha256: wanted.sha256 },
    ]) {
        const result = await world.client.fetchVerified({ ...bad, scratch: world.scratch });
        assert.equal(result.outcome, 'invalid_request');
    }
    assert.equal(world.server.requests.length, 0);
});

test('a full scratch area is "busy", a missing Router URL and a failing signer are errors, not statements about the file', async (t) => {
    const wanted = fileEntry(Buffer.alloc(2000, 1));
    const world = await setup(t, { entries: new Map([[keyOf(ID, 'exe'), wanted]]), scratchLimit: 1000 });
    const full = await fetchOf(world, wanted);
    assert.equal(full.outcome, 'scratch_full');
    assert.equal(full.kind, 'busy');
    const noUrl = createRouterFiles({ env: {}, signImpl: world.signer.sign });
    assert.equal((await noUrl.fetchVerified({ id: ID, which: 'exe', sha256: wanted.sha256, scratch: world.scratch })).kind, 'error');
    const badSigner = createRouterFiles({ env: world.server.env, signImpl: () => { throw new Error('no key'); } });
    const signed = await badSigner.fetchVerified({ id: ID, which: 'exe', sha256: wanted.sha256, scratch: world.scratch });
    assert.equal(signed.kind, 'error');
    assert.equal(world.server.requests.length, 1, 'only the scratch_full attempt reached the server');
});

test('every outcome has a kind, and the kinds are the ones the coordinator knows', () => {
    const kinds = new Set(['program', 'off', 'refused', 'retry', 'busy', 'unavailable', 'error']);
    for (const [outcome, kind] of Object.entries(OUTCOMES)) assert.ok(kinds.has(kind), `${outcome}: ${kind}`);
    assert.equal(kindOf('not-an-outcome'), 'error');
});

test('the fallback sendFile (built from the contract) behaves like the real one on the cases above', async (t) => {
    // Run the success and the digest-mismatch case against the fallback explicitly, so it stays a valid stand-in.
    const wanted = fileEntry(Buffer.alloc(150_000, 2));
    const asked = { ...wanted, sha256: sha256Of('not this') };
    const res = (sha) => new Promise((resolve) => {
        fakeSendFile(createFakeResponse(resolve), { stream: wanted.stream(), size: wanted.size }, sha, { idleMs: 1000, scheduler: { setTimeout, clearTimeout }, authorized: () => true });
    });
    const ok = await res(wanted.sha256);
    assert.equal(ok.destroyed, false);
    assert.equal(ok.bytes, wanted.size);
    const bad = await res(asked.sha256);
    assert.equal(bad.destroyed, true);
    assert.equal(bad.ended, false);
    assert.ok(bad.bytes < wanted.size, 'the last chunk is held back');
    t.diagnostic('fallback parity ok');
});

function createFakeResponse(resolve) {
    let bytes = 0;
    let ended = false;
    let destroyed = false;
    const response = new EventEmitter();
    Object.assign(response, {
        writableFinished: false,
        writeHead() {},
        write(chunk) { bytes += chunk.length; return true; },
        end(chunk) { if (chunk) bytes += chunk.length; ended = true; response.writableFinished = true; response.emit('finish'); response.emit('close'); resolve({ bytes, ended, destroyed }); },
        destroy() { if (destroyed) return; destroyed = true; response.emit('close'); resolve({ bytes, ended, destroyed }); },
    });
    Object.defineProperty(response, 'destroyed', { get: () => destroyed });
    return response;
}
