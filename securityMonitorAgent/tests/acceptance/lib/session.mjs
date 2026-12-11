// A signed-in browser session for the administrator tools and the Marketplace, built from the same pieces the smoke gates
// use: tests/smoke/lib/auth.mjs `signIn` (the account comes from the same SMOKE_* variables), lib/mcp.mjs
// `callAgentToolViaRouter` for a tool call with the browser proof, and the /auth/token proof the Marketplace needs
// (the way lib/hardware-limits-evidence.mjs `createHardwareApi` and explorer authApi.js `fetchMarketplaceProof` do it).
// The proof stays inside this object: no result and no evidence carries it.
//
// Playwright must already be installed in tests/smoke (`npm ci` there is the owner's step); this module installs nothing.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MONITOR_AGENT = 'securityMonitorAgent';
export const MARKETPLACE_AGENTS = '/api/marketplace/agents';

let smokeModules = null;

async function loadSmoke(config) {
    if (smokeModules) return smokeModules;
    // lib/config.mjs reads these once, when it is first imported.
    process.env.SMOKE_BASE_URL = config.baseUrl;
    process.env.SMOKE_BOX_BASE_URL = config.baseUrl;
    process.env.SMOKE_ARTIFACT_DIR = path.join(config.runDir, 'smoke-artifacts');
    process.env.SMOKE_RUN_ID = config.runId;
    process.env.SMOKE_DEPLOYMENT_MODE = 'box';
    const requireFromSmoke = createRequire(path.join(config.smokeDir, 'package.json'));
    let playwright;
    try {
        playwright = requireFromSmoke('playwright');
    } catch {
        throw new Error('Playwright is not installed in tests/smoke. Run `npm ci` and `npm run install:browsers` there first; this run installs nothing.');
    }
    const load = (name) => import(pathToFileURL(path.join(config.smokeDir, 'lib', name)).href);
    const [{ smokeConfig }, { signIn }, { callAgentToolViaRouter }] = await Promise.all([load('config.mjs'), load('auth.mjs'), load('mcp.mjs')]);
    smokeModules = { chromium: playwright.chromium, smokeConfig, signIn, callAgentToolViaRouter };
    return smokeModules;
}

function proofOf(payload) {
    const control = payload?.adminControl !== undefined;
    const proof = control ? payload.adminControl : payload?.browserMutation;
    const csrfToken = String(proof?.csrfToken || '').trim();
    const origin = String(proof?.origin || '').trim();
    if (payload?.ok !== true || !origin || !csrfToken) throw new Error('the session offers no mutation proof');
    return { origin, csrfToken, header: control ? 'x-ploinky-csrf-token' : 'x-ploinky-browser-csrf-token' };
}

async function bodyOf(response) {
    const text = await response.text();
    try { return JSON.parse(text); } catch { return { raw: String(text).slice(0, 400) }; }
}

// role: 'admin' (the primary account) or 'user' (the secondary, non-administrator account).
export async function openSession(config, { role = 'admin' } = {}) {
    const { chromium, smokeConfig, signIn, callAgentToolViaRouter } = await loadSmoke(config);
    const account = role === 'admin' ? smokeConfig.primaryUser : smokeConfig.secondaryUser;
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ baseURL: config.baseUrl, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    try {
        await signIn(page, account, '/');
    } catch (error) {
        await browser.close().catch(() => {});
        throw new Error(`sign-in as the ${role} account failed: ${error?.message || error}`);
    }
    const session = {
        role,
        page,
        async identity() {
            const response = await page.request.get('/auth/token', { headers: { accept: 'application/json', connection: 'close' }, maxRetries: 0 });
            const payload = await bodyOf(response);
            const user = payload?.user || {};
            return { status: response.status(), username: String(user.username || ''), roles: Array.isArray(user.roles) ? user.roles.map(String) : [] };
        },
        // A tool answer, or a thrown Error when the Router or the agent refused.
        async tool(name, args = {}, agent = MONITOR_AGENT) {
            return callAgentToolViaRouter(page, { agent, tool: name, args });
        },
        // Never throws for a refusal: { ok: true, value } or { ok: false, error }.
        async toolOutcome(name, args = {}, agent = MONITOR_AGENT) {
            try {
                const value = await callAgentToolViaRouter(page, { agent, tool: name, args });
                if (value && typeof value === 'object' && value.ok === false) return { ok: false, error: String(value.message || value.error || 'refused') };
                return { ok: true, value };
            } catch (error) {
                return { ok: false, error: String(error?.message || error) };
            }
        },
        async marketplaceAgents() {
            const response = await page.request.get(MARKETPLACE_AGENTS, { headers: { accept: 'application/json', connection: 'close' }, maxRetries: 0 });
            if (!response.ok()) throw new Error(`Marketplace listing failed: ${response.status()}`);
            return (await bodyOf(response))?.marketplace?.agents;
        },
        // POST /api/marketplace/agents with the proof. `withProof: false` sends no proof (a refusal control).
        async marketplace(body, { withProof = true } = {}) {
            let proof = null;
            if (withProof) {
                const response = await page.request.get('/auth/token', { headers: { accept: 'application/json', connection: 'close' }, maxRetries: 0 });
                proof = proofOf(await bodyOf(response));
            }
            const response = await page.request.post(MARKETPLACE_AGENTS, {
                data: JSON.stringify(body),
                headers: {
                    'content-type': 'application/json', accept: 'application/json', connection: 'close',
                    ...(proof ? { origin: proof.origin, [proof.header]: proof.csrfToken } : {}),
                },
                maxRetries: 0,
                timeout: 5 * 60_000,
            });
            return { status: response.status(), body: await bodyOf(response) };
        },
        async close() {
            await browser.close().catch(() => {});
        },
    };
    return session;
}
