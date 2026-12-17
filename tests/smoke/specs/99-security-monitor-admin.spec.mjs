// Security Monitor admin page, in a real browser against the dedicated acceptance Box (plan section 7: A9 [5], A26, the parts of
// A31 that a browser sees, and the settings defaults). Four tests run in order:
//   1 always-visible administrator "N High" indicator, account-menu entry with "N High" count, tabs, and settings: AI off until a model is chosen, a five-minute learning window set through the page
//   2 A26: program name and command line with HTML and script text are shown as plain text and nothing runs
//   3 A9: "stop requested" is audited before the Marketplace call and the outcome after it, a finding about an earlier instance
//     shows the stale message and leaves the running instance alone, the current finding disables the agent, and the rows of
//     Explorer, UserPersisto, the monitor and Ploinky have no button
//   4 a non-administrator has no menu entry, cannot open the page, and gets 403 from the monitor's tools and the Marketplace call
//
// The spec is opt-in (SMOKE_SECURITY_MONITOR=1) and never part of the default smoke set. It needs a Box prepared by the acceptance
// material of securityMonitorAgent/tests/acceptance: the fixture agent plainAgent, and SMOKE_SECURITY_MONITOR_SETUP, the path of the
// browser-setup.json that step B0 wrote (the findings the tests press buttons on). It FAILS, never skips, when a prerequisite
// is missing: a skipped test is not a pass. Run step B1 afterwards: the stop test really disables the fixture agent.
//
// Run one test: npm test -- --project=chromium --workers=1 --retries=0 specs/99-security-monitor-admin.spec.mjs --grep 'A9'
import fs from 'node:fs';

import { test, expect } from '../lib/fixtures.mjs';
import { smokeConfig, smokeArtifactPath } from '../lib/config.mjs';
import { explorerUrl, openExplorer } from '../lib/explorer.mjs';
import { callAgentToolViaRouter } from '../lib/mcp.mjs';

const ENABLED = /^(1|true|yes|on)$/i.test(String(process.env.SMOKE_SECURITY_MONITOR || '').trim());
const MONITOR_AGENT = 'securityMonitorAgent';
const PAGE_HASH = 'security-monitor-page';
const MARKETPLACE = '/api/marketplace/agents';
const STALE_TEXT = /earlier instance of the agent/i;
const DISABLED_TEXT = /\bAgent disabled\b|^Disabled \(observed\) /;
const SAVED_TEXT = 'Settings saved.';
const PAYLOAD_ONE = '<script>window.__xss=1</script>';
const PAYLOAD_TWO = '<img src=x onerror=window.__xss=1>';
const screenshot = (page, name) => page.screenshot({ path: smokeArtifactPath('security-monitor', 'screenshots', name), fullPage: false });

