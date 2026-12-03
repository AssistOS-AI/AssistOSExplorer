import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  acknowledgeExactPageDiagnostics,
  assertPageDiagnosticsClean,
  attachPageDiagnostics,
  checkpointPageDiagnostics,
  closePageDiagnosticsCheckpoint,
  expect,
  test,
} from '../lib/fixtures.mjs';
import { requireRealSignIns } from '../lib/session-reuse.mjs';
import { assertDistinctAuthenticatedPrincipals, hasAuthenticatedSession, readAuthenticatedPrincipal, signIn } from '../lib/auth.mjs';
import { USERPERSISTO_LOGIN_PATH } from '../lib/auth-wizard.mjs';
import { acknowledgeRouterRecovery, armRouterRecoveryObservation, finalizeRouterRecoveryFailure, captureRouterRecoveryAuthentication, RouterRecoveryProofError } from '../lib/webtty-router-recovery.mjs';
import { cleanupWebttyTerminals, requireDetachedShell, registerCreatedTerminal } from '../lib/webtty-terminal-cleanup.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { diagnosticEventSignature } from '../lib/diagnostic-ledger.mjs';
import { createReadinessDiagnostics, withFailureArtifact } from '../lib/readiness-diagnostics.mjs';
import { assertExplorerDirectory, openExplorer } from '../lib/explorer.mjs';
import { resolvePloinkyExecutable } from '../lib/ploinky-executable.mjs';
import { liveSessionsPanel, LIVE_SESSIONS_PAGE_FRAME } from '../lib/live-sessions.mjs';
import {
  captureNestedPodmanEventCursor,
  collectAgentProcessRows,
  collectExactAgentState,
  collectExactRoutingServerIdentity,
  collectNestedContainerEvents,
  collectWebttyRuntimeEvidence,
  collectWebttyRecoveryDirectoryState,
  crashExactRoutingServer,
  requireAgentEvidence,
  resolveWebttyBoxEndpoint,
} from '../lib/webtty-runtime-evidence.mjs';

const execFileAsync = promisify(execFile);

const explorerFiniteRequests = new WeakMap();

async function observeExplorerPluginReadiness(page) {
  const pending = new Set();
  const observation = { pending, started: 0 };
  explorerFiniteRequests.set(page, observation);
  page.on('request', (request) => {
    observation.started += 1;
    pending.add(request);
  });
  page.on('requestfinished', (request) => pending.delete(request));
  page.on('requestfailed', (request) => pending.delete(request));
  page.on('response', (response) => {
    // A confirmed SSE response intentionally has no finite body. Every other
    // request stays pending through its body, including auth and image loads
    // started by plugins outside the presenter's render promise.
    const contentType = response.headers()['content-type']?.split(';')[0].trim().toLowerCase();
    if (response.ok() && contentType === 'text/event-stream') pending.delete(response.request());
  });
  await page.addInitScript(() => {
    window.__e2eWebttyExplorerPluginsReady = false;
    window.addEventListener('assistos:runtime-plugins-updated', (event) => {
      if (event.detail?.phase === 'ready') window.__e2eWebttyExplorerPluginsReady = true;
    });
  });
}

async function waitForExplorerPluginRender(page, timeout = smokeConfig.timeouts.navigation) {
  // Shell readiness intentionally precedes plugin discovery. The ready event
  // starts mounting; its presenter promise covers component HTML/CSS/modules
  // and stays non-null until the current (possibly queued) render settles.
  const observation = explorerFiniteRequests.get(page);
  if (!observation) throw new Error('Explorer request observation must start before navigation.');
  await expect.poll(async () => {
    if (observation.pending.size) return false;
    const started = observation.started;
    const rendered = await page.evaluate(async () => {
      // Body completion may queue a follow-up fetch or an image render. Cross
      // the next render turn before sampling readiness, then reject this sample
      // if any request started in that interval. No fixed quiet sleep is used.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!window.__e2eWebttyExplorerPluginsReady) return false;
      const presenter = document.querySelector('file-exp')?.webSkelPresenter;
      return Boolean(presenter) && !presenter.__appPluginRenderPromise;
    });
    return rendered && observation.pending.size === 0 && observation.started === started;
  }, {
    timeout,
    message: 'Explorer plugin rendering and finite response bodies must settle before navigation',
  }).toBe(true);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function requireLocalWorkspaceFixture() {
  if (!smokeConfig.workspaceRoot) {
    throw new Error('SMOKE_WORKSPACE_ROOT is required for the WebTTY core release gate.');
  }
  const baseURL = new URL(smokeConfig.baseURL);
  if (baseURL.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(baseURL.hostname)) {
    throw new Error('The WebTTY core release gate requires a loopback HTTP SMOKE_BASE_URL.');
  }

  const workspaceRoot = fs.realpathSync(smokeConfig.workspaceRoot);
  const fixtureRunId = crypto.createHash('sha256')
    .update(smokeConfig.runId)
    .digest('hex')
    .slice(0, 16);
  const fixtureName = `webtty-smoke-${fixtureRunId}`;
  const fixtureRoot = path.resolve(workspaceRoot, fixtureName);
  const relativeFixture = path.relative(workspaceRoot, fixtureRoot);
  if (!relativeFixture || relativeFixture.startsWith(`..${path.sep}`) || path.isAbsolute(relativeFixture)) {
    throw new Error('The WebTTY smoke fixture did not resolve beneath SMOKE_WORKSPACE_ROOT.');
  }
  if (fs.existsSync(fixtureRoot)) {
    throw new Error(`The run-scoped WebTTY smoke fixture already exists: ${fixtureName}`);
  }

  const nestedRoot = path.join(fixtureRoot, 'nested-folder');
  fs.mkdirSync(nestedRoot, { recursive: true });
  const hostMarker = `host-${crypto.randomUUID()}`;
  const browserMarker = `browser-${crypto.randomUUID()}`;
  const agentBrowserMarker = `agent-${crypto.randomUUID()}`;
  const readOnlyRefusedMarker = `read-only-refused-${crypto.randomUUID()}`;
  const readOnlySucceededMarker = `read-only-succeeded-${crypto.randomUUID()}`;
  const readOnlyProbeName = `.webtty-read-only-probe-${crypto.randomUUID()}`;
  fs.writeFileSync(path.join(nestedRoot, 'host-marker.txt'), `${hostMarker}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(nestedRoot, 'read-only-refused-marker.txt'), `${readOnlyRefusedMarker}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(nestedRoot, 'read-only-succeeded-marker.txt'), `${readOnlySucceededMarker}\n`, { mode: 0o600 });
  return Object.freeze({
    workspaceRoot,
    fixtureRoot,
    parentDirectoryPath: `/${fixtureName}`,
    nestedDirectoryPath: `/${fixtureName}/nested-folder`,
    explorerHash: `file-exp/${encodeURIComponent(fixtureName)}`,
    relativeDirectory: `${fixtureName}/nested-folder`,
    nestedRoot,
    hostMarker,
    browserMarker,
    agentBrowserMarker,
    readOnlyRefusedMarker,
    readOnlySucceededMarker,
    readOnlyProbeName,
  });
}

function requirePinnedRuntimeBinding() {
  const boxEndpoint = resolveWebttyBoxEndpoint({
    baseURL: smokeConfig.baseURL,
    boxBaseURL: process.env.SMOKE_BOX_BASE_URL || smokeConfig.baseURL,
  });
  const expectedContainerName = String(process.env.SMOKE_PLOINKY_BOX_CONTAINER || '').trim();
  const expectedImageId = String(process.env.SMOKE_EXPECT_BOX_IMAGE_ID || '').trim();
  const expectedImageRef = String(process.env.SMOKE_EXPECT_BOX_IMAGE_REF || '').trim();
  if (!expectedContainerName || !expectedImageId || !expectedImageRef) {
    throw new Error(
      'The WebTTY core release gate requires SMOKE_PLOINKY_BOX_CONTAINER, '
      + 'SMOKE_EXPECT_BOX_IMAGE_ID, and SMOKE_EXPECT_BOX_IMAGE_REF.',
    );
  }
  const ploinkyExecutable = fs.realpathSync(resolvePloinkyExecutable());
  const expectedPloinkySource = fs.realpathSync(path.resolve(path.dirname(ploinkyExecutable), '..'));
  return Object.freeze({
    boxBaseURL: boxEndpoint.baseURL,
    expectedContainerName,
    expectedImageId,
    expectedImageRef,
    expectedPloinkySource,
    requireFreshImage: false,
  });
}

async function browserMutation(page, pathname, { method = 'POST', body, refreshProof = false } = {}) {
  return page.evaluate(async ({ requestPath, requestMethod, requestBody, refreshFirst }) => {
    // The proof cookie is bound to the edge generation and is re-issued only by an authenticated request.
    // Like the WebTTY client's confirmed Kill, a caller that follows a restart refreshes it first.
    if (refreshFirst) await fetch('/webtty/live-sessions', { credentials: 'same-origin', cache: 'no-store' });
    const csrf = document.cookie
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('ploinky_browser_csrf='))
      ?.slice('ploinky_browser_csrf='.length) || '';
    const response = await fetch(requestPath, {
      method: requestMethod,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Ploinky-Browser-CSRF-Token': csrf,
      },
      body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
    });
    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch {}
    return { status: response.status, payload, text };
  }, { requestPath: pathname, requestMethod: method, requestBody: body, refreshFirst: refreshProof });
}

function expectedHttpFailureDiagnostics(pathname, { method = 'POST', status } = {}) {
  // The only 409 allowed is the robot environment's first-Open preparation answer on its prepare route (T5).
  const preparing = status === 409 && method === 'POST' && /\/api\/terminal-profiles\/[^/]+\/prepare$/.test(pathname);
  if (status !== 404 && !preparing) throw new Error('the WebTTY negative diagnostic proof only permits exact 404 responses');
  const url = new URL(pathname, smokeConfig.baseURL).toString();
  return [
    diagnosticEventSignature({ kind: 'response', type: 'error', status, url, method }),
    diagnosticEventSignature({
      kind: 'console',
      type: 'error',
      text: `Failed to load resource: the server responded with a status of ${status} (${status === 409 ? 'Conflict' : 'Not Found'})`,
      location: { url },
    }),
  ];
}

function expectedDiscoveryCancellationDiagnostics(discoveryId) {
  const pathname = `/webtty/target-discoveries/${encodeURIComponent(discoveryId)}`;
  return expectedHttpFailureDiagnostics(pathname, { method: 'DELETE', status: 404 });
}

function waitForExact404Console(page, pathname) {
  const url = new URL(pathname, smokeConfig.baseURL).toString();
  return page.waitForEvent('console', {
    predicate: (message) => message.type() === 'error'
      && message.text() === 'Failed to load resource: the server responded with a status of 404 (Not Found)'
      && message.location().url === url,
    timeout: smokeConfig.timeouts.action,
  });
}

async function directAuthenticatedMutation(page, pathname, {
  origin,
  includeCsrfCookie = true,
  includeCsrfHeader = true,
  body,
} = {}) {
  const cookies = await page.context().cookies(smokeConfig.baseURL);
  const selectedCookies = cookies.filter((cookie) => (
    includeCsrfCookie || cookie.name !== 'ploinky_browser_csrf'
  ));
  const csrf = cookies.find((cookie) => cookie.name === 'ploinky_browser_csrf')?.value || '';
  const headers = {
    'Content-Type': 'application/json',
    Cookie: selectedCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '),
    Origin: origin,
  };
  if (includeCsrfHeader) headers['X-Ploinky-Browser-CSRF-Token'] = csrf;
  const response = await fetch(new URL(pathname, smokeConfig.baseURL), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'manual',
  });
  return { status: response.status, payload: await response.json().catch(() => null) };
}

function isSessionCreation(response) {
  const target = new URL(response.url());
  return response.request().method() === 'POST' && target.pathname === '/webtty/sessions';
}

function isTargetDiscovery(response) {
  const target = new URL(response.url());
  return response.request().method() === 'POST' && target.pathname === '/webtty/target-discoveries';
}

function isWebttyNavigation(request) {
  const target = new URL(request.url());
  return request.isNavigationRequest()
    && request.method() === 'GET'
    && target.pathname === '/webtty/';
}

// A plain {dir} discovery carries a launch on every row. A discovery for a chosen robot also echoes its profile, and a
// row whose target cannot reach the robot's home has no launch and a precise `unavailable` reason instead.
// The returned `targets` are the launchable rows; the others are returned as `unavailableTargets`.
// A live-agent discovery (`mode: 'live-agent'`, the chooser's default after a robot is chosen) echoes a profile with that
// `mode` and lists only agent rows, each launchable: the Router returns no Box row and never marks a live row unavailable.
async function readTargetDiscovery(response, expectedDirectory, { profiled = false, mode = null } = {}) {
  const live = mode === 'live-agent';
  expect(response.status()).toBe(201);
  const payload = await response.json();
  expect(Object.keys(payload).sort()).toEqual(['discovery', 'ok']);
  expect(payload.ok).toBe(true);
  expect(Object.keys(payload.discovery).sort()).toEqual([
    'agentTargetsAvailable',
    'directory',
    'expiresAt',
    'id',
    ...(profiled ? ['profile'] : []),
    'targets',
  ]);
  expect(payload.discovery).toMatchObject({
    id: expect.stringMatching(/^[A-Za-z0-9_-]{32,128}$/),
    directory: expectedDirectory,
    expiresAt: expect.any(Number),
    agentTargetsAvailable: expect.any(Boolean),
  });
  if (profiled) {
    expect(Object.keys(payload.discovery.profile).sort()).toEqual(live ? ['id', 'label', 'mode', 'provider'] : ['id', 'label', 'provider']);
    expect(payload.discovery.profile).toMatchObject({
      provider: expect.any(String), id: expect.any(String), label: expect.any(String),
      ...(live ? { mode: 'live-agent' } : {}),
    });
  }
  expect(Number.isSafeInteger(payload.discovery.expiresAt)).toBe(true);
  expect(payload.discovery.targets.length).toBeGreaterThan(0);
  if (live) {
    expect(payload.discovery.agentTargetsAvailable, 'a live-agent discovery needs the agent targets').toBe(true);
    expect(payload.discovery.targets.filter((target) => target.kind !== 'agent'), 'a live-agent discovery has no Box row').toEqual([]);
  } else {
    expect(payload.discovery.targets[0].kind).toBe('box');
    expect(payload.discovery.targets.filter((target) => target.kind === 'box')).toHaveLength(1);
  }
  const launchable = [];
  const unavailable = [];
  for (const target of payload.discovery.targets) {
    const isUnavailable = profiled && !live && !Object.hasOwn(target, 'launch');
    expect(Object.keys(target).sort()).toEqual([
      'access',
      'cwdDisplay',
      'detail',
      'kind',
      'label',
      isUnavailable ? 'unavailable' : 'launch',
    ].sort());
    expect(target).toMatchObject({
      ...(isUnavailable
        ? { unavailable: expect.stringMatching(/^(?:home-unreachable|home-read-only)$/) }
        : { launch: expect.stringMatching(/^[A-Za-z0-9_-]{32,128}$/) }),
      kind: expect.stringMatching(/^(?:box|agent)$/),
      label: expect.any(String),
      detail: expect.any(String),
      access: expect.stringMatching(/^(?:rw|ro)$/),
      cwdDisplay: expect.any(String),
    });
    (isUnavailable ? unavailable : launchable).push(target);
  }
  return { ...payload.discovery, targets: launchable, unavailableTargets: unavailable };
}

