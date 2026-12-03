// Agent Logs tab of the Workspace Monitor dashboard, in a real browser against a local Explorer deployment.
//
// Two tests run in order:
//   1 administrator: tab, agent picker, populated rows, search, narrow layout
//   2 non-administrator: the Workspace monitor entry is not offered and the agent log list tool is refused
//
// The spec is opt-in (SMOKE_AGENT_LOGS=1) and needs SMOKE_WORKSPACE_ROOT, the root of the deployed workspace, so it
// can compare the picker with that workspace's `.ploinky/agents.json`. It reads the file and never writes to it.
import fs from 'node:fs';
import path from 'node:path';

import { test, expect } from '../lib/fixtures.mjs';
import { smokeConfig, smokeArtifactPath } from '../lib/config.mjs';
import { explorerUrl, openExplorer } from '../lib/explorer.mjs';
import { callAgentToolViaRouter } from '../lib/mcp.mjs';

const MONITOR_AGENT_NAME = 'workspaceMonitorAgent';
const LOG_MARKER = 'AgentServer';
const COUNTER_PATTERN = /^\d+ of \d+ lines$/;
const NARROW_VIEWPORT = Object.freeze({ width: 600, height: 900 });

const screenshot = (page, name) => page.screenshot({ path: smokeArtifactPath('agent-logs', 'screenshots', name), fullPage: false });