function readSetup() {
  const file = String(process.env.SMOKE_SECURITY_MONITOR_SETUP || '').trim();
  if (!file) throw new Error('SMOKE_SECURITY_MONITOR_SETUP is not set. Set it to the browser-setup.json that step B0 of securityMonitorAgent/tests/acceptance wrote.');
  let setup;
  try {
    setup = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${error.code || error.message}`);
  }
  for (const key of ['agentRef', 'staleFindingId', 'currentFindingId', 'htmlFindingId']) {
    if (!setup[key]) throw new Error(`browser-setup.json has no ${key}: the fixture findings are missing, run step B0 again.`);
  }
  for (const key of ['explorer', 'userPersisto', 'monitor', 'ploinky']) {
    if (!setup.protectedFindingIds?.[key]) throw new Error(`browser-setup.json has no protected finding for ${key}.`);
  }
  const fixtureRepo = String(process.env.SECMON_FIXTURE_REPO || 'secmonFixture');
  if (!String(setup.agentRef).startsWith(`${fixtureRepo}/`)) throw new Error(`The fixture agent ${setup.agentRef} is not in the fixture repository ${fixtureRepo}; the stop button is only ever pressed on a fixture agent.`);
  return setup;
}

// The monitor's page, opened in a second page of the signed-in context, once its first list has loaded.
async function openMonitorPage(context) {
  const monitor = await context.newPage();
  await monitor.goto(explorerUrl(PAGE_HASH), { waitUntil: 'load' });
  // `div`: the component's stylesheet element carries the same class, and a locator must match exactly one element.
  await expect(monitor.locator('div.security-monitor-page')).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
  return monitor;
}

async function openFinding(monitor, id) {
  const row = monitor.locator(`[data-role="findings-rows"] tr[data-finding-id="${id}"]`);
  await expect(row, `the open findings list must hold finding ${id} (the list refreshes every 10 seconds)`).toBeVisible({ timeout: 40_000 });
  await row.locator('button').first().click();
  await expect(monitor.locator('[data-role="finding-detail"] [data-section="overview"]')).toBeVisible();
}

// Rewrites the findings the monitor answers with: the first stored finding's program name and command line become `payload`.
// This is the browser boundary, used only for the injected half of A26, because the Router's masking withholds markup
// before it can reach the monitor (the real-flow half proves exactly that).
async function injectMarkup(context, findingId, payload) {
  const mutate = (value) => {
    if (Array.isArray(value)) return value.map(mutate);
    if (!value || typeof value !== 'object') return value;
    if (String(value.id) === String(findingId) && value.program && typeof value.program === 'object') {
      return { ...value, program: { ...value.program, name: payload, cmd: { ...(value.program.cmd || {}), text: payload } } };
    }
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mutate(inner)]));
  };
  const rewriteJson = (text) => {
    const body = JSON.parse(text);
    const blocks = body?.result?.content;
    if (!Array.isArray(blocks)) return text;
    for (const block of blocks) {
      if (block?.json && typeof block.json === 'object') block.json = mutate(block.json);
      else if (typeof block?.text === 'string') {
        try { block.text = JSON.stringify(mutate(JSON.parse(block.text))); } catch { /* not JSON */ }
      }
    }
    return JSON.stringify(body);
  };
  const state = { rewritten: 0 };
  await context.route(new RegExp(`/${MONITOR_AGENT}/mcp`), async (route) => {
    const response = await route.fetch();
    const text = await response.text();
    let output = text;
    try {
      if (/^\s*[{[]/.test(text)) output = rewriteJson(text);
      else output = text.split('\n').map((line) => (line.startsWith('data:') ? `data: ${rewriteJson(line.slice(5).trim())}` : line)).join('\n');
    } catch { output = text; }
    if (output !== text) state.rewritten += 1;
    await route.fulfill({ response, body: output });
  });
  return state;
}

test.describe('Security Monitor admin page @security-monitor', () => {
  test.describe.configure({ mode: 'serial' });
  // Not a skip: the whole describe is absent unless the flag is set, as for the other optional specs.
  test.skip(!ENABLED, 'Set SMOKE_SECURITY_MONITOR=1 to run the Security Monitor browser checks.');

  let setup;
  test.beforeAll(() => { setup = readSetup(); });

  test('admin menu entry and settings: AI is off until a model is chosen, and a five-minute learning window is set through the page', async ({ page }) => {
    await openExplorer(page);
    // The alerts are in the UI (e-mail is deferred by the owner's decision of 2026-12-11): an always-visible "N High" indicator sits
    // outside the account menu before clicking #accountMenuButton, and the account-menu item also shows "N High" (open High findings).
    await expect(page.locator('#accountMenuButton')).toHaveAttribute('aria-expanded', 'false');
    const headerIndicator = page.locator('[data-role="security-monitor-alert-indicator"]');
    await expect.poll(async () => {
      if (!await headerIndicator.isVisible().catch(() => false)) return false;
      const shown = Number((((await headerIndicator.textContent().catch(() => '')) || '').trim().match(/^(\d+) High$/) || [])[1]);
      const high = (await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_status_get' })).status.openFindings?.high;
      return Number.isFinite(shown) && shown >= 1 && shown === high;
    }, { message: 'an always-visible header indicator shows "N High" with N equal to status openFindings.high before opening the account menu', timeout: 90_000, intervals: [2_000, 5_000] }).toBe(true);
    await page.locator('#accountMenuButton').click();
    await expect(page.getByRole('menuitem', { name: 'Security monitor' }), 'an administrator must be offered the Security monitor entry')
      .toBeVisible({ timeout: smokeConfig.timeouts.navigation });
    const countBadge = page.locator('#accountMenu [data-role="alert-count"]');
    await expect.poll(async () => {
      const shown = Number((((await countBadge.first().textContent().catch(() => '')) || '').trim().match(/^(\d+) High$/) || [])[1]);
      const high = (await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_status_get' })).status.openFindings?.high;
      return Number.isFinite(shown) && shown >= 1 && shown === high;
    }, { message: 'the account-menu entry shows "N High" with N the open High findings of the status (at least 1)', timeout: 90_000, intervals: [2_000, 5_000] }).toBe(true);
    const monitor = await openMonitorPage(page.context());
    try {
      for (const tab of ['Findings', 'Agents', 'Programs', 'Settings']) {
        await expect(monitor.getByRole('tab', { name: tab }), `the ${tab} tab`).toBeVisible();
      }
      await monitor.getByRole('tab', { name: 'Settings' }).click();
      const model = monitor.locator('[data-role="settings-ai-model"]');
      const robot = monitor.locator('[data-role="settings-ai-robot"]');
      await expect(robot.locator('option').first(), 'the first AI choice is "Off"').toContainText(/^Off/);
      await expect(robot).toHaveValue('');
      await expect(model).toBeDisabled();
      await expect(model, 'no model is chosen on a fresh deployment').toHaveValue('');
      const status = await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_status_get' });
      expect(status.status.ai.state, 'the monitor reports the AI as off').toBe('off');

      // Start from a window that is not five minutes, so that the page has to change it.
      await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_settings_update', args: { learningWindowHours: 10 / 60 } });
      await monitor.getByRole('tab', { name: 'Agents' }).click();
      await monitor.getByRole('tab', { name: 'Settings' }).click();
      const minutes = monitor.locator('[data-role="settings-learning-minutes"]');
      await expect(minutes, 'the page shows the window in minutes').toHaveValue('10');
      await minutes.fill('5');
      await monitor.locator('[data-role="settings-save"]').click();
      await expect(monitor.locator('[data-role="settings-message"]')).toHaveText(SAVED_TEXT, { timeout: 20_000 });
      const stored = (await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_settings_get' })).settings;
      expect(Math.abs(stored.learningWindowHours - 5 / 60), 'the monitor stores a window of five minutes').toBeLessThan(1e-9);
      expect(stored.ai.model, 'saving the page leaves the AI off').toBeNull();
      await screenshot(monitor, 'settings.png');
    } finally {
      await monitor.close();
    }
  });

  test('A26: a finding whose program name and command line hold HTML and script text is shown as plain text and nothing runs', async ({ page }) => {
    await openExplorer(page);
    const dialogs = [];
    page.context().on('page', (opened) => opened.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); }));
    const injected = await injectMarkup(page.context(), setup.currentFindingId, `${PAYLOAD_ONE} ${PAYLOAD_TWO}`);
    const monitor = await openMonitorPage(page.context());
    try {
      // Real flow first: the planted program carries the same strings in its arguments; the Router withholds them, and the page must show the finding without markup.
      await openFinding(monitor, setup.htmlFindingId);
      const realText = (await monitor.locator('[data-role="finding-detail"] [data-role="command-line"]').textContent()) || '';
      expect(realText, 'the command line of the real program does not carry the markup past the Router').not.toContain('<script');
      expect(await monitor.locator('[data-role="finding-detail"] [data-role="command-line"] *').count(), 'no element inside the command line').toBe(0);

      // Injected flow: the page is given a finding whose text is the markup itself.
      await monitor.getByRole('button', { name: 'Reload' }).first().click();
      await openFinding(monitor, setup.currentFindingId);
      expect(injected.rewritten, 'the findings answers were rewritten for this test').toBeGreaterThan(0);
      const command = monitor.locator('[data-role="finding-detail"] [data-role="command-line"]');
      await expect(command).toHaveText(`${PAYLOAD_ONE} ${PAYLOAD_TWO}`);
      expect(await command.locator('*').count(), 'the command line holds no element').toBe(0);
      const row = monitor.locator(`[data-role="findings-rows"] tr[data-finding-id="${setup.currentFindingId}"] .sm-sub`);
      await expect(row).toHaveText(`${PAYLOAD_ONE} ${PAYLOAD_TWO}`);
      expect(await row.locator('*').count(), 'the program name in the table holds no element').toBe(0);
      expect(await monitor.evaluate(() => window.__xss), 'no script text ran').toBeUndefined();
      expect(await monitor.locator('script:not([src]):has-text("__xss"), img[src="x"]').count(), 'no script or image element was created').toBe(0);
      expect(dialogs, 'no dialog opened').toEqual([]);
      await screenshot(monitor, 'plain-text.png');
    } finally {
      await page.context().unrouteAll({ behavior: 'wait' });
      await monitor.close();
    }
  });

  test('A9: stop requested is audited before the call and the outcome after it, an earlier instance gets the stale message, and protected rows have no button', async ({ page }) => {
    // The disable call of the current instance can take minutes (the agent is stopped through Ploinky),
    // and lastSeenAt refreshes on a 60 s snapshot cadence.
    test.setTimeout(360_000);
    await openExplorer(page);
    const context = page.context();
    const monitor = await openMonitorPage(context);
    const auditPage = await context.newPage();
    await auditPage.goto(explorerUrl(), { waitUntil: 'load' });
    const audit = async (action) => (await callAgentToolViaRouter(auditPage, { agent: MONITOR_AGENT, tool: 'security_monitor_audit_list', args: { action, limit: 50 } })).entries;
    const calls = [];
    await context.route(`**${MARKETPLACE}`, async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        let body = {};
        try { body = JSON.parse(request.postData() || '{}'); } catch { /* not ours */ }
        if (body.action === 'disable_agent') {
          const owner = calls.length === 0 ? setup.staleOwner : setup.currentOwner;
          if (!owner || body.agentRef !== setup.agentRef || body.instance !== owner.container
            || body.expectedInstanceId !== owner.instance || body.expectedEnableGeneration !== owner.enableGeneration) {
            await route.abort();
            throw new Error('Refusing to disable a target outside the expected test instance.');
          }
          // The audit row for this finding must exist at the moment the request leaves the browser.
          const requested = await audit('finding.stop_requested');
          calls.push({ body, requestedBefore: requested.map((entry) => String(entry.subject)) });
        }
      }
      await route.continue();
    });
    try {
      // Safety: this test presses the button only for the fixture agent. Any other agent is a failure before any click.
      expect(setup.agentRef.startsWith(`${process.env.SECMON_FIXTURE_REPO || 'secmonFixture'}/`)).toBe(true);

      // 1. A finding about an earlier instance.
      await openFinding(monitor, setup.staleFindingId);
      const lastSeenBefore = (await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_agents_list' })).agents.find((row) => row.agent === setup.agentRef)?.lastSeenAt;
      const staleAnswer = monitor.waitForResponse((response) => response.url().endsWith(MARKETPLACE) && response.request().method() === 'POST');
      await monitor.locator('[data-role="finding-detail"] [data-role="stop-button"]').click();
      await monitor.locator('[data-role="finding-detail"] [data-role="stop-confirm"]').click();
      const stale = await staleAnswer;
      expect(stale.status(), 'Ploinky refuses a stop with the values of an earlier instance').toBe(409);
      await expect(monitor.locator('[data-role="finding-detail"] [data-role="stop-result"], [data-role="finding-detail"] [data-role="stop-state"]').first())
        .toContainText(STALE_TEXT, { timeout: 20_000 });
      // Router publishes full snapshots every 60 s and the processor throttles last_seen updates to >= 60 s;
      // worst-case advance across phase-misaligned snapshots is 120 s.
      await expect.poll(async () => (await callAgentToolViaRouter(page, { agent: MONITOR_AGENT, tool: 'security_monitor_agents_list' })).agents.find((row) => row.agent === setup.agentRef)?.lastSeenAt,
        { message: 'the running instance keeps being seen after the stale stop', timeout: 135_000 }).not.toBe(lastSeenBefore);
      await expect(monitor.locator('[data-role="finding-detail"] [data-role="stop-button"]'), 'a stale finding offers no second press').toHaveCount(0);

      // 2. The current finding: the agent is disabled, and the audit order is request, call, outcome.
      await openFinding(monitor, setup.currentFindingId);
      await monitor.locator('[data-role="finding-detail"] [data-role="stop-button"]').click();
      const callCount = calls.length;
      const currentAnswer = monitor.waitForResponse((response) => response.url().endsWith(MARKETPLACE) && response.request().method() === 'POST', { timeout: 120_000 });
      await monitor.locator('[data-role="finding-detail"] [data-role="stop-confirm"]').click();
      const currentResponse = await currentAnswer;
      expect(currentResponse.ok(), 'Marketplace accepts the current disable').toBe(true);
      expect((await currentResponse.json()).ok).toBe(true);
      await expect(monitor.locator('[data-role="finding-detail"] [data-role="stop-result"], [data-role="finding-detail"] [data-role="stop-state"]').first())
        .toContainText(DISABLED_TEXT, { timeout: 120_000 });
      expect(calls.length, 'one Marketplace disable call for the current finding').toBe(callCount + 1);
      expect(calls[calls.length - 1].body.agentRef, 'the disable targets the fixture agent').toBe(setup.agentRef);
      expect(calls[calls.length - 1].requestedBefore, 'the "stop requested" audit row existed before the Marketplace call').toContain(String(setup.currentFindingId));
      const requests = (await audit('finding.stop_requested')).filter((entry) => String(entry.subject) === String(setup.currentFindingId));
      const outcomes = (await audit('finding.stop_outcome')).filter((entry) => String(entry.subject) === String(setup.currentFindingId));
      expect(requests.length, 'one stop request in the audit trail').toBe(1);
      expect(outcomes.length, 'the outcome is in the audit trail').toBeGreaterThan(0);
      expect(outcomes[0].detail?.outcome, 'the recorded outcome').toBe('disabled');
      if (outcomes[0].detail.applied !== true) {
        const observed = (await audit('finding.stop_observed')).find((entry) => String(entry.subject) === String(setup.currentFindingId));
        expect(observed?.detail?.outcome).toBe('disabled');
        expect(Number(observed.id)).toBeGreaterThan(Number(requests[0].id));
        expect(Number(observed.id)).toBeLessThan(Number(outcomes[0].id));
      }
      expect(Number(outcomes[0].id), 'the outcome row comes after the request row').toBeGreaterThan(Number(requests[0].id));
      expect(requests[0].actor?.name, 'the request names the administrator').toBeTruthy();
      await expect.poll(async () => {
        const response = await page.request.get('/status/data');
        expect(response.ok(), 'runtime snapshot succeeds').toBe(true);
        const payload = await response.json();
        if (payload.ok !== true || payload.readFailed !== false || !(Date.parse(payload.readStartedAt) > Number(outcomes[0].at))) return false;
        expect(Array.isArray(payload.runtimes)).toBe(true);
        const matches = payload.runtimes.filter((runtime) => `${runtime.repoName}/${runtime.agentName}` === setup.agentRef);
        expect(matches.length, 'runtime identity is unambiguous').toBeLessThanOrEqual(1);
        return matches.length === 0 || (matches[0].enabled === false && matches[0].state?.running === false && matches[0].engineRunning === false);
      }, { message: 'the fixture agent is no longer running', timeout: 120_000 }).toBe(true);

      // 3. No button for Explorer, UserPersisto, the monitor and Ploinky itself.
      for (const [name, id] of Object.entries(setup.protectedFindingIds)) {
        await monitor.getByRole('button', { name: 'Reload' }).first().click();
        await openFinding(monitor, id);
        await expect(monitor.locator('[data-role="finding-detail"] [data-role="stop-reason"]'), `${name}: the page says why there is no button`).toBeVisible();
        await expect(monitor.locator('[data-role="finding-detail"] [data-role="stop-button"]'), `${name}: no Disable agent button`).toHaveCount(0);
      }
      // A canary row is checked when the setup names one (it needs the operator's canary container, step A39).
      if (setup.canaryFindingId) {
        await openFinding(monitor, setup.canaryFindingId);
        await expect(monitor.locator('[data-role="finding-detail"] [data-role="stop-button"]'), 'canary: no button').toHaveCount(0);
      } else {
        test.info().annotations.push({ type: 'canary', description: 'not exercised: browser-setup.json names no canary finding' });
      }
      await screenshot(monitor, 'stop.png');
    } finally {
      await auditPage.close();
      await monitor.close();
    }
  });

  test('a non-administrator has no menu entry, cannot open the page, and gets 403 from the monitor tools and the Marketplace call', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true });
    const other = await context.newPage();
    try {
      await openExplorer(other, { account: smokeConfig.secondaryUser });
      const identity = await (await other.request.get('/auth/token', { headers: { accept: 'application/json', connection: 'close' } })).json();
      const roles = (identity?.user?.roles || []).map((role) => String(role).toLowerCase());
      expect(roles.includes('admin') || String(identity?.user?.username || '').toLowerCase() === 'admin',
        'SMOKE_SECONDARY_LOGIN_EMAIL must be a non-administrator account').toBe(false);
      await other.locator('#accountMenuButton').click();
      await expect(other.getByRole('menuitem', { name: 'Settings' })).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
      await other.waitForTimeout(2000);
      await expect(other.getByRole('menuitem', { name: 'Security monitor' }), 'a non-administrator must not be offered the entry').toHaveCount(0);
      await expect(other.locator('[data-role="security-monitor-alert-indicator"]'), 'a non-administrator sees no always-visible High indicator').toHaveCount(0);
      await expect(other.locator('[data-role="alert-count"]'), 'a non-administrator sees no High count').toHaveCount(0);
      expect(await other.evaluate(() => Boolean(globalThis.webSkel?.configs?.components?.some((component) => component.name === 'security-monitor-button'))),
        'the host must not register the Security monitor button for a non-administrator').toBe(false);

      // The page itself does not open for this account.
      const attempt = await context.newPage();
      await attempt.goto(explorerUrl(PAGE_HASH), { waitUntil: 'load' });
      await attempt.waitForTimeout(5000);
      expect(await attempt.locator('.security-monitor-page').count(), 'the page does not render for a non-administrator').toBe(0);
      await attempt.close();

      // Server side: the Router refuses the tools, whatever the browser application does.
      for (const tool of ['security_monitor_status_get', 'security_monitor_findings_list']) {
        const outcome = await callAgentToolViaRouter(other, { agent: MONITOR_AGENT, tool, args: tool === 'security_monitor_findings_list' ? { status: 'open' } : {} })
          .then((value) => ({ value }), (error) => ({ error: String(error?.message || error) }));
        expect(outcome.value?.findings ?? outcome.value?.status, `${tool}: no data may come back`).toBeUndefined();
        expect(JSON.stringify(outcome), `${tool} must be refused`).toMatch(/access denied|forbidden|requires an administrator|403|not allowed/i);
      }

      // The Marketplace call, with bogus expected values so that nothing could be disabled even if authorization were broken.
      const token = await (await other.request.get('/auth/token', { headers: { accept: 'application/json', connection: 'close' } })).json();
      const proof = token?.adminControl ?? token?.browserMutation ?? null;
      const headers = { 'content-type': 'application/json', accept: 'application/json', connection: 'close' };
      if (proof?.csrfToken) {
        headers.origin = proof.origin;
        headers[token.adminControl ? 'x-ploinky-csrf-token' : 'x-ploinky-browser-csrf-token'] = proof.csrfToken;
      }
      const marketplace = await other.request.post(MARKETPLACE, {
        data: JSON.stringify({ action: 'disable_agent', agentRef: setup.agentRef, instance: 'secmon-not-an-instance', expectedInstanceId: 'secmon-bogus', expectedEnableGeneration: 'secmon-bogus' }),
        headers,
        maxRetries: 0,
      });
      expect(marketplace.status(), 'the Marketplace refuses a non-administrator with 403').toBe(403);
    } finally {
      await context.close();
    }
  });
});