function assertSessionCreation(payload, { profiled = false } = {}) {
  expect(Object.keys(payload).sort()).toEqual(['ok', 'session', 'view']);
  expect(Object.keys(payload.view)).toEqual(['id']);
  expect(payload.view.id).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
  expect(Object.keys(payload.session).sort()).toEqual([
    'closePolicy', 'cols', 'cwd', 'id', 'pendingStopUntil', 'profileLabel', 'role', 'rows', 'state', 'target',
  ]);
  expect(Object.keys(payload.session.target).sort()).toEqual([
    'access',
    'cwdDisplay',
    'detail',
    'kind',
    'label',
  ]);
  expect(payload).toMatchObject({
    ok: true,
    session: {
      id: expect.stringMatching(/^[A-Za-z0-9_-]{16,128}$/),
      role: 'owner',
      state: 'detached',
      closePolicy: 'keep',
      pendingStopUntil: null,
      profileLabel: profiled ? expect.any(String) : null,
      target: {
        kind: expect.stringMatching(/^(?:box|agent)$/),
        label: expect.any(String),
        access: expect.stringMatching(/^(?:rw|ro)$/),
        cwdDisplay: expect.any(String),
      },
    },
  });
  return payload.session;
}

async function waitForConnectedTerminal(page) {
  await expect(page.locator('#status')).toHaveText('Connected', {
    timeout: smokeConfig.timeouts.navigation,
  });
  await expect(page.locator('#terminal .xterm-helper-textarea')).toBeAttached();
}

// Every row of the chooser: launchable rows keep their launch, the others show why they are disabled.
// A robot with environments shows its environment choice and, for an isolated environment, only the RoboWork terminal
// of its provider; every other discovery row is not listed. Running agents (a live-agent discovery) and a robot without
// environments list the whole discovery, and every live-agent row is enabled.
async function assertChooserRows(chooser, discovery) {
  const live = discovery.profile?.mode === 'live-agent';
  const environmentView = Boolean(discovery.profile) && !live && await chooser.locator('#terminalTargetEnvironment').isVisible();
  const listed = (rows) => (environmentView
    ? rows.filter((row) => row.kind === 'agent' && row.detail === `AchillesIDE/${discovery.profile.provider}`)
    : rows);
  const targets = listed(discovery.targets);
  const unavailableTargets = listed(discovery.unavailableTargets || []);
  await expect(chooser.locator('.terminal-target-button')).toHaveCount(targets.length + unavailableTargets.length);
  if (environmentView) expect(targets.length + unavailableTargets.length, 'the robot provider needs a terminal row').toBeGreaterThan(0);
  if (environmentView) {
    const readWrite = targets.filter((row) => row.access === 'rw');
    expect(readWrite, 'the robot view needs exactly one launchable RoboWork rw row').toHaveLength(1);
    await expect(chooser.locator(`.terminal-target-button[data-launch="${readWrite[0].launch}"]`)).toBeEnabled();
    for (const box of discovery.targets.filter((row) => row.kind === 'box')) {
      await expect(chooser.locator(`.terminal-target-button[data-launch="${box.launch}"]`), 'the Box row is not launchable in the robot view').toHaveCount(0);
    }
  }
  for (const target of targets) {
    const targetButton = chooser.locator(`.terminal-target-button[data-launch="${target.launch}"]`);
    await expect(targetButton).toHaveCount(1);
    if (live) await expect(targetButton, 'every running-agent row is launchable').toBeEnabled();
    await expect(targetButton).toHaveAttribute('data-launch', target.launch);
    await expect(targetButton.locator('.terminal-target-label')).toHaveText(target.label);
    await expect(targetButton.locator('.terminal-target-detail')).toHaveText(target.detail);
    await expect(targetButton.locator('.terminal-target-cwd')).toHaveText(target.cwdDisplay);
    await expect(targetButton.locator('.terminal-target-access')).toHaveText(
      target.access === 'ro' ? 'Read only' : 'Read and write',
    );
  }
  for (const target of unavailableTargets) {
    const row = chooser.locator('.terminal-target-button:not([data-launch])').filter({ hasText: target.detail });
    await expect(row).toHaveCount(1);
    await expect(row).toBeDisabled();
    await expect(row.locator('.terminal-target-reason')).toContainText(
      target.unavailable === 'home-read-only' ? "can only read" : "cannot see",
    );
  }
}

const LIVE_ENVIRONMENT = 'live-agents';
const DEFAULT_ENVIRONMENT = 'default';

// The dialog starts with no robot: the {dir} discovery is listed but every row is disabled until a robot is chosen.
// The chooser then replaces that discovery with the one for the chosen robot. This needs at least one robot in the
// deployment (created in RoboTeam); the spec does not create one.
// Choosing a robot selects the Running agents environment and discovers with a live-agent profile. The isolated RoboWork
// environments (T5) are then discovered one by one and the dialog is left on the isolated `default` environment.
async function chooseTerminalRobot(chooserState, expectedDirectory) {
  const { chooser, page } = chooserState;
  const select = chooser.locator('#terminalTargetRobot');
  await expect(select).toBeEnabled({ timeout: smokeConfig.timeouts.navigation });
  const robotOptions = select.locator('option:not([disabled])');
  expect(await robotOptions.count(), 'a RoboTeam robot must exist before a terminal can be opened').toBeGreaterThan(0);
  await expect(select.locator('option[disabled]')).toHaveText('Choose a robot');
  await expect(chooser.locator('#terminalTargetOpen')).toBeDisabled();
  const robotValue = await robotOptions.first().getAttribute('value');
  const plainDiscoveryId = chooserState.discovery.id;
  const cancelled = page.waitForResponse((response) => (
    response.url() === new URL(`/webtty/target-discoveries/${encodeURIComponent(plainDiscoveryId)}`, smokeConfig.baseURL).toString()
    && response.request().method() === 'DELETE'
  ), { timeout: smokeConfig.timeouts.action });
  const profiledResponse = page.waitForResponse(isTargetDiscovery, { timeout: smokeConfig.timeouts.navigation });
  await select.selectOption(robotValue);
  expect((await cancelled).status()).toBe(200);
  chooserState.plainDiscovery = chooserState.discovery;
  const liveResponse = await profiledResponse;
  const requestedProfile = liveResponse.request().postDataJSON()?.profile;
  expect(requestedProfile?.mode, 'choosing a robot requests a live-agent discovery').toBe('live-agent');
  chooserState.discovery = await readTargetDiscovery(liveResponse, expectedDirectory.replace(/^\/+/, ''), { profiled: true, mode: 'live-agent' });
  expect(chooserState.discovery.profile).toEqual({ ...requestedProfile, label: chooserState.discovery.profile.label });
  expect(chooserState.discovery.profile.id.endsWith('.default'), 'the live-agent profile names the robot home').toBe(true);
  chooserState.profiled = true;
  await expect(chooser.locator('#terminalTargetEnvironment'), 'the environment picker must show once a robot is chosen').toBeVisible();
  await expect(chooser.locator('#terminalTargetEnvironment')).toHaveValue(LIVE_ENVIRONMENT);
  await assertChooserRows(chooser, chooserState.discovery);
  await assertEnvironmentsReachable(chooserState, expectedDirectory);
  return chooserState.discovery;
}

// Each isolated environment of a robot keeps its terminal reachable: choosing it discovers again for that environment's
// profile and lists the same strict rows. Running agents was read when the robot was chosen. The `default` environment
// is selected last so later steps use its isolated discovery.
async function assertEnvironmentsReachable(chooserState, expectedDirectory) {
  const { chooser, page } = chooserState;
  const select = chooser.locator('#terminalTargetEnvironment');
  await expect(select).toBeVisible();
  const original = await select.inputValue();
  expect(original, 'choosing a robot selects Running agents').toBe(LIVE_ENVIRONMENT);
  const keys = await select.locator('option:not([disabled])').evaluateAll((options) => options.map((option) => option.value));
  expect(keys, 'the selected environment must be one of the enabled environments').toContain(original);
  expect(keys, 'the isolated default environment must be enabled').toContain(DEFAULT_ENVIRONMENT);
  const others = keys.filter((key) => key !== LIVE_ENVIRONMENT && key !== DEFAULT_ENVIRONMENT);
  // T5: a second environment must be exercised; disabled environments are reported, never dropped silently.
  const disabled = await select.locator('option[disabled]').allTextContents();
  for (const reason of disabled) test.info().annotations.push({ type: 'unavailable-environment', description: reason });
  expect(others.length, `no second environment was exercised (unavailable: ${JSON.stringify(disabled)})`).toBeGreaterThan(0);
  for (const key of [...others, DEFAULT_ENVIRONMENT]) {
    const responsePromise = page.waitForResponse(isTargetDiscovery, { timeout: smokeConfig.timeouts.navigation });
    await select.selectOption(key);
    const discovery = await readTargetDiscovery(await responsePromise, expectedDirectory.replace(/^\/+/, ''), { profiled: true });
    expect(discovery.profile.id.endsWith(`.${key}`), 'the discovery is for the chosen environment').toBe(true);
    chooserState.discovery = discovery;
    await assertChooserRows(chooser, discovery);
  }
  await expect(select).toHaveValue(DEFAULT_ENVIRONMENT);
}

async function openTerminalChooser(page, directoryPath) {
  const row = page.locator(`tr[data-entry-path="${directoryPath}"]`);
  await expect(row).toHaveCount(1, { timeout: smokeConfig.timeouts.navigation });
  await row.locator('.action-menu-trigger').click();
  const launcher = row.getByRole('menuitem', { name: 'Open Terminal Here' });
  await expect(launcher).toBeVisible({ timeout: smokeConfig.timeouts.action });

  const context = page.context();
  const initialPageCount = context.pages().length;
  const discoveryPromise = page.waitForResponse(isTargetDiscovery, {
    timeout: smokeConfig.timeouts.navigation,
  });
  await launcher.click();
  const discovery = await readTargetDiscovery(
    await discoveryPromise,
    directoryPath.replace(/^\/+/, ''),
  );
  const chooser = page.getByRole('dialog', { name: 'Open terminal in' });
  await expect(chooser).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
  await expect(chooser.locator('#terminalTargetDirectory')).toHaveText(directoryPath);
  await assertChooserRows(chooser, discovery);
  for (const button of await chooser.locator('.terminal-target-button').all()) {
    await expect(button, 'rows are disabled until a robot is chosen').toBeDisabled();
    await expect(button.locator('.terminal-target-reason')).toHaveText('Choose a robot first');
  }
  expect(context.pages().length, 'opening the chooser must not open or navigate a terminal tab').toBe(initialPageCount);

  const chooserState = { page, chooser, discovery, context, profiled: false };
  await chooseTerminalRobot(chooserState, directoryPath);
  return chooserState;
}

// T5: the chooser needs a robot and a RoboWork robot lists only RoboWork's row, so Box and agent terminals are opened
// through the Router's plain {dir} discovery and launch handoff (T6): a state without a chooser uses this route.
async function openPlainTerminalDiscovery(page, directoryPath) {
  const relative = directoryPath.replace(/^\/+/, '');
  const result = await browserMutation(page, '/webtty/target-discoveries', { body: { dir: relative } });
  const discovery = await readTargetDiscovery({ status: () => result.status, json: async () => result.payload }, relative);
  return { page, chooser: null, discovery, context: page.context(), profiled: false };
}

// Ploinky allows 5 session creates per 60 s per browser session (429 webtty_creation_rate). Space ours to 4 per window,
// leaving room for the negative-path attempts; each wait is recorded in the test annotations.
const createStamps = [];
async function spaceTerminalCreation(page) {
  const windowMs = 61_000, budget = 4;
  for (;;) {
    while (createStamps.length && Date.now() - createStamps[0] >= windowMs) createStamps.shift();
    if (createStamps.length < budget) break;
    const wait = createStamps[0] + windowMs - Date.now();
    test.info().annotations.push({ type: 'webtty-creation-wait', description: `${wait} ms` });
    await page.waitForTimeout(wait);
  }
  createStamps.push(Date.now());
}