// The `type: 'agent'` records of the deployed workspace registry, keyed by registry key.
function readAgentRecords() {
  if (!smokeConfig.workspaceRoot) {
    throw new Error('SMOKE_WORKSPACE_ROOT is not set. Set it to the root of the deployed workspace so the spec can read its .ploinky/agents.json.');
  }
  const registryPath = path.join(smokeConfig.workspaceRoot, '.ploinky', 'agents.json');
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read the agent registry at ${registryPath}: ${error.code || error.message}`);
  }
  const records = Object.entries(registry).filter(([, record]) => record && typeof record === 'object' && record.type === 'agent');
  if (!records.length) throw new Error(`The agent registry at ${registryPath} has no type 'agent' record.`);
  return records.map(([id, record]) => ({ id, agentName: record.agentName, canaryOf: record.canaryOf || null }));
}

test.describe('Agent Logs tab of the Workspace Monitor @agent-logs', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!smokeConfig.flags.agentLogs, 'Set SMOKE_AGENT_LOGS=1 to run the Agent Logs browser check.');

  let agentRecords = [];

  test.beforeAll(() => {
    agentRecords = readAgentRecords();
  });

  test('an administrator picks an agent, reads its output and searches the loaded lines', async ({ page }) => {
    const monitorRecord = agentRecords.find((record) => record.agentName === MONITOR_AGENT_NAME && !record.canaryOf);
    expect(monitorRecord, `the registry must hold a ${MONITOR_AGENT_NAME} agent record`).toBeTruthy();

    // Signing in through the Explorer entry leaves a session that the dashboard page below shares.
    await openExplorer(page);
    await page.locator('#accountMenuButton').click();
    await expect(page.getByRole('menuitem', { name: 'Workspace monitor' }), 'an administrator must be offered the Workspace monitor entry')
      .toBeVisible({ timeout: smokeConfig.timeouts.navigation });

    const monitor = await page.context().newPage();
    try {
      await monitor.goto(explorerUrl('workspace-monitor-dashboard'), { waitUntil: 'load' });
      const tab = monitor.getByRole('tab', { name: 'Agent Logs' });
      await expect(tab, 'the Workspace Monitor dashboard must have an Agent Logs tab').toBeVisible({ timeout: smokeConfig.timeouts.navigation });
      await tab.click();

      const panel = monitor.locator('[data-panel="agents"]');
      await expect(panel).toBeVisible();
      const picker = panel.locator('[data-role="agent-log-agents"]');
      const options = picker.locator('optgroup > option');
      await expect.poll(() => options.count(), {
        message: `the picker must offer one option for each of the ${agentRecords.length} type 'agent' registry records`,
        timeout: smokeConfig.timeouts.navigation,
      }).toBe(agentRecords.length);

      // Select the monitor agent by its exact registry key. Its own output always holds AgentServer lines.
      await picker.selectOption(monitorRecord.id);
      const viewport = panel.locator('[data-role="agent-log-viewport"]');
      const populatedRow = viewport.locator('.agent-log-row').filter({ hasText: LOG_MARKER }).first();
      await expect(populatedRow, `the ${MONITOR_AGENT_NAME} output must contain a row with ${LOG_MARKER}`).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
      await screenshot(monitor, 'agent-logs-populated.png');

      const search = panel.locator('[data-role="agent-log-search"]');
      await search.fill(LOG_MARKER);
      await expect(panel.locator('[data-role="agent-log-counter"]'), 'a search must show the match counter').toHaveText(COUNTER_PATTERN);
      await expect(viewport.locator('.agent-log-row mark').first(), 'a search must highlight at least one match').toBeVisible();
      await screenshot(monitor, 'agent-logs-search.png');

      await monitor.setViewportSize(NARROW_VIEWPORT);
      await expect(panel.locator('[data-role="agent-log-counter"]')).toHaveText(COUNTER_PATTERN);
      await expect(viewport.locator('.agent-log-row mark').first()).toBeVisible();
      await screenshot(monitor, 'agent-logs-narrow.png');
    } finally {
      await monitor.close();
    }
  });

  test('a non-administrator session is not offered the Workspace monitor entry and is refused the agent log list tool', async ({ browser }) => {
    // The entry is administrator-only: the plugin config sets adminOnly, the Explorer host refuses to register the
    // component for other users (ADMIN_REQUIRED) and the button hides itself. No signal marks "all account-menu
    // plugins have rendered", so the absence checks below follow a fixed settle after the menu itself is visible.
    // Direct navigation to the dashboard hash is not asserted here: the entry check is the stable, visible contract.
    const context = await browser.newContext({ baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true });
    const other = await context.newPage();
    try {
      await openExplorer(other, { account: smokeConfig.secondaryUser });
      const identity = await (await other.request.get('/auth/token', { headers: { accept: 'application/json', connection: 'close' } })).json();
      const roles = (identity?.user?.roles || []).map((role) => String(role).toLowerCase());
      expect(roles.includes('admin') || String(identity?.user?.username || '').toLowerCase() === 'admin',
        'SMOKE_SECONDARY_USERNAME must be a non-administrator account').toBe(false);
      await other.locator('#accountMenuButton').click();
      // The menu has rendered once Settings is visible; the plugin entry then has had its chance to appear.
      await expect(other.getByRole('menuitem', { name: 'Settings' })).toBeVisible({ timeout: smokeConfig.timeouts.navigation });
      await other.waitForTimeout(2000);
      await expect(other.getByRole('menuitem', { name: 'Workspace monitor' }), 'a non-administrator must not be offered the Workspace monitor entry')
        .toHaveCount(0);
      expect(await other.evaluate(() => Boolean(globalThis.webSkel?.configs?.components?.some((component) => component.name === 'workspace-monitor-button'))),
        'the host must not register the Workspace monitor button for a non-administrator').toBe(false);

      // Server side: the same router MCP path the plugin uses (callMonitor -> callAgentTool) must refuse the tool.
      // The refusal may surface as a thrown error or as an error result; either way no agent list may come back.
      const outcome = await callAgentToolViaRouter(other, { agent: MONITOR_AGENT_NAME, tool: 'workspace_monitor_agent_logs_list' })
        .then((value) => ({ value }), (error) => ({ error: String(error?.message || error) }));
      expect(outcome.value?.agents, 'a non-administrator must not receive the agent list').toBeUndefined();
      expect(JSON.stringify(outcome), 'the agent log list tool must be refused for a non-administrator')
        .toMatch(/requires an administrator/i);
    } finally {
      await context.close();
    }
  });
});