async function selectTerminalTarget(chooserState, predicate, terminals) {
  const selectedTarget = chooserState.discovery.targets.find(predicate);
  expect(selectedTarget, 'the requested terminal target must be present in the current discovery').toBeTruthy();
  const selectedButton = chooserState.chooser && chooserState.chooser.locator(
    `.terminal-target-button[data-launch="${selectedTarget.launch}"]`,
  );
  if (selectedButton) await expect(selectedButton).toHaveCount(1);
  const { context } = chooserState;
  await spaceTerminalCreation(chooserState.page);
  // Waiters that lose to a retry must not surface as unhandled rejections.
  const arm = () => {
    const waiters = {
      popupPromise: context.waitForEvent('page', { timeout: smokeConfig.timeouts.navigation }),
      navigationPromise: context.waitForEvent('request', { predicate: isWebttyNavigation, timeout: smokeConfig.timeouts.navigation }),
      createPromise: context.waitForEvent('response', { predicate: isSessionCreation, timeout: smokeConfig.timeouts.navigation }),
    };
    for (const waiter of Object.values(waiters)) waiter.catch(() => {});
    return waiters;
  };
  let { popupPromise, navigationPromise, createPromise } = arm();
  let createResponse;
  if (selectedButton) {
    // A row only selects the target; Open prepares the robot, reserves the tab and starts the terminal.
    await selectedButton.click();
    await expect(selectedButton).toHaveAttribute('aria-pressed', 'true');
    const open = chooserState.chooser.getByRole('button', { name: 'Open', exact: true });
    const preparing = chooserState.chooser.locator('#terminalTargetWarning').filter({ hasText: 'is preparing' });
    const deadline = Date.now() + smokeConfig.timeouts.relay;
    for (;;) {
      const conflict = chooserState.page.waitForResponse((response) => (
        response.request().method() === 'POST' && response.status() === 409 && /\/prepare$/.test(new URL(response.url()).pathname)
      ), { timeout: smokeConfig.timeouts.navigation });
      conflict.catch(() => {});
      const checkpoint = checkpointPageDiagnostics(chooserState.page, 'environment preparing');
      await open.click();
      const sawPreparing = preparing.waitFor({ state: 'visible', timeout: smokeConfig.timeouts.navigation }).then(() => null);
      sawPreparing.catch(() => {});
      createResponse = await Promise.race([createPromise, sawPreparing]);
      if (createResponse) {
        // Close without acknowledging: a real event in the window stays actionable.
        closePageDiagnosticsCheckpoint(chooserState.page, checkpoint);
        break;
      }
      // The first Open of a non-default environment answers 409 TERMINAL_PREPARING, closes its tab and asks to retry.
      expect(Date.now(), 'the environment must finish preparing in time').toBeLessThan(deadline);
      const rejected = await conflict;
      await chooserState.page.waitForTimeout(2_000);
      acknowledgeExactPageDiagnostics(chooserState.page, checkpoint, expectedHttpFailureDiagnostics(
        new URL(rejected.url()).pathname, { status: 409 },
      ));
      ({ popupPromise, navigationPromise, createPromise } = arm());
    }
  } else {
    await (await context.newPage()).goto(new URL(`/webtty/#launch=${selectedTarget.launch}`, smokeConfig.baseURL).toString());
    createResponse = await createPromise;
  }
  // Register the shell for DELETE cleanup before any later wait or assertion can fail; shells survive detach.
  // A 201 body is registered by its raw session id first; the strict shape checks run afterwards.
  const createStatus = createResponse.status();
  const createPayload = createStatus === 201 ? await createResponse.json().catch(() => null) : null;
  if (createStatus !== 201) {
    const failureBody = await createResponse.json().then((body) => JSON.stringify(body), () => '(not JSON)');
    expect(createStatus, `terminal creation failed: status ${createStatus}, body ${failureBody}`).toBe(201);
  }
  return registerCreatedTerminal(terminals, createPayload, async (terminal) => {
    terminal.session = assertSessionCreation(createPayload, { profiled: chooserState.profiled });
    // The server issues a view with each created session; its stream is only served for that view.
    terminal.viewId = createPayload?.view?.id;
    terminal.terminalPage = await popupPromise;
    terminal.navigationRequest = await navigationPromise;
    terminal.discovery = chooserState.discovery;
    terminal.launch = selectedTarget.launch;
    terminal.selectedTarget = selectedTarget;
    await terminal.terminalPage.waitForURL((url) => url.pathname === '/webtty/' && !url.hash, {
      timeout: smokeConfig.timeouts.navigation,
    });
    await terminal.terminalPage.waitForLoadState('load');
    if (chooserState.chooser) await expect(chooserState.chooser).toBeHidden();
  });
}

async function openTerminalFromExplorer(page, directoryPath, predicate = (target) => target.kind === 'box', terminals) {
  return selectTerminalTarget(await openPlainTerminalDiscovery(page, directoryPath), predicate, terminals);
}

// T5: with a robot chosen the chooser lists only RoboWork's row and Box is not launchable. Open the row in the default
// environment after one Refresh, then open it again in a non-default environment.
async function openRobotTerminal(chooserState, terminals, testInfo, name, { homeId = '' } = {}) {
  const { page } = chooserState;
  const { profile } = chooserState.discovery;
  const terminal = await selectTerminalTarget(
    chooserState,
    (target) => target.kind === 'agent' && target.detail === `AchillesIDE/${profile.provider}` && target.access === 'rw',
    terminals,
  );
  expect(terminal.session.target).toEqual(publicTarget(terminal.selectedTarget));
  expect(terminal.session.profileLabel).toBe(profile.label);
  expect(await terminal.terminalPage.evaluate(() => window.opener === null)).toBe(true);
  expect(terminal.navigationRequest.headers().referer, 'the terminal navigation must not disclose the Explorer URL').toBeUndefined();
  const diagnostics = attachPageDiagnostics(terminal.terminalPage, testInfo, name);
  await waitForConnectedTerminal(terminal.terminalPage);
  if (homeId) {
    // The non-default environment opened with the robot's own `/home/<robot>` and reported this image name; T5's
    // claim that the image is the chosen environment's is not checked here.
    const probe = await browserMutation(terminal.terminalPage, `/webtty/sessions/${encodeURIComponent(terminal.session.id)}/input`, {
      body: { data: ". /etc/os-release; printf '__WEBTTY_ROBOT_HOME__%s__ __WEBTTY_ROBOT_IMAGE__%s__\\n' \"$HOME\" \"$PRETTY_NAME\"\r" },
    });
    expect(probe).toMatchObject({ status: 200, payload: { ok: true } });
    const rows = terminal.terminalPage.locator('#terminal .xterm-rows');
    await expect.poll(() => rows.innerText(), { timeout: smokeConfig.timeouts.navigation })
      .toContain(`__WEBTTY_ROBOT_HOME__/home/${homeId}__`);
    const image = /__WEBTTY_ROBOT_IMAGE__([^%\r\n]+?)__/.exec(await rows.innerText())?.[1] || '';
    expect(image, 'the environment image must identify itself').not.toBe('');
    await testInfo.attach(`${name}-image.txt`, { body: image, contentType: 'text/plain' });
  }
  expect(diagnostics.actionableEvents()).toEqual([]);
  diagnostics.pause();
  await closeTerminal(terminal);
  await diagnostics.flush();
  expect(page.isClosed()).toBe(false);
}

async function exerciseRobotChooser(page, directoryPath, terminals, testInfo) {
  const relative = directoryPath.replace(/^\/+/, '');
  const state = await openTerminalChooser(page, directoryPath);
  await expect(state.chooser).toHaveAttribute('aria-labelledby', 'terminalTargetTitle');
  await expect(state.chooser.getByRole('button', { name: 'Refresh' })).toBeVisible();
  const sequence = [];
  const onRequest = (request) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'DELETE' && pathname.startsWith('/webtty/target-discoveries/')) sequence.push('cancel');
    else if (request.method() === 'POST' && pathname === '/webtty/target-discoveries') sequence.push('discover');
  };
  page.on('request', onRequest);
  try {
    const previousId = state.discovery.id;
    const refreshed = page.waitForResponse(isTargetDiscovery, { timeout: smokeConfig.timeouts.navigation });
    await state.chooser.getByRole('button', { name: 'Refresh' }).click();
    state.discovery = await readTargetDiscovery(await refreshed, relative, { profiled: true });
    expect(state.discovery.id).not.toBe(previousId);
    expect(sequence, 'Refresh cancels the previous discovery before requesting a new one').toEqual(['cancel', 'discover']);
  } finally {
    page.off('request', onRequest);
  }
  await assertChooserRows(state.chooser, state.discovery);
  await openRobotTerminal(state, terminals, testInfo, 'webtty-robot-terminal');

  // An environment that cannot start must not pass: open one non-default environment through Open.
  const second = await openTerminalChooser(page, directoryPath);
  const select = second.chooser.locator('#terminalTargetEnvironment');
  const labels = await select.locator('option').allTextContents();
  expect(labels.filter((label) => /cannot be pulled/.test(label)), 'an environment image cannot be pulled').toEqual([]);
  const original = await select.inputValue();
  const other = (await select.locator('option:not([disabled])').evaluateAll((options) => options.map((option) => option.value)))
    .find((key) => key !== original && key !== LIVE_ENVIRONMENT);
  expect(other, 'a non-default environment must exist to be opened').toBeTruthy();
  const discovered = page.waitForResponse(isTargetDiscovery, { timeout: smokeConfig.timeouts.navigation });
  await select.selectOption(other);
  second.discovery = await readTargetDiscovery(await discovered, relative, { profiled: true });
  expect(second.discovery.profile.id.endsWith(`.${other}`)).toBe(true);
  await assertChooserRows(second.chooser, second.discovery);
  await openRobotTerminal(second, terminals, testInfo, 'webtty-robot-environment-terminal', {
    homeId: second.discovery.profile.id.slice(0, -(other.length + 1)),
  });
}

async function refreshTerminalChooser(chooserState, expectedDirectory) {
  // The plain route has no Refresh button; this mirrors the chooser's Refresh (cancel, then discover), which
  // exerciseRobotChooser observes in the robot view.
  await browserMutation(chooserState.page, `/webtty/target-discoveries/${encodeURIComponent(chooserState.discovery.id)}`, { method: 'DELETE' });
  chooserState.discovery = (await openPlainTerminalDiscovery(chooserState.page, expectedDirectory)).discovery;
  return chooserState.discovery;
}

function publicTarget(target) {
  return {
    kind: target.kind,
    label: target.label,
    detail: target.detail,
    access: target.access,
    cwdDisplay: target.cwdDisplay,
  };
}

function sortedTargets(targets) {
  return targets.map(publicTarget).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

async function closeTerminal(terminal, {
  closePage = true, requestPage = terminal.terminalPage, allowMissing = false, refreshProof = false,
} = {}) {
  if (terminal.cleaned) return;
  const result = await browserMutation(
    requestPage,
    `/webtty/sessions/${encodeURIComponent(terminal.session.id)}`,
    { method: 'DELETE', refreshProof },
  );
  if (allowMissing && result.status === 404) {
    expect(result.payload).toEqual({ ok: false, error: 'not_found' });
  } else {
    expect(result).toMatchObject({ status: 200, payload: { ok: true } });
  }
  terminal.cleaned = true;
  if (closePage && terminal.terminalPage && !terminal.terminalPage.isClosed()) await terminal.terminalPage.close();
}

function requireWatcherAccount() {
  const username = String(process.env.SMOKE_WEBTTY_WATCHER_USERNAME || '').trim();
  if (!username) throw new Error('SMOKE_WEBTTY_WATCHER_USERNAME must identify a distinct administrator for the Live Sessions gate.');
  const signInMethod = process.env.SMOKE_WEBTTY_WATCHER_SIGN_IN_METHOD || 'emailCode';
  if (!['password', 'emailCode', 'totp'].includes(signInMethod)) throw new Error('Invalid Live Sessions watcher sign-in method.');
  return {
    username,
    loginEmail: process.env.SMOKE_WEBTTY_WATCHER_LOGIN_EMAIL || username,
    password: process.env.SMOKE_WEBTTY_WATCHER_PASSWORD || '',
    accountPassword: process.env.SMOKE_WEBTTY_WATCHER_ACCOUNT_PASSWORD || '',
    signInMethod,
    totpSecret: process.env.SMOKE_WEBTTY_WATCHER_TOTP_SECRET || '',
  };
}

// Runs `body`, then always persists its evidence. The evidence handling never replaces the body's failure: when the
// body failed, a failing `persist` is recorded by error name only through `record` (its message can quote values), and
// a failing `record` is only reported, so the body's own error is the one thrown. When the body succeeded, a failing
// `persist` is the failure. lib/webtty-core-profile.test.mjs runs this exact function text.
async function persistEvidenceAfter(body, persist, record, report = (message) => console.error(message)) {
  let bodyFailed = false;
  try {
    await body();
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    try {
      await persist();
    } catch (persistError) {
      if (!bodyFailed) throw persistError;
      const failure = { stage: 'diagnostics-flush', error: String(persistError?.name || 'Error') };
      try {
        await record(failure);
      } catch (recordError) {
        report(`Diagnostic artifact write failed: ${failure.stage} ${failure.error}; recording it failed with ${String(recordError?.name || 'Error')}`);
      }
    }
  }
}

// Observes the primary page between the deliberate logout and the intentional re-login. Navigation requests count at
// the request, so a redirect hop that never commits a document is seen too. The wizard's own Google start POST is
// counted by itself, independent of any navigation or Google script request. Only counts are kept: no URL, query or
// body. lib/auth-navigation-cancellation.test.mjs runs this exact function text against the actual service.
function observePrimaryAuthLifecycle(page) {
  const baseOrigin = new URL(smokeConfig.baseURL).origin;
  const counts = { loginNavigations: 0, wizardDocuments: 0, googleStartRequests: 0, googleSignInRequests: 0 };
  const onRequest = (request) => {
    const url = new URL(request.url());
    if (request.isNavigationRequest() && url.origin === baseOrigin) {
      if (url.pathname === '/auth/login') counts.loginNavigations += 1;
      if (url.pathname === USERPERSISTO_LOGIN_PATH) counts.wizardDocuments += 1;
    }
    if (request.method() === 'POST' && url.origin === baseOrigin && url.pathname === `${USERPERSISTO_LOGIN_PATH}google/start`) counts.googleStartRequests += 1;
    if (url.hostname === 'accounts.google.com' && url.pathname.startsWith('/gsi/')) counts.googleSignInRequests += 1;
  };
  page.on('request', onRequest);
  let active = true;
  return {
    counts: () => ({ ...counts }),
    stop() {
      if (!active) return;
      active = false;
      page.off('request', onRequest);
    },
  };
}

// The Router answers /auth/token without a session with exactly HTTP 401 and {"ok":false,"error":"not_authenticated"}
// (authRoutes.js, sendJson). One bounded request that follows no redirect and retries nothing; a transport error, a
// redirect, any other status or payload, and a malformed or non-JSON body all fail. It runs through the request
// context, so its answer never enters the page's diagnostic ledger. lib/auth-navigation-cancellation.test.mjs runs this
// exact function text against the actual fixture and against each failure answer.
async function requireUnauthenticatedTokenRoute(request) {
  const response = await request.get('/auth/token', {
    headers: { connection: 'close' },
    maxRedirects: 0,
    maxRetries: 0,
    timeout: smokeConfig.timeouts.action,
  });
  if (response.status() !== 401 || !/^application\/json(?:;|$)/i.test(response.headers()['content-type'] || '')) {
    throw new Error(`/auth/token must answer the unauthenticated 401 JSON, not HTTP ${response.status()}.`);
  }
  const payload = await response.json();
  if (!payload || typeof payload !== 'object' || Object.keys(payload).sort().join() !== 'error,ok'
    || payload.ok !== false || payload.error !== 'not_authenticated') {
    throw new Error('/auth/token must answer exactly {ok:false,error:not_authenticated} after logout.');
  }
}

async function attachFromLiveSessions(page, id, role) {
  await waitForExplorerPluginRender(page);
  const host = page.locator('[data-app-plugin-key="explorer/live-sessions"]');
  await host.locator('button:visible').click();
  // `panel` is the shell's expanded-modal dialog. The list, rows and viewer belong to the Live Sessions page it frames
  // (`content`), and a shell row's terminal is one more frame inside that page (`#liveSessionsFrame iframe`).
  const { dialog: panel, content } = liveSessionsPanel(page);
  await expect(panel).toBeVisible();
  await expect(panel.locator(LIVE_SESSIONS_PAGE_FRAME)).toHaveAttribute('referrerpolicy', 'no-referrer');
  const row = content.locator(`li[data-session-id="${id}"]`);
  await expect(row).toBeVisible();
  const attachment = page.waitForResponse((response) => (
    new URL(response.url()).pathname === '/webtty/attachments' && response.request().method() === 'POST'
  ));
  const minted = page.waitForResponse((response) => (
    new URL(response.url()).pathname === `/webtty/live-sessions/${id}/attach-tokens` && response.request().method() === 'POST'
  ));
  await row.getByRole('button', { name: 'Attach', exact: true }).click();
  const response = await attachment;
  expect(response.status()).toBe(200);
  const attached = await response.json();
  expect(attached).toMatchObject({ ok: true, session: { id, role } });
  expect(attached.view.id).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
  const tokenResponse = await minted;
  expect(tokenResponse.status()).toBe(201);
  const attach = (await tokenResponse.json()).attach;
  expect(typeof attach === 'string' && /^[A-Za-z0-9_-]{32}$/.test(attach), 'the attach response must contain an opaque token').toBe(true);
  const frame = content.locator('#liveSessionsFrame iframe');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect.poll(() => frame.evaluate((element) => ({ search: element.contentWindow.location.search, hash: element.contentWindow.location.hash })))
    .toEqual({ search: '', hash: '' });
  // Three same-origin documents could hold the token: the shell, the Live Sessions page frame and its terminal frame.
  // A missing frame must throw, so none of them is skipped.
  const shellLeak = await page.evaluate((token) => (
    [window.sessionStorage, window.localStorage].some((storage) => Object.keys(storage).some((key) => storage.getItem(key)?.includes(token)))
  ), attach);
  const frameLeaks = await frame.evaluate((terminal, token) => {
    const holds = (stores) => stores.some((storage) => Object.keys(storage).some((key) => storage.getItem(key)?.includes(token)));
    return {
      pageFrame: holds([window.sessionStorage, window.localStorage]),
      terminalFrame: holds([terminal.contentWindow.sessionStorage, terminal.contentWindow.localStorage]),
    };
  }, attach);
  expect({ shell: shellLeak, ...frameLeaks }, 'attach tokens must never reach shell, Live Sessions page or terminal frame browser storage')
    .toEqual({ shell: false, pageFrame: false, terminalFrame: false });
  return { panel, content, row, frame: content.frameLocator('#liveSessionsFrame iframe') };
}

async function restartPloinkyTarget(target, fixture) {
  const executable = resolvePloinkyExecutable();
  const result = await execFileAsync(executable, ['restart', target], {
    cwd: fixture.workspaceRoot,
    env: { ...process.env, PLOINKY_CWD: fixture.workspaceRoot },
    encoding: 'utf8',
    timeout: Math.max(smokeConfig.timeouts.relay, 420_000),
    maxBuffer: 16 * 1024 * 1024,
    killSignal: 'SIGKILL',
  });
  return { stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
}

async function waitForAgentExecDelta(evidence, agent, baseline, expectedDelta) {
  await expect.poll(() => {
    const state = collectExactAgentState(evidence, agent);
    if (!state.present) return -1;
    return state.execIds.filter((id) => !baseline.includes(id)).length;
  }, {
    message: `the exact ${agent.agentName} container must have ${expectedDelta} WebTTY exec delta`,
    timeout: smokeConfig.timeouts.navigation,
  }).toBe(expectedDelta);
}

async function waitForAgentProcess(evidence, agent, pattern, present) {
  await expect.poll(() => {
    const rows = collectAgentProcessRows(evidence, agent);
    return {
      querySucceeded: true,
      present: rows.some((row) => pattern.test(row)),
    };
  }, {
    message: `the exact ${agent.agentName} container process must ${present ? 'appear' : 'disappear'}`,
    timeout: smokeConfig.timeouts.navigation,
  }).toEqual({ querySucceeded: true, present });
}

function collectAgentMarkerTokens(evidence, agent) {
  const tokens = new Set();
  for (const row of collectAgentProcessRows(evidence, agent)) {
    for (const match of row.matchAll(/ploinky-webtty-marker:[A-Za-z0-9_-]{24,128}/g)) {
      tokens.add(match[0]);
    }
  }
  return [...tokens].sort();
}

async function waitForSingleNewAgentMarker(evidence, agent, baseline) {
  let selected = '';
  await expect.poll(() => {
    const added = collectAgentMarkerTokens(evidence, agent).filter((token) => !baseline.includes(token));
    selected = added.length === 1 ? added[0] : '';
    return added.length;
  }, {
    message: `the exact ${agent.agentName} container must expose one new marker-bearing terminal wrapper`,
    timeout: smokeConfig.timeouts.navigation,
  }).toBe(1);
  return selected;
}

async function waitForAgentMarker(evidence, agent, marker, present) {
  await expect.poll(() => ({
    querySucceeded: true,
    present: collectAgentMarkerTokens(evidence, agent).includes(marker),
  }), {
    message: `the exact ${agent.agentName} marker-bearing terminal wrapper must ${present ? 'appear' : 'disappear'}`,
    timeout: smokeConfig.timeouts.navigation,
  }).toEqual({ querySucceeded: true, present });
}

async function runWhileObservingNoAgentShell(evidence, agent, baselineExecIds, baselineMarkers, action) {
  const eventSince = captureNestedPodmanEventCursor(evidence);
  let actionSettled = false;
  let postActionSamples = 0;
  let samples = 0;
  let violation = '';
  let startObserver;
  const observerStarted = new Promise((resolve) => { startObserver = resolve; });
  const observer = (async () => {
    while (!actionSettled || postActionSamples < 2) {
      try {
        const state = collectExactAgentState(evidence, agent);
        const markers = collectAgentMarkerTokens(evidence, agent);
        if (!state.present || state.running !== true) {
          violation ||= 'the exact replacement target disappeared during stale launch rejection';
        } else if (JSON.stringify(state.execIds) !== JSON.stringify(baselineExecIds)) {
          violation ||= 'a transient exec appeared in the exact replacement target during stale launch rejection';
        } else if (JSON.stringify(markers) !== JSON.stringify(baselineMarkers)) {
          violation ||= 'a transient marker-bearing wrapper appeared during stale launch rejection';
        }
      } catch (error) {
        violation ||= `exact stale-launch observation failed closed: ${error?.message || String(error)}`;
      }
      samples += 1;
      if (samples === 1) startObserver();
      if (actionSettled) postActionSamples += 1;
      if (!actionSettled || postActionSamples < 2) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
  })();

  await observerStarted;
  let value;
  let actionError = null;
  try {
    value = await action();
  } catch (error) {
    actionError = error;
  } finally {
    actionSettled = true;
  }
  await observer;
  if (actionError) throw actionError;
  const eventUntil = captureNestedPodmanEventCursor(evidence);
  const exactEvents = collectNestedContainerEvents(evidence, agent, {
    since: eventSince,
    until: eventUntil,
  });
  const execEvents = exactEvents.filter((event) => event.status === 'exec' || event.status === 'exec_died');
  expect(execEvents, 'the exact nested engine event audit must contain no target exec lifecycle').toEqual([]);
  expect(violation, 'stale launch observation must see no transient shell lifecycle').toBe('');
  expect(samples, 'stale launch observation must span before, during, and after the request').toBeGreaterThanOrEqual(3);
  return { value, samples, exactEventCount: exactEvents.length };
}

// This gate logs out for real and drives browsers that must hold independent sessions.
requireRealSignIns(test);

test.describe('Ploinky core WebTTY release gate', () => {
  test.skip(!smokeConfig.flags.webttyCore, 'Run with npm run test:webtty.');

  test('local administrator controls the mounted workspace while an ordinary user is denied', async ({ page, browser }, testInfo) => {
    test.setTimeout(Math.max(smokeConfig.timeouts.test, 900_000));
    const runtimeBinding = requirePinnedRuntimeBinding();
    const watcherAccount = requireWatcherAccount();
    const fixture = requireLocalWorkspaceFixture();
    const terminals = [];
    let userContext = null;
    let foreignAdminContext = null;
    let ownerReattachContext = null;
    let watcherContext = null;
    let cleanupPage = page;
    let primaryFailure = null;
    let primaryAuthLifecycle = null;
    let recoveryObservation = null;
    let recoveryCheckpointOpen = false;
    let recoveryLedger = null;
    let recoveryProofComplete = false;
    let recoveryMilestones = {};
    let primaryRecoveryCheckpoint = null;
    try {
      await observeExplorerPluginReadiness(page);
      await openExplorer(page, { hash: fixture.explorerHash });
      await assertExplorerDirectory(page, fixture.parentDirectoryPath);
      const admin = await readAuthenticatedPrincipal(page, smokeConfig.primaryUser);
      // The Router session is checked against the configured account independently
      // of the WebTTY responses; UserPersisto assigns opaque account IDs.
      expect(admin.roles).toContain('admin');

      let initialRuntime = null;
      const readiness = createReadinessDiagnostics();
      await withFailureArtifact(() => expect.poll(() => readiness.sample(() => {
          const candidate = collectWebttyRuntimeEvidence({
            baseURL: smokeConfig.baseURL,
            workspaceRoot: fixture.workspaceRoot,
            selectedDirectory: fixture.nestedRoot,
            ...runtimeBinding,
          });
          initialRuntime = candidate;
          return candidate;
      }, candidate => {
          requireAgentEvidence(candidate, 'gitAgent', { eligible: true });
          requireAgentEvidence(candidate, 'workspaceMonitorAgent', { eligible: false });
      }), {
        message: 'the exact fresh gitAgent and isolated workspaceMonitorAgent runtimes must become ready',
        timeout: smokeConfig.timeouts.relay,
        intervals: [1_000, 2_000, 5_000],
      }).toBe(true), body => testInfo.attach('webtty-readiness_codex.json', {
          body, contentType: 'application/json',
      }), readiness.evidence);
      const initialGitAgent = requireAgentEvidence(initialRuntime, 'gitAgent', { eligible: true });
      const isolatedMonitor = requireAgentEvidence(initialRuntime, 'workspaceMonitorAgent', { eligible: false });
      const readOnlyAgent = initialRuntime.agents.find((agent) => agent.projectedTarget?.access === 'ro') || null;
      let readOnlyTargetExercised = false;
      expect(initialRuntime.eligibleTargets.length, 'the fresh graph must expose at least one proven agent target').toBeGreaterThan(0);
      expect(isolatedMonitor.runMode).toBe('isolated');

      const canonicalOrigin = new URL(smokeConfig.baseURL).origin;
      const missingCsrf = await directAuthenticatedMutation(page, '/webtty/sessions', {
        origin: canonicalOrigin,
        includeCsrfCookie: false,
        includeCsrfHeader: false,
        body: { launch: 'A'.repeat(32), cols: 80, rows: 24, closePolicy: 'keep' },
      });
      expect(missingCsrf).toMatchObject({
        status: 403,
        payload: { ok: false, error: 'browser_csrf_invalid' },
      });
      const forgedOrigin = await directAuthenticatedMutation(page, '/webtty/sessions', {
        origin: 'http://webtty-cross-origin.invalid',
        body: { launch: 'A'.repeat(32), cols: 80, rows: 24, closePolicy: 'keep' },
      });
      expect(forgedOrigin).toMatchObject({
        status: 403,
        payload: { ok: false, error: 'browser_origin_required' },
      });

      // First, so a long environment preparation cannot expire the plain launches used below.
      await exerciseRobotChooser(page, fixture.nestedDirectoryPath, terminals, testInfo);
      const firstChooser = await openPlainTerminalDiscovery(page, fixture.nestedDirectoryPath);
      const expectedBoxTarget = {
        kind: 'box',
        label: 'Ploinky Box',
        detail: 'Workspace runtime',
        access: 'rw',
        cwdDisplay: path.posix.join(initialRuntime.workspaceRoot, fixture.relativeDirectory),
      };
      expect(firstChooser.discovery.agentTargetsAvailable).toBe(true);
      expect(sortedTargets(firstChooser.discovery.targets.filter((target) => target.kind === 'agent')))
        .toEqual(sortedTargets(initialRuntime.eligibleTargets));
      expect(publicTarget(firstChooser.discovery.targets[0])).toEqual(expectedBoxTarget);
      expect(firstChooser.discovery.targets.some((target) => (
        target.label === isolatedMonitor.agentName
        && target.detail === `${isolatedMonitor.repoName}/${isolatedMonitor.agentName}`
      ))).toBe(false);

      const ownedAgentLaunch = firstChooser.discovery.targets.find((target) => (
        target.kind === 'agent'
        && target.label === initialGitAgent.agentName
        && target.detail === `${initialGitAgent.repoName}/${initialGitAgent.agentName}`
      ))?.launch;
      expect(ownedAgentLaunch).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
      foreignAdminContext = await browser.newContext({
        baseURL: smokeConfig.baseURL,
        ignoreHTTPSErrors: true,
      });
      const foreignAdminPage = await foreignAdminContext.newPage();
      await openExplorer(foreignAdminPage, {
        account: smokeConfig.primaryUser,
        hash: fixture.explorerHash,
      });
      const foreignLaunchAttempt = await browserMutation(foreignAdminPage, '/webtty/sessions', {
        body: { launch: ownedAgentLaunch, cols: 80, rows: 24, closePolicy: 'keep' },
      });
      expect(foreignLaunchAttempt).toMatchObject({
        status: 404,
        payload: { ok: false, error: 'terminal_launch_unavailable' },
      });
      await foreignAdminContext.close();
      foreignAdminContext = null;

      const first = await selectTerminalTarget(firstChooser, (target) => target.kind === 'box', terminals);
      const firstDiagnostics = attachPageDiagnostics(first.terminalPage, testInfo, 'webtty-first-terminal');
      const firstUrl = new URL(first.terminalPage.url());
      expect(firstUrl.origin).toBe(new URL(smokeConfig.baseURL).origin);
      expect(firstUrl.pathname).toBe('/webtty/');
      expect(firstUrl.search).toBe('');
      expect(firstUrl.hash, 'the opaque launch fragment must be stripped before terminal creation').toBe('');
      expect(
        first.navigationRequest.headers().referer,
        'the fragment-only terminal navigation must not disclose the Explorer URL as a referrer',
      ).toBeUndefined();
      expect(await first.terminalPage.evaluate(() => window.opener === null)).toBe(true);
      expect(first.session.cwd).toBe(fixture.relativeDirectory);
      expect(first.session.target).toEqual({
        kind: first.selectedTarget.kind,
        label: first.selectedTarget.label,
        detail: first.selectedTarget.detail,
        access: first.selectedTarget.access,
        cwdDisplay: first.selectedTarget.cwdDisplay,
      });
      expect(first.session.target.kind).toBe('box');
      expect(first.session.target).toEqual(expectedBoxTarget);
      await expect(first.terminalPage.locator('#target')).toHaveText('Ploinky Box — Workspace runtime');
      await expect(first.terminalPage.locator('#directory')).toHaveText(first.selectedTarget.cwdDisplay);
      await expect(first.terminalPage.locator('#access')).toHaveText('Read and write folder mapping');
      await waitForConnectedTerminal(first.terminalPage);

      const replayCheckpoint = checkpointPageDiagnostics(page, 'single-use launch replay rejection');
      const replayConsole = waitForExact404Console(page, '/webtty/sessions');
      const replay = await browserMutation(page, '/webtty/sessions', {
        body: { launch: first.launch, cols: 80, rows: 24, closePolicy: 'keep' },
      });
      expect(replay).toMatchObject({
        status: 404,
        payload: { ok: false, error: 'terminal_launch_unavailable' },
      });
      await replayConsole;
      acknowledgeExactPageDiagnostics(
        page,
        replayCheckpoint,
        expectedHttpFailureDiagnostics('/webtty/sessions', { status: 404 }),
      );

      const expectedCwd = path.posix.join(initialRuntime.workspaceRoot, fixture.relativeDirectory);
      const command = [
        'printf \'__WEBTTY_PWD__%s__\\n\' "$PWD"',
        'printf \'__WEBTTY_HOST__\'',
        'cat -- host-marker.txt',
        'printf \'__WEBTTY_HOST_END__\\n\'',
        `printf '%s\\n' '${fixture.browserMarker}' > browser-marker.txt`,
      ].join('; ') + '\r';
      const input = await browserMutation(
        first.terminalPage,
        `/webtty/sessions/${encodeURIComponent(first.session.id)}/input`,
        { body: { data: command } },
      );
      expect(input).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => first.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the terminal must report its selected workspace cwd and read the host marker',
        timeout: smokeConfig.timeouts.navigation,
      }).toContain(`__WEBTTY_PWD__${expectedCwd}__`);
      await expect(first.terminalPage.locator('#terminal .xterm-rows')).toContainText(fixture.hostMarker);
      await expect.poll(() => {
        try {
          return fs.readFileSync(path.join(fixture.nestedRoot, 'browser-marker.txt'), 'utf8').trim();
        } catch {
          return '';
        }
      }, {
        message: 'the terminal-created marker must be visible on the host workspace',
        timeout: smokeConfig.timeouts.navigation,
      }).toBe(fixture.browserMarker);
      expect(firstDiagnostics.actionableEvents(), 'the connected terminal page must have no browser errors').toEqual([]);
      firstDiagnostics.pause();

      // This close is the detach probe, not cleanup. Kill still uses the helper below.
      let unloadDeletes = 0;
      first.terminalPage.on('request', (request) => {
        if (request.method() === 'DELETE' && new URL(request.url()).pathname === `/webtty/sessions/${first.session.id}`) unloadDeletes += 1;
      });
      await first.terminalPage.close();
      await expect.poll(async () => {
        const detachedRows = await page.evaluate(async () => {
          const response = await fetch('/webtty/live-sessions', { credentials: 'same-origin', cache: 'no-store' });
          if (!response.ok) throw new Error('Live Sessions list failed after tab close.');
          return response.json();
        });
        const row = detachedRows.sessions?.find((candidate) => candidate.id === first.session.id);
        if (row?.status === 'exited') requireDetachedShell(detachedRows, first.session.id);
        if (row?.status !== 'detached' || row.viewerCount !== 0) return false;
        requireDetachedShell(detachedRows, first.session.id);
        return true;
      }, { message: 'tab close must leave the same live shell detached with zero viewers' }).toBe(true);
      expect(unloadDeletes, 'tab close must never send a terminal DELETE').toBe(0);
      const tabCloseView = await attachFromLiveSessions(page, first.session.id, 'owner');
      await expect(tabCloseView.frame.locator('#status')).toHaveText('Connected');
      const tabCloseMarker = `tab-close-${crypto.randomUUID()}`;
      const tabCloseInput = await browserMutation(page, `/webtty/sessions/${first.session.id}/input`, {
        body: { data: `printf '%s\\n' '${tabCloseMarker}' > tab-close-marker.txt\r` },
      });
      expect(tabCloseInput).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => {
        try { return fs.readFileSync(path.join(fixture.nestedRoot, 'tab-close-marker.txt'), 'utf8').trim(); } catch { return ''; }
      }, { message: 'the same reattached shell must execute input after its original tab closes' }).toBe(tabCloseMarker);
      await closeTerminal(first, { requestPage: page });
      // The page closes the view of a shell that exited when it next reads the list. Until then it still shows an owned
      // running shell, and Close panel would ask Keep running / Stop it / Cancel instead of closing.
      await expect(tabCloseView.content.locator('#liveSessionsViewer')).toBeHidden({ timeout: smokeConfig.timeouts.navigation });
      await tabCloseView.panel.getByRole('button', { name: 'Close panel', exact: true }).click();
      await expect(tabCloseView.panel).toBeHidden();
      await firstDiagnostics.flush();

      const legacyUrl = new URL('/webtty/', smokeConfig.baseURL);
      legacyUrl.searchParams.set('dir', fixture.relativeDirectory);
      const legacyPage = await page.context().newPage();
      let legacyCreationRequests = 0;
      legacyPage.on('request', (request) => {
        const requestUrl = new URL(request.url());
        if (request.method() === 'POST' && requestUrl.pathname === '/webtty/sessions') {
          legacyCreationRequests += 1;
        }
      });
      const legacyNavigation = await legacyPage.goto(legacyUrl.toString(), { waitUntil: 'load' });
      expect(legacyNavigation?.status()).toBe(200);
      // A page without a launch or attach handoff (a legacy ?dir= URL, or a reload after the fragment was
      // consumed) only points back to Live Sessions.
      await expect(legacyPage.locator('#status')).toHaveText('Reopen terminal');
      await expect(legacyPage.locator('#message')).toContainText('Reopen this terminal from Live Sessions');
      expect(legacyCreationRequests, 'a legacy ?dir= URL must never create a terminal session').toBe(0);
      await legacyPage.close();

      const second = await openTerminalFromExplorer(page, fixture.nestedDirectoryPath, undefined, terminals);
      const secondDiagnostics = attachPageDiagnostics(second.terminalPage, testInfo, 'webtty-second-terminal');
      await waitForConnectedTerminal(second.terminalPage);
      expect(second.session.cwd).toBe(fixture.relativeDirectory);
      expect(second.session.target.kind).toBe('box');
      expect(second.launch).not.toBe(first.launch);
      expect(secondDiagnostics.actionableEvents(), 'WebTTY must remain available after normal terminal cleanup').toEqual([]);
      secondDiagnostics.pause();
      await closeTerminal(second);
      await secondDiagnostics.flush();

      if (readOnlyAgent) {
        const readOnlyTerminal = await openTerminalFromExplorer(
          page,
          fixture.nestedDirectoryPath,
          (target) => target.kind === 'agent'
            && target.label === readOnlyAgent.agentName
            && target.detail === `${readOnlyAgent.repoName}/${readOnlyAgent.agentName}`
            && target.access === 'ro'
            && target.cwdDisplay === readOnlyAgent.mapping.translatedCwd,
          terminals,
        );
        const readOnlyDiagnostics = attachPageDiagnostics(
          readOnlyTerminal.terminalPage,
          testInfo,
          'webtty-read-only-agent-terminal',
        );
        await waitForConnectedTerminal(readOnlyTerminal.terminalPage);
        await waitForAgentExecDelta(initialRuntime, readOnlyAgent, readOnlyAgent.execIds, 1);
        const readOnlyCommand = [
          'printf \'__WEBTTY_RO_HOSTNAME__\'; hostname; printf \'__WEBTTY_RO_HOSTNAME_END__\\n\'',
          `if printf 'write-must-fail\\n' > '${fixture.readOnlyProbeName}'; then cat -- read-only-succeeded-marker.txt; else cat -- read-only-refused-marker.txt; fi`,
        ].join('; ') + '\r';
        const readOnlyInput = await browserMutation(
          readOnlyTerminal.terminalPage,
          `/webtty/sessions/${encodeURIComponent(readOnlyTerminal.session.id)}/input`,
          { body: { data: readOnlyCommand } },
        );
        expect(readOnlyInput).toMatchObject({ status: 200, payload: { ok: true } });
        await expect.poll(() => readOnlyTerminal.terminalPage.locator('#terminal .xterm-rows').innerText(), {
          message: 'the read-only terminal must prove its exact independently inspected container hostname',
          timeout: smokeConfig.timeouts.navigation,
        }).toMatch(new RegExp(
          `__WEBTTY_RO_HOSTNAME__\\s*${escapeRegExp(readOnlyAgent.hostname)}\\s*__WEBTTY_RO_HOSTNAME_END__`,
        ));
        await expect(readOnlyTerminal.terminalPage.locator('#terminal .xterm-rows')).toContainText(
          fixture.readOnlyRefusedMarker,
        );
        await expect(readOnlyTerminal.terminalPage.locator('#terminal .xterm-rows')).not.toContainText(
          fixture.readOnlySucceededMarker,
        );
        expect(
          fs.existsSync(path.join(fixture.nestedRoot, fixture.readOnlyProbeName)),
          'the read-only agent target must not create the probe in the host workspace',
        ).toBe(false);
        expect(readOnlyDiagnostics.actionableEvents(), 'the read-only terminal must remain browser-error-free').toEqual([]);
        readOnlyDiagnostics.pause();
        await closeTerminal(readOnlyTerminal);
        await readOnlyDiagnostics.flush();
        await waitForAgentExecDelta(initialRuntime, readOnlyAgent, readOnlyAgent.execIds, 0);
        readOnlyTargetExercised = true;
      } else {
        expect(initialRuntime.eligibleTargets.filter((target) => target.access === 'ro')).toHaveLength(0);
        expect(firstChooser.discovery.targets.filter((target) => (
          target.kind === 'agent' && target.access === 'ro'
        ))).toHaveLength(0);
      }

      const initialAgentMarkerBaseline = collectAgentMarkerTokens(initialRuntime, initialGitAgent);
      const agentTerminal = await openTerminalFromExplorer(
        page,
        fixture.nestedDirectoryPath,
        (target) => target.kind === 'agent'
          && target.label === initialGitAgent.agentName
          && target.detail === `${initialGitAgent.repoName}/${initialGitAgent.agentName}`,
        terminals,
      );
      const agentDiagnostics = attachPageDiagnostics(agentTerminal.terminalPage, testInfo, 'webtty-agent-terminal');
      expect(agentTerminal.session.cwd).toBe(fixture.relativeDirectory);
      expect(agentTerminal.session.target).toEqual(publicTarget(agentTerminal.selectedTarget));
      expect(agentTerminal.session.target.kind).toBe('agent');
      expect(agentTerminal.session.target.cwdDisplay).toBe(initialGitAgent.mapping.translatedCwd);
      await expect(agentTerminal.terminalPage.locator('#target')).toContainText(initialGitAgent.agentName);
      await expect(agentTerminal.terminalPage.locator('#directory')).toHaveText(initialGitAgent.mapping.translatedCwd);
      await expect(agentTerminal.terminalPage.locator('#access')).toHaveText(
        initialGitAgent.mapping.access === 'ro' ? 'Read only folder mapping' : 'Read and write folder mapping',
      );
      await waitForConnectedTerminal(agentTerminal.terminalPage);
      await waitForAgentExecDelta(initialRuntime, initialGitAgent, initialGitAgent.execIds, 1);
      const initialAgentMarker = await waitForSingleNewAgentMarker(
        initialRuntime,
        initialGitAgent,
        initialAgentMarkerBaseline,
      );

      const agentCommand = [
        'printf \'__WEBTTY_AGENT_PWD__%s__\\n\' "$PWD"',
        'printf \'__WEBTTY_AGENT_HOSTNAME__\'; hostname; printf \'__WEBTTY_AGENT_HOSTNAME_END__\\n\'',
        'printf \'__WEBTTY_AGENT_HOST__\'',
        'cat -- host-marker.txt',
        'printf \'__WEBTTY_AGENT_HOST_END__\\n\'',
        `printf '%s\\n' '${fixture.agentBrowserMarker}' > agent-browser-marker.txt`,
      ].join('; ') + '\r';
      const agentInput = await browserMutation(
        agentTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(agentTerminal.session.id)}/input`,
        { body: { data: agentCommand } },
      );
      expect(agentInput).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => agentTerminal.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the agent terminal must report its independently translated cwd',
        timeout: smokeConfig.timeouts.navigation,
      }).toContain(`__WEBTTY_AGENT_PWD__${initialGitAgent.mapping.translatedCwd}__`);
      await expect.poll(() => agentTerminal.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the agent terminal must report the independently inspected exact container hostname',
        timeout: smokeConfig.timeouts.navigation,
      }).toMatch(new RegExp(
        `__WEBTTY_AGENT_HOSTNAME__\\s*${escapeRegExp(initialGitAgent.hostname)}\\s*__WEBTTY_AGENT_HOSTNAME_END__`,
      ));
      await expect(agentTerminal.terminalPage.locator('#terminal .xterm-rows')).toContainText(fixture.hostMarker);
      await expect.poll(() => {
        try {
          return fs.readFileSync(path.join(fixture.nestedRoot, 'agent-browser-marker.txt'), 'utf8').trim();
        } catch {
          return '';
        }
      }, {
        message: 'the agent terminal-created marker must be visible on the host workspace',
        timeout: smokeConfig.timeouts.navigation,
      }).toBe(fixture.agentBrowserMarker);

      const resize = await browserMutation(
        agentTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(agentTerminal.session.id)}/resize`,
        { body: { cols: 97, rows: 31 } },
      );
      expect(resize).toMatchObject({ status: 200, payload: { ok: true } });
      const sizeInput = await browserMutation(
        agentTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(agentTerminal.session.id)}/input`,
        { body: { data: "printf '__WEBTTY_SIZE__\\n'; stty size; printf '__WEBTTY_SIZE_END__\\n'\r" } },
      );
      expect(sizeInput).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => agentTerminal.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the agent PTY must report the exact requested terminal size',
        timeout: smokeConfig.timeouts.navigation,
      }).toMatch(/__WEBTTY_SIZE__\s+31 97\s+__WEBTTY_SIZE_END__/);

      const foregroundSeconds = 347;
      const foregroundInput = await browserMutation(
        agentTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(agentTerminal.session.id)}/input`,
        { body: { data: `sleep ${foregroundSeconds}\r` } },
      );
      expect(foregroundInput).toMatchObject({ status: 200, payload: { ok: true } });
      const foregroundPattern = new RegExp(`(?:^|\\s)sleep ${foregroundSeconds}(?:$|\\s)`);
      await waitForAgentProcess(initialRuntime, initialGitAgent, foregroundPattern, true);
      expect(agentDiagnostics.actionableEvents(), 'the live agent terminal must have no browser errors').toEqual([]);
      agentDiagnostics.pause();
      await closeTerminal(agentTerminal);
      await agentDiagnostics.flush();
      await waitForAgentExecDelta(initialRuntime, initialGitAgent, initialGitAgent.execIds, 0);
      await waitForAgentProcess(initialRuntime, initialGitAgent, foregroundPattern, false);
      await waitForAgentMarker(initialRuntime, initialGitAgent, initialAgentMarker, false);

      const replacementVictimMarkerBaseline = collectAgentMarkerTokens(initialRuntime, initialGitAgent);
      const replacementVictim = await openTerminalFromExplorer(
        page,
        fixture.nestedDirectoryPath,
        (target) => target.kind === 'agent'
          && target.label === initialGitAgent.agentName
          && target.detail === `${initialGitAgent.repoName}/${initialGitAgent.agentName}`,
        terminals,
      );
      const replacementVictimDiagnostics = attachPageDiagnostics(
        replacementVictim.terminalPage,
        testInfo,
        'webtty-agent-replacement-victim',
      );
      await waitForConnectedTerminal(replacementVictim.terminalPage);
      await waitForAgentExecDelta(initialRuntime, initialGitAgent, initialGitAgent.execIds, 1);
      const replacementVictimMarker = await waitForSingleNewAgentMarker(
        initialRuntime,
        initialGitAgent,
        replacementVictimMarkerBaseline,
      );
      expect(replacementVictimMarker).toMatch(/^ploinky-webtty-marker:[A-Za-z0-9_-]{24,128}$/);
      const replacementVictimSeconds = 367;
      const replacementVictimInput = await browserMutation(
        replacementVictim.terminalPage,
        `/webtty/sessions/${encodeURIComponent(replacementVictim.session.id)}/input`,
        { body: { data: `sleep ${replacementVictimSeconds}\r` } },
      );
      expect(replacementVictimInput).toMatchObject({ status: 200, payload: { ok: true } });
      const replacementVictimPattern = new RegExp(`(?:^|\\s)sleep ${replacementVictimSeconds}(?:$|\\s)`);
      await waitForAgentProcess(initialRuntime, initialGitAgent, replacementVictimPattern, true);
      expect(replacementVictimDiagnostics.actionableEvents(), 'the replacement victim must be healthy before target removal').toEqual([]);

      const survivingBox = await openTerminalFromExplorer(page, fixture.nestedDirectoryPath, undefined, terminals);
      const survivingBoxDiagnostics = attachPageDiagnostics(survivingBox.terminalPage, testInfo, 'webtty-surviving-box');
      expect(survivingBox.session.target.kind).toBe('box');
      await waitForConnectedTerminal(survivingBox.terminalPage);
      const shellNonce = `shell-${crypto.randomUUID()}`;
      const beforePath = path.join(fixture.nestedRoot, 'box-shell-before-restart.txt');
      const afterPath = path.join(fixture.nestedRoot, 'box-shell-after-restart.txt');
      const beforeInput = await browserMutation(survivingBox.terminalPage, `/webtty/sessions/${survivingBox.session.id}/input`, {
        body: { data: `WEBTTY_CONTINUITY='${shellNonce}'; printf '%s:%s\\n' "$$" "$WEBTTY_CONTINUITY" > box-shell-before-restart.txt\r` },
      });
      expect(beforeInput).toMatchObject({ status: 200, payload: { ok: true } });
      let shellIdentity = '';
      await expect.poll(() => {
        try { shellIdentity = fs.readFileSync(beforePath, 'utf8').trim(); } catch { shellIdentity = ''; }
        return shellIdentity;
      }, { message: 'the owned Box shell must record its process and unique shell state before the agent restart' })
        .toMatch(new RegExp(`^[1-9][0-9]*:${escapeRegExp(shellNonce)}$`));
      expect(survivingBoxDiagnostics.actionableEvents(), 'the Box shell must be healthy before detaching').toEqual([]);
      survivingBoxDiagnostics.pause();
      await survivingBox.terminalPage.close();
      await survivingBoxDiagnostics.flush();
      await expect.poll(async () => {
        const response = await page.request.get('/webtty/live-sessions');
        expect(response.ok()).toBe(true);
        const rows = await response.json();
        const row = rows.sessions?.find((candidate) => candidate.id === survivingBox.session.id);
        if (row?.status === 'exited') requireDetachedShell(rows, survivingBox.session.id);
        if (row?.status !== 'detached' || row.viewerCount !== 0) return false;
        requireDetachedShell(rows, survivingBox.session.id);
        return true;
      }, { message: 'the owned Box shell must remain detached before the unrelated agent restart' }).toBe(true);

      const replacementChooser = await openPlainTerminalDiscovery(page, fixture.nestedDirectoryPath);
      const staleGitTarget = replacementChooser.discovery.targets.find((target) => (
        target.kind === 'agent'
        && target.label === initialGitAgent.agentName
        && target.detail === `${initialGitAgent.repoName}/${initialGitAgent.agentName}`
      ));
      expect(staleGitTarget).toBeTruthy();
      replacementVictimDiagnostics.setExpectedOffline(true);
      const restartAgentResult = await restartPloinkyTarget('gitAgent', fixture);
      expect(restartAgentResult.stderr).not.toMatch(/failed to (?:restart|start)|managed restart failed/i);
      expect(restartAgentResult.stdout).toMatch(/✓ Agent restarted(?: \([^)]+\))?\./);
      await expect.poll(() => collectExactAgentState(initialRuntime, initialGitAgent).present, {
        message: 'targeted restart must remove the exact predecessor agent container',
        timeout: smokeConfig.timeouts.relay,
      }).toBe(false);
      await persistEvidenceAfter(async () => {
        // The client ends a retired terminal's stream with the server's exit notification and shows exactly Closed.
        await expect(replacementVictim.terminalPage.locator('#status')).toHaveText('Closed');
        replacementVictimDiagnostics.setExpectedOffline(false);
        expect(
          replacementVictimDiagnostics.actionableEvents(),
          'active target replacement may interrupt transport but must not produce an unhandled browser failure',
        ).toEqual([]);
        // The restart changed the edge generation; refresh the browser proof before the one DELETE.
        await closeTerminal(replacementVictim, { refreshProof: true });
      }, () => replacementVictimDiagnostics.flush(), (failure) => testInfo.attach('webtty-replacement-victim-diagnostics-flush-failure.json', {
        body: Buffer.from(JSON.stringify(failure)),
        contentType: 'application/json',
      }));

      const replacementRuntimeBeforeStale = collectWebttyRuntimeEvidence({
        baseURL: smokeConfig.baseURL,
        workspaceRoot: fixture.workspaceRoot,
        selectedDirectory: fixture.nestedRoot,
        ...runtimeBinding,
      });
      const replacementBeforeStale = requireAgentEvidence(
        replacementRuntimeBeforeStale,
        'gitAgent',
        { eligible: true },
      );
      expect(replacementBeforeStale.containerId).not.toBe(initialGitAgent.containerId);
      const replacementMarkersBeforeStale = collectAgentMarkerTokens(
        replacementRuntimeBeforeStale,
        replacementBeforeStale,
      );
      const staleCheckpoint = checkpointPageDiagnostics(page, 'stale predecessor launch rejection');
      const staleConsole = waitForExact404Console(page, '/webtty/sessions');
      const staleLaunchSubmittedAt = Date.now();
      const staleObservation = await runWhileObservingNoAgentShell(
        replacementRuntimeBeforeStale,
        replacementBeforeStale,
        replacementBeforeStale.execIds,
        replacementMarkersBeforeStale,
        () => browserMutation(page, '/webtty/sessions', {
          body: { launch: staleGitTarget.launch, cols: 80, rows: 24, closePolicy: 'keep' },
        }),
      );
      const staleLaunchObservedAt = Date.now();
      expect(
        staleLaunchSubmittedAt,
        'the predecessor launch must still be live when replacement revalidation is submitted',
      ).toBeLessThan(replacementChooser.discovery.expiresAt);
      expect(
        staleLaunchObservedAt,
        'the predecessor rejection must complete before expiry can satisfy it ambiguously',
      ).toBeLessThan(replacementChooser.discovery.expiresAt);
      const staleLaunch = staleObservation.value;
      expect(staleLaunch).toMatchObject({
        status: 404,
        payload: { ok: false, error: 'terminal_launch_unavailable' },
      });
      await staleConsole;
      acknowledgeExactPageDiagnostics(
        page,
        staleCheckpoint,
        expectedHttpFailureDiagnostics('/webtty/sessions', { status: 404 }),
      );
      await waitForAgentExecDelta(
        replacementRuntimeBeforeStale,
        replacementBeforeStale,
        replacementBeforeStale.execIds,
        0,
      );
      await expect.poll(() => collectAgentMarkerTokens(
        replacementRuntimeBeforeStale,
        replacementBeforeStale,
      ), {
        message: 'a stale predecessor launch must not create a marker-bearing shell in the replacement',
        timeout: smokeConfig.timeouts.navigation,
      }).toEqual(replacementMarkersBeforeStale);

      const replacementRuntime = collectWebttyRuntimeEvidence({
        baseURL: smokeConfig.baseURL,
        workspaceRoot: fixture.workspaceRoot,
        selectedDirectory: fixture.nestedRoot,
        ...runtimeBinding,
      });
      const replacementGitAgent = requireAgentEvidence(replacementRuntime, 'gitAgent', { eligible: true });
      expect(replacementGitAgent.containerId).toBe(replacementBeforeStale.containerId);
      expect(replacementGitAgent.instanceId).toBe(initialGitAgent.instanceId);
      expect(replacementGitAgent.enableGeneration).toBe(initialGitAgent.enableGeneration);
      const consumedDiscoveryId = replacementChooser.discovery.id;
      const cancellationCheckpoint = checkpointPageDiagnostics(page, 'consumed discovery cancellation');
      const cancellationPath = `/webtty/target-discoveries/${encodeURIComponent(consumedDiscoveryId)}`;
      const cancellationUrl = new URL(cancellationPath, smokeConfig.baseURL).toString();
      const cancellationRequests = [];
      const cancellationSequence = [];
      const onCancellationRequest = (request) => {
        if (request.url() === cancellationUrl && request.method() === 'DELETE') {
          cancellationRequests.push(request);
          cancellationSequence.push('cancellation request');
        } else if (request.method() === 'POST'
          && new URL(request.url()).pathname === '/webtty/target-discoveries') {
          cancellationSequence.push('replacement discovery request');
        }
      };
      const onCancellationResponse = (response) => {
        if (response.url() === cancellationUrl && response.request().method() === 'DELETE') {
          cancellationSequence.push('cancellation response');
        }
      };
      page.on('request', onCancellationRequest);
      page.on('response', onCancellationResponse);
      try {
        const cancellationResponsePromise = page.waitForResponse((response) => (
          response.url() === cancellationUrl
          && response.request().method() === 'DELETE'
        ), { timeout: smokeConfig.timeouts.action });
        const cancellationFinishedPromise = page.waitForEvent('requestfinished', {
          predicate: (request) => request.url() === cancellationUrl
            && request.method() === 'DELETE',
          timeout: smokeConfig.timeouts.action,
        });
        const refreshedDiscoveryPromise = refreshTerminalChooser(
          replacementChooser,
          fixture.nestedDirectoryPath,
        );
        const [cancellationResponse, cancellationFinishedRequest, refreshedDiscovery] = await Promise.all([
          cancellationResponsePromise,
          cancellationFinishedPromise,
          refreshedDiscoveryPromise,
        ]);
        expect(cancellationResponse.url()).toBe(cancellationUrl);
        expect(cancellationResponse.request().method()).toBe('DELETE');
        expect(cancellationResponse.status()).toBe(404);
        expect(cancellationFinishedRequest).toBe(cancellationResponse.request());
        expect(cancellationFinishedRequest.failure()).toBeNull();
        expect(await cancellationResponse.json()).toEqual({ ok: false, error: 'not_found' });
        expect(refreshedDiscovery.id).not.toBe(consumedDiscoveryId);
        expect(cancellationRequests).toHaveLength(1);
        expect(cancellationRequests[0]).toBe(cancellationResponse.request());
        expect(cancellationSequence).toEqual([
          'cancellation request',
          'cancellation response',
          'replacement discovery request',
        ]);
        acknowledgeExactPageDiagnostics(
          page,
          cancellationCheckpoint,
          expectedDiscoveryCancellationDiagnostics(consumedDiscoveryId),
        );
        replacementChooser.discovery = refreshedDiscovery;
      } finally {
        page.off('request', onCancellationRequest);
        page.off('response', onCancellationResponse);
      }
      const refreshedDiscovery = replacementChooser.discovery;
      const refreshedTargets = refreshedDiscovery.targets;
      expect(sortedTargets(refreshedTargets.filter((target) => target.kind === 'agent')))
        .toEqual(sortedTargets(replacementRuntime.eligibleTargets));
      const refreshedGitTarget = refreshedTargets.find((target) => (
        target.kind === 'agent'
        && target.label === replacementGitAgent.agentName
        && target.detail === `${replacementGitAgent.repoName}/${replacementGitAgent.agentName}`
      ));
      expect(refreshedGitTarget?.launch).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
      expect(refreshedGitTarget?.launch).not.toBe(staleGitTarget.launch);

      const replacementTerminalMarkerBaseline = collectAgentMarkerTokens(
        replacementRuntime,
        replacementGitAgent,
      );
      const replacementTerminal = await selectTerminalTarget(
        replacementChooser,
        (target) => target.launch === refreshedGitTarget.launch,
        terminals,
      );
      const replacementDiagnostics = attachPageDiagnostics(
        replacementTerminal.terminalPage,
        testInfo,
        'webtty-replacement-agent-terminal',
      );
      await waitForConnectedTerminal(replacementTerminal.terminalPage);
      await waitForAgentExecDelta(
        replacementRuntime,
        replacementGitAgent,
        replacementGitAgent.execIds,
        1,
      );
      const replacementTerminalMarker = await waitForSingleNewAgentMarker(
        replacementRuntime,
        replacementGitAgent,
        replacementTerminalMarkerBaseline,
      );
      const replacementInput = await browserMutation(
        replacementTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(replacementTerminal.session.id)}/input`,
        { body: { data: "printf '__WEBTTY_REPLACEMENT_HOSTNAME__'; hostname; printf '__WEBTTY_REPLACEMENT_HOSTNAME_END__\\n'; printf '__WEBTTY_REPLACEMENT_PWD__%s__\\n' \"$PWD\"\r" } },
      );
      expect(replacementInput).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => replacementTerminal.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the replacement terminal must bind output to the independently inspected replacement container',
        timeout: smokeConfig.timeouts.navigation,
      }).toMatch(new RegExp(
        `__WEBTTY_REPLACEMENT_HOSTNAME__\\s*${escapeRegExp(replacementGitAgent.hostname)}\\s*__WEBTTY_REPLACEMENT_HOSTNAME_END__`,
      ));
      await expect.poll(() => replacementTerminal.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the replacement terminal must use the independently translated cwd',
        timeout: smokeConfig.timeouts.navigation,
      }).toContain(`__WEBTTY_REPLACEMENT_PWD__${replacementGitAgent.mapping.translatedCwd}__`);

      const survivingBoxView = await attachFromLiveSessions(page, survivingBox.session.id, 'owner');
      await expect(survivingBoxView.frame.locator('#status')).toHaveText('Connected');
      const afterInput = await browserMutation(page, `/webtty/sessions/${survivingBox.session.id}/input`, {
        body: { data: `printf '%s:%s\\n' "$$" "$WEBTTY_CONTINUITY" > box-shell-after-restart.txt\r` },
      });
      expect(afterInput).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => {
        try { return fs.readFileSync(afterPath, 'utf8').trim(); } catch { return ''; }
      }, { message: 'the same reattached Box shell must execute input with its original process and shell state' })
        .toBe(shellIdentity);
      await closeTerminal(survivingBox, { requestPage: page });
      await expect(survivingBoxView.content.locator('#liveSessionsViewer')).toBeHidden({ timeout: smokeConfig.timeouts.navigation });
      await survivingBoxView.panel.getByRole('button', { name: 'Close panel', exact: true }).click();
      await expect(survivingBoxView.panel).toBeHidden();

      const logoutSleepSeconds = 353;
      const logoutSleepInput = await browserMutation(
        replacementTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(replacementTerminal.session.id)}/input`,
        { body: { data: `sleep ${logoutSleepSeconds}\r` } },
      );
      expect(logoutSleepInput).toMatchObject({ status: 200, payload: { ok: true } });
      const logoutSleepPattern = new RegExp(`(?:^|\\s)sleep ${logoutSleepSeconds}(?:$|\\s)`);
      await waitForAgentProcess(replacementRuntime, replacementGitAgent, logoutSleepPattern, true);
      expect(replacementDiagnostics.actionableEvents(), 'the replacement agent terminal must remain error-free before logout').toEqual([]);
      replacementDiagnostics.setExpectedOffline(true);
      // The deliberate logout lands on the public inert signed-out page. Landing on the protected root would send the
      // logged-out primary page to an idle UserPersisto login wizard that starts Google sign-in while the owner and
      // watcher work runs, and the intentional re-login below would then abandon that earlier document.
      primaryAuthLifecycle = observePrimaryAuthLifecycle(page);
      expect(await hasAuthenticatedSession(page.request), 'the primary session must be authenticated before the deliberate logout').toBe(true);
      await page.goto(`/auth/logout?${new URLSearchParams({ returnTo: '/auth/logged-out' })}`, { waitUntil: 'load' });
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load' }),
        page.locator('form[action^="/auth/logout"] button[type="submit"]').click(),
      ]);
      const loggedOutLocation = new URL(page.url());
      expect({ origin: loggedOutLocation.origin, pathname: loggedOutLocation.pathname }, 'the logout must land on the inert signed-out page')
        .toEqual({ origin: new URL(smokeConfig.baseURL).origin, pathname: '/auth/logged-out' });
      await expect(page.getByRole('heading', { name: 'Signed out', exact: true })).toBeVisible();
      await requireUnauthenticatedTokenRoute(page.request);
      await waitForAgentExecDelta(
        replacementRuntime,
        replacementGitAgent,
        replacementGitAgent.execIds,
        1,
      );
      await waitForAgentProcess(replacementRuntime, replacementGitAgent, logoutSleepPattern, true);
      await waitForAgentMarker(replacementRuntime, replacementGitAgent, replacementTerminalMarker, true);
      await expect(replacementTerminal.terminalPage.locator('#status')).not.toHaveText('Connected');
      replacementDiagnostics.setExpectedOffline(false);
      expect(
        replacementDiagnostics.actionableEvents(),
        'logout may detach transport but must not produce an unhandled browser failure',
      ).toEqual([]);

      ownerReattachContext = await browser.newContext({ baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true });
      const ownerReattachPage = await ownerReattachContext.newPage();
      const ownerViewDiagnostics = attachPageDiagnostics(ownerReattachPage, testInfo, 'webtty-owner-reattach');
      await observeExplorerPluginReadiness(ownerReattachPage);
      await openExplorer(ownerReattachPage, { account: smokeConfig.primaryUser, hash: fixture.explorerHash });
      const reauthenticatedOwner = await readAuthenticatedPrincipal(ownerReattachPage, smokeConfig.primaryUser);
      expect(reauthenticatedOwner.id).toBe(admin.id);
      cleanupPage = ownerReattachPage;
      const ownerView = await attachFromLiveSessions(ownerReattachPage, replacementTerminal.session.id, 'owner');
      await expect(ownerView.frame.locator('#status')).toHaveText('Connected');
      await expect(ownerView.frame.locator('#terminal .xterm-rows')).toContainText('__WEBTTY_REPLACEMENT_PWD__');
      const resumeMarker = `reattach-${crypto.randomUUID()}`;
      await ownerView.frame.locator('#terminal .xterm-helper-textarea').press('Control+C');
      await waitForAgentProcess(replacementRuntime, replacementGitAgent, logoutSleepPattern, false);
      await ownerView.frame.locator('#terminal .xterm-helper-textarea').pressSequentially(`printf '%s\\n' '${resumeMarker}' > reattach-marker.txt`);
      await ownerView.frame.locator('#terminal .xterm-helper-textarea').press('Enter');
      await expect.poll(() => {
        try { return fs.readFileSync(path.join(fixture.nestedRoot, 'reattach-marker.txt'), 'utf8').trim(); } catch { return ''; }
      }, { message: 'the reattached owner must type a marker that executes in the existing shell' }).toBe(resumeMarker);

      watcherContext = await browser.newContext({ baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true });
      const watcherPage = await watcherContext.newPage();
      const watcherDiagnostics = attachPageDiagnostics(watcherPage, testInfo, 'webtty-foreign-admin-watcher');
      await observeExplorerPluginReadiness(watcherPage);
      await openExplorer(watcherPage, { account: watcherAccount, hash: fixture.explorerHash });
      const watcher = await readAuthenticatedPrincipal(watcherPage, watcherAccount);
      assertDistinctAuthenticatedPrincipals(admin, watcher);
      expect(watcher.roles).toContain('admin');
      const watcherView = await attachFromLiveSessions(watcherPage, replacementTerminal.session.id, 'watcher');
      await expect(watcherView.frame.locator('#status')).toHaveText('Connected');
      await expect(watcherView.frame.locator('#terminal .xterm-rows')).toContainText('__WEBTTY_REPLACEMENT_PWD__');
      const ownerInputPath = `/webtty/sessions/${replacementTerminal.session.id}/input`;
      const watcherCheckpoint = watcherDiagnostics.checkpoint();
      const deniedOwnerInput = await browserMutation(watcherPage, ownerInputPath, { body: { data: 'forbidden\r' } });
      expect(deniedOwnerInput).toMatchObject({ status: 403, payload: { ok: false, error: 'owner_required' } });
      const ownerInputUrl = new URL(ownerInputPath, smokeConfig.baseURL).toString();
      watcherDiagnostics.acknowledgeExact(watcherCheckpoint, [
        diagnosticEventSignature({ kind: 'response', type: 'error', status: 403, url: ownerInputUrl, method: 'POST' }),
        diagnosticEventSignature({ kind: 'console', type: 'error', text: 'Failed to load resource: the server responded with a status of 403 (Forbidden)', location: { url: ownerInputUrl } }),
      ]);
      await watcherView.row.getByRole('button', { name: 'Kill', exact: true }).click();
      await watcherView.row.getByRole('button', { name: 'Confirm Kill', exact: true }).click();
      await waitForAgentExecDelta(replacementRuntime, replacementGitAgent, replacementGitAgent.execIds, 0);
      await waitForAgentMarker(replacementRuntime, replacementGitAgent, replacementTerminalMarker, false);
      await closeTerminal(replacementTerminal, { requestPage: ownerReattachPage });
      await replacementDiagnostics.flush();
      expect(ownerViewDiagnostics.actionableEvents(), 'the reattached owner must remain browser-error-free').toEqual([]);
      expect(watcherDiagnostics.actionableEvents(), 'the foreign administrator permits only the exact owner-required denial').toEqual([]);
      await watcherContext.close();
      await watcherDiagnostics.flush();
      watcherContext = null;
      await ownerReattachContext.close();
      await ownerViewDiagnostics.flush();
      ownerReattachContext = null;

      const primaryLifecycleCounts = primaryAuthLifecycle.counts();
      expect(
        primaryLifecycleCounts,
        'the logged-out primary page must start no login navigation, UserPersisto wizard document, Google start or Google sign-in request before the intentional re-login',
      ).toEqual({ loginNavigations: 0, wizardDocuments: 0, googleStartRequests: 0, googleSignInRequests: 0 });
      assertPageDiagnosticsClean(page, 'the logged-out primary page must be error-free before the intentional re-login');
      primaryAuthLifecycle.stop();
      await testInfo.attach('webtty-logout-lifecycle.json', {
        body: Buffer.from(JSON.stringify({ landing: '/auth/logged-out', ...primaryLifecycleCounts }, null, 2)),
        contentType: 'application/json',
      });
      await openExplorer(page, {
        account: smokeConfig.primaryUser,
        hash: fixture.explorerHash,
      });
      cleanupPage = page;
      await assertExplorerDirectory(page, fixture.parentDirectoryPath);
      const recoveryTerminalMarkerBaseline = collectAgentMarkerTokens(
        replacementRuntime,
        replacementGitAgent,
      );
      // Independent recorders for the recovery terminal exist before it opens, so its first stream cannot be missed.
      recoveryObservation = await armRouterRecoveryObservation(page.context(), { baseURL: smokeConfig.baseURL, timeoutMs: smokeConfig.timeouts.action });
      const restartRecoveryTerminal = await openTerminalFromExplorer(
        page,
        fixture.nestedDirectoryPath,
        (target) => target.kind === 'agent'
          && target.label === replacementGitAgent.agentName
          && target.detail === `${replacementGitAgent.repoName}/${replacementGitAgent.agentName}`,
        terminals,
      );
      const recoveryDiagnostics = attachPageDiagnostics(
        restartRecoveryTerminal.terminalPage,
        testInfo,
        'webtty-router-recovery-terminal',
      );
      await waitForConnectedTerminal(restartRecoveryTerminal.terminalPage);
      await waitForAgentExecDelta(
        replacementRuntime,
        replacementGitAgent,
        replacementGitAgent.execIds,
        1,
      );
      const recoveryTerminalMarker = await waitForSingleNewAgentMarker(
        replacementRuntime,
        replacementGitAgent,
        recoveryTerminalMarkerBaseline,
      );
      const restartSleepSeconds = 359;
      const restartSleepInput = await browserMutation(
        restartRecoveryTerminal.terminalPage,
        `/webtty/sessions/${encodeURIComponent(restartRecoveryTerminal.session.id)}/input`,
        { body: { data: `sleep ${restartSleepSeconds}\r` } },
      );
      expect(restartSleepInput).toMatchObject({ status: 200, payload: { ok: true } });
      const restartSleepPattern = new RegExp(`(?:^|\\s)sleep ${restartSleepSeconds}(?:$|\\s)`);
      await waitForAgentProcess(replacementRuntime, replacementGitAgent, restartSleepPattern, true);
      const recoveryAuthentication = captureRouterRecoveryAuthentication({
        baseURL: smokeConfig.baseURL,
        cookies: await page.context().cookies(smokeConfig.baseURL),
        principal: await readAuthenticatedPrincipal(page, smokeConfig.primaryUser),
        timeoutMs: smokeConfig.timeouts.action,
      });
      await recoveryObservation.bind({
        page: restartRecoveryTerminal.terminalPage,
        sessionId: restartRecoveryTerminal.session.id,
        viewId: restartRecoveryTerminal.viewId,
        mode: recoveryAuthentication.mode,
      });
      await waitForExplorerPluginRender(page);
      assertPageDiagnosticsClean(page, 'Explorer must be error-free before Router fault injection');
      // Only the recovery terminal is the outage target. Stop unrelated Explorer
      // background traffic without muting either page's diagnostic ledger.
      await page.goto('about:blank', {waitUntil: 'load'});
      expect(page.url()).toBe('about:blank');
      assertPageDiagnosticsClean(page, 'quiescing Explorer must not hide browser failures');
      primaryRecoveryCheckpoint = checkpointPageDiagnostics(page, 'quiescent Explorer during Router recovery');
      const explorerQuiescedAt = new Date().toISOString();
      expect(recoveryDiagnostics.actionableEvents(), 'the recovery terminal must remain error-free before Router crash').toEqual([]);
      const recoveryCheckpoint = recoveryDiagnostics.checkpoint('exact prior-epoch Router stream invalidation');
      recoveryCheckpointOpen = true;
      recoveryLedger = { diagnostics: recoveryDiagnostics, checkpoint: recoveryCheckpoint };
      const recoveryStreamPath = `/webtty/sessions/${encodeURIComponent(restartRecoveryTerminal.session.id)}/stream?view=${encodeURIComponent(restartRecoveryTerminal.viewId)}`;
      const crashedRouter = crashExactRoutingServer(replacementRuntime, replacementGitAgent);
      let recoveredRouter = null;
      let routerRecoveryFailure = '';
      await expect.poll(async () => {
        try {
          const candidate = collectExactRoutingServerIdentity(replacementRuntime);
          if (candidate.watchdogPid !== crashedRouter.watchdogPid
            || candidate.watchdogStartTime !== crashedRouter.watchdogStartTime
            || candidate.routerPid === crashedRouter.routerPid
            || candidate.routerStartTime === crashedRouter.routerStartTime) {
            return false;
          }
          await recoveryAuthentication.proveRestartedAuthentication();
          recoveredRouter = candidate;
          routerRecoveryFailure = '';
          return true;
        } catch (error) {
          routerRecoveryFailure = error?.message || String(error);
          return false;
        }
      }, {
        message: 'the existing Watchdog must restart a new exact RoutingServer after SIGKILL',
        timeout: smokeConfig.timeouts.relay,
        intervals: [500, 1_000, 2_000],
      }).toBe(true);
      expect(routerRecoveryFailure).toBe('');
      expect(recoveredRouter).toBeTruthy();
      const routerRecoveredAt = new Date().toISOString();
      recoveryMilestones = { cleanupVerified: false, retiredRouteProbed: false, stopDispatched: false, stopSettled: false, diagnosticsAcknowledged: false, terminalClosed: false };
      let recoveryStage = 'cleanup';
      let recoveryValidation = null;
      let recoveryFailure = null;
      let recoveredAuthentication = null;
      // The observation is persisted in sanitized form, on success and on failure, and its error never carries the
      // view, session or returnTo values that the raw diagnostics and assertions would quote.
      await persistEvidenceAfter(async () => {
        try {
          recoveredAuthentication = await recoveryAuthentication.recoverAfterCleanup({
            streamPath: recoveryStreamPath,
            verifyCleanup: async () => {
              await waitForAgentExecDelta(
                replacementRuntime,
                replacementGitAgent,
                replacementGitAgent.execIds,
                0,
              );
              await waitForAgentProcess(replacementRuntime, replacementGitAgent, restartSleepPattern, false);
              await waitForAgentMarker(replacementRuntime, replacementGitAgent, recoveryTerminalMarker, false);
              expect(collectWebttyRecoveryDirectoryState(replacementRuntime)).toEqual({
                recordCount: 0,
                temporaryCount: 0,
                otherCount: 0,
              });
              recoveryMilestones.cleanupVerified = true;
              recoveryStage = 'stop';
            },
            // Only after the independent cleanup: the client's own pagehide handler sends its one close intent and
            // stops the retry timer. The terminal is not navigated or closed until every owned request has settled.
            stopProducer: async () => {
              recoveryMilestones.retiredRouteProbed = true;
              recoveryMilestones.stopDispatched = true;
              await recoveryObservation.stopAfterCleanup();
              recoveryMilestones.stopSettled = true;
              recoveryStage = 'diagnostics';
            },
            closeTerminal: async () => {
              recoveryValidation = await recoveryObservation.validate();
              acknowledgeRouterRecovery(recoveryDiagnostics, recoveryCheckpoint, recoveryValidation.signatures);
              recoveryCheckpointOpen = false;
              recoveryMilestones.diagnosticsAcknowledged = true;
              expect(recoveryDiagnostics.actionableEvents().length, 'Router recovery diagnostics must match the exact derived records').toBe(0);
              // The final native close must not send a second close intent or produce any diagnostic.
              const finalCloseCheckpoint = recoveryDiagnostics.checkpoint('final native close of the recovery terminal');
              try {
                await restartRecoveryTerminal.terminalPage.close();
                recoveryDiagnostics.acknowledgeExact(finalCloseCheckpoint, []);
              } catch (error) {
                recoveryDiagnostics.closeWithoutAcknowledgement(finalCloseCheckpoint);
                throw new RouterRecoveryProofError('final-close', String(error?.name || 'Error'));
              }
              recoveryMilestones.terminalClosed = true;
              recoveryStage = 'session-continuity';
            },
            readCookies: () => page.context().cookies(smokeConfig.baseURL),
          });
        } catch (error) {
          recoveryFailure = error instanceof RouterRecoveryProofError ? error : new RouterRecoveryProofError(recoveryStage, String(error?.name || 'Error'));
          throw recoveryFailure;
        }
      }, () => testInfo.attach('webtty-router-recovery-oracle.json', {
        body: Buffer.from(JSON.stringify(recoveryObservation.project({ validation: recoveryValidation, failure: recoveryFailure, milestones: recoveryMilestones }), null, 2)),
        contentType: 'application/json',
      }), (failure) => testInfo.attach('webtty-router-recovery-oracle-persist-failure.json', {
        body: Buffer.from(JSON.stringify(failure)),
        contentType: 'application/json',
      }));
      await recoveryObservation.dispose();
      recoveryProofComplete = true;

      await openExplorer(page, {
        account: smokeConfig.primaryUser,
        hash: fixture.explorerHash,
      });
      await assertExplorerDirectory(page, fixture.parentDirectoryPath);
      acknowledgeExactPageDiagnostics(page, primaryRecoveryCheckpoint, []);
      primaryRecoveryCheckpoint = null;
      assertPageDiagnosticsClean(page, 'Explorer must reopen cleanly after verified Router recovery');
      const cleanupCheckpoint = checkpointPageDiagnostics(page, 'authenticated prior Router terminal DELETE');
      await closeTerminal(restartRecoveryTerminal, { requestPage: page, allowMissing: true });
      acknowledgeExactPageDiagnostics(page, cleanupCheckpoint, expectedHttpFailureDiagnostics(
        `/webtty/sessions/${restartRecoveryTerminal.session.id}`, { method: 'DELETE', status: 404 },
      ));
      const explorerReopenedAt = new Date().toISOString();
      const isolationHostMarker = `box-isolation-host-${crypto.randomUUID()}`;
      const isolationBrowserMarker = `box-isolation-browser-${crypto.randomUUID()}`;
      fs.writeFileSync(
        path.join(fixture.nestedRoot, 'box-isolation-host-marker.txt'),
        `${isolationHostMarker}\n`,
        { mode: 0o600 },
      );
      const isolatedBox = await openTerminalFromExplorer(page, fixture.nestedDirectoryPath, undefined, terminals);
      const isolatedBoxDiagnostics = attachPageDiagnostics(
        isolatedBox.terminalPage,
        testInfo,
        'webtty-box-after-agent-router-failures',
      );
      await waitForConnectedTerminal(isolatedBox.terminalPage);
      expect(isolatedBox.session.target.kind).toBe('box');
      const isolationInput = await browserMutation(
        isolatedBox.terminalPage,
        `/webtty/sessions/${encodeURIComponent(isolatedBox.session.id)}/input`,
        {
          body: {
            data: [
              "printf '__WEBTTY_BOX_ISOLATION_HOST__'",
              'cat -- box-isolation-host-marker.txt',
              "printf '__WEBTTY_BOX_ISOLATION_HOST_END__\\n'",
              `printf '%s\\n' '${isolationBrowserMarker}' > box-isolation-browser-marker.txt`,
            ].join('; ') + '\r',
          },
        },
      );
      expect(isolationInput).toMatchObject({ status: 200, payload: { ok: true } });
      await expect.poll(() => isolatedBox.terminalPage.locator('#terminal .xterm-rows').innerText(), {
        message: 'the Box terminal must read fresh application output after agent and Router failures',
        timeout: smokeConfig.timeouts.navigation,
      }).toContain(isolationHostMarker);
      await expect.poll(() => {
        try {
          return fs.readFileSync(
            path.join(fixture.nestedRoot, 'box-isolation-browser-marker.txt'),
            'utf8',
          ).trim();
        } catch {
          return '';
        }
      }, {
        message: 'the Box terminal must write through to the selected host folder after isolated failures',
        timeout: smokeConfig.timeouts.navigation,
      }).toBe(isolationBrowserMarker);
      expect(
        isolatedBoxDiagnostics.actionableEvents(),
        'the Box terminal must remain browser-error-free after isolated failures',
      ).toEqual([]);
      isolatedBoxDiagnostics.pause();
      await closeTerminal(isolatedBox);
      await isolatedBoxDiagnostics.flush();

      userContext = await browser.newContext({
        baseURL: smokeConfig.baseURL,
        ignoreHTTPSErrors: true,
      });
      const userPage = await userContext.newPage();
      await openExplorer(userPage, {
        account: smokeConfig.secondaryUser,
        hash: fixture.explorerHash,
      });
      await assertExplorerDirectory(userPage, fixture.parentDirectoryPath);
      const ordinaryUser = await readAuthenticatedPrincipal(userPage, smokeConfig.secondaryUser);
      assertDistinctAuthenticatedPrincipals(admin, ordinaryUser);
      expect(ordinaryUser.roles).not.toContain('admin');
      const userRow = userPage.locator(`tr[data-entry-path="${fixture.nestedDirectoryPath}"]`);
      await expect(userRow).toHaveCount(1, { timeout: smokeConfig.timeouts.navigation });
      await userRow.locator('.action-menu-trigger').click();
      await expect(userRow.getByRole('menuitem', { name: 'Open Terminal Here' })).toHaveCount(0);

      const deniedDiscovery = await browserMutation(userPage, '/webtty/target-discoveries', {
        body: { dir: fixture.relativeDirectory },
      });
      expect(deniedDiscovery).toMatchObject({
        status: 403,
        payload: { ok: false, error: 'administrator_required' },
      });
      const deniedCreation = await browserMutation(userPage, '/webtty/sessions', {
        body: { launch: 'A'.repeat(32), cols: 80, rows: 24, closePolicy: 'keep' },
      });
      expect(deniedCreation).toMatchObject({
        status: 403,
        payload: { ok: false, error: 'administrator_required' },
      });
      const deniedPageUrl = new URL('/webtty/', smokeConfig.baseURL);
      const directResponse = await userPage.goto(deniedPageUrl.toString(), { waitUntil: 'load' });
      expect(directResponse?.status()).toBe(403);
      await expect(userPage.locator('body')).toContainText('administrator_required');

      await testInfo.attach('webtty-core-evidence.json', {
        body: Buffer.from(JSON.stringify({
          origin: firstUrl.origin,
          relativeDirectory: fixture.relativeDirectory,
          chooserAccessibleName: 'Open terminal in',
          routerFaultIsolation: {explorerQuiescedAt, routerRecoveredAt, explorerReopenedAt, authentication: recoveredAuthentication},
          discoveryTargetCount: first.discovery.targets.length,
          serverDerivedRowsMatched: true,
          boxWasFirst: true,
          independentlyProvedAgentTargetCount: initialRuntime.eligibleTargets.length,
          readOnlyAgentTargetCount: initialRuntime.eligibleTargets.filter((target) => target.access === 'ro').length,
          readOnlyBrowserDisposition: readOnlyAgent
            ? 'write-refusal-proved'
            : 'not-present-in-exact-live-graph',
          readOnlyTargetExercised,
          readOnlyWriteRefused: readOnlyAgent ? true : null,
          isolatedAgentExcluded: true,
          launchFragmentStripped: true,
          launchReplayStatus: replay.status,
          crossSessionLaunchStatus: foreignLaunchAttempt.status,
          missingCsrfStatus: missingCsrf.status,
          forgedOriginStatus: forgedOrigin.status,
          initialCwd: first.session.cwd,
          hostMarkerRead: true,
          hostMarkerWritten: true,
          agentCwdMatchedIndependentMountProof: true,
          agentBidirectionalIo: true,
          agentResize: true,
          agentKillRemovedExecAndForegroundProcess: true,
          detachedBoxShellSurvivedUnrelatedAgentRestart: true,
          predecessorTargetRemoved: true,
          activeTargetReplacementRemovedExactMarkerContainer: true,
          staleLaunchStatus: staleLaunch.status,
          staleLaunchObservationSamples: staleObservation.samples,
          staleLaunchExactExecEventCount: staleObservation.exactEventCount,
          replacementTargetChangedImmutableContainer: true,
          replacementTargetPreservedCoordinatedIdentity: true,
          logoutKeptExecAndForegroundProcess: true,
          ownerReloginReplayedAndExecutedMarker: true,
          foreignAdminWatchOnlyAndKill: true,
          attachTokenAbsentFromQueryAndStorage: true,
          defaultRouterCrashRecoveryRemovedAgentExecAndForegroundProcess: true,
          boxAvailableAfterAgentAndRouterFailures: true,
          legacyDirectoryQueryCreatedSession: false,
          normalCloseKeptWebttyAvailable: true,
          tabCloseKeptShellAndSentNoDelete: true,
          ordinaryUserMenuItemVisible: false,
          ordinaryUserPageStatus: directResponse.status(),
          ordinaryUserDiscoveryStatus: deniedDiscovery.status,
          ordinaryUserCreationStatus: deniedCreation.status,
        }, null, 2)),
        contentType: 'application/json',
      });
    } catch (error) {
      primaryFailure = error;
      throw error;
    } finally {
      // Idempotent: the observer must be gone before the cleanup sign-in below navigates the primary page.
      primaryAuthLifecycle?.stop();
      // A failed recovery proof leaves every event actionable. Before the authorized teardown signs in, the owned recovery
      // producer is ended (it would otherwise keep retrying), a sanitized snapshot is kept, the open checkpoints are
      // closed without acknowledgement and the recorders are released. This is failure cleanup, never evidence that the
      // independent backend cleanup passed, and it cannot replace the primary error.
      if (recoveryObservation && !recoveryProofComplete) {
        await finalizeRouterRecoveryFailure({
          observation: recoveryObservation,
          persist: (finalization) => testInfo.attach('webtty-router-recovery-oracle-failure-cleanup.json', {
            body: Buffer.from(JSON.stringify(recoveryObservation.project({ milestones: recoveryMilestones, finalization }), null, 2)),
            contentType: 'application/json',
          }),
          closeCheckpoints: () => {
            if (recoveryCheckpointOpen) { recoveryCheckpointOpen = false; recoveryLedger.diagnostics.closeWithoutAcknowledgement(recoveryLedger.checkpoint); }
            if (primaryRecoveryCheckpoint) { const open = primaryRecoveryCheckpoint; primaryRecoveryCheckpoint = null; closePageDiagnosticsCheckpoint(page, open); }
          },
        });
      } else if (primaryRecoveryCheckpoint) {
        const open = primaryRecoveryCheckpoint;
        primaryRecoveryCheckpoint = null;
        closePageDiagnosticsCheckpoint(page, open);
      }
      await cleanupWebttyTerminals({
        terminals,
        priorFailure: primaryFailure,
        authenticate: async () => {
          const requestPage = cleanupPage.isClosed() ? page : cleanupPage;
          // This also renews authentication when an assertion failed immediately after logout.
          const principal = await signIn(requestPage, smokeConfig.primaryUser, '/auth/logged-out', { requireConfiguredPrincipal: true });
          expect(principal.roles).toContain('admin');
          return requestPage;
        },
        closeTerminal,
        closeContexts: async () => {
          const outcomes = await Promise.allSettled([
            userContext?.close(), foreignAdminContext?.close(), watcherContext?.close(), ownerReattachContext?.close(),
          ]);
          const errors = outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => outcome.reason);
          if (errors.length) throw new AggregateError(errors, 'WebTTY browser contexts could not be closed.');
        },
        removeFixture: () => fs.rmSync(fixture.fixtureRoot, { recursive: true, force: true }),
      });
    }
  });
});
