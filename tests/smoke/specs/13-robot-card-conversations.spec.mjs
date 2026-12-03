import crypto from 'node:crypto';

import { signIn } from '../lib/auth.mjs';
import { configureFreeCopilotRobot, observeFreeCopilotRoutes, requireFreeCopilotSetup } from '../lib/copilot-free-model.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { expect, test } from '../lib/fixtures.mjs';
import { callAgentToolViaRouter } from '../lib/mcp.mjs';
import { createRobot, deleteRobot } from '../lib/robot-terminal.mjs';
import { cancelWebchatGenerationIfActive, setComposer, waitForWebchatIdle } from '../lib/webchat.mjs';

const DASHBOARD = '/base-agent-additional-server/roboTeamAgent/3001/';
const ANSWER = '#chatList > .wa-message.in:not(.wa-typing):not(.wa-task-item) .wa-message-bubble';
const ENABLED = process.env.SMOKE_ROBOT_CARD_CONVERSATIONS === '1';

async function openCard(context, dashboard, robot, openChats, errors) {
    const card = dashboard.locator(`[data-robot-id="${robot.id}"]`);
    await expect(card).toHaveCount(1, { timeout: smokeConfig.timeouts.navigation });
    await expect(card.locator('h3')).toHaveText(robot.name);
    await card.locator('.open-toggle').click();
    const nextPage = context.waitForEvent('page', { timeout: smokeConfig.timeouts.navigation });
    const [chat] = await Promise.all([
        nextPage.then(opened => {
            openChats.add(opened);
            return opened;
        }),
        card.getByRole('button', { name: 'Copilot', exact: true }).click(),
    ]);
    chat.on('pageerror', error => errors.push(`page error: ${error.message}`));
    chat.on('console', message => {
        if (message.type() === 'error') errors.push(`console error: ${message.text()}`);
    });
    await chat.waitForURL(url => url.pathname === '/webchat', { timeout: smokeConfig.timeouts.navigation });
    const url = new URL(chat.url());
    expect(url.origin).toBe(new URL(smokeConfig.baseURL).origin);
    expect(url.searchParams.get('agent')).toBe('roboTeamAgent');
    expect(url.searchParams.get('robot-id')).toBe(robot.id);
    expect(url.searchParams.get('robot')).toBe(robot.name);
    expect(url.searchParams.get('workspace-dir')).toBe(`achilles-cli/${robot.id}`);
    expect(url.searchParams.get('forward-envelope')).toBe('1');
    await expect(chat.locator('#cmd')).toBeEditable({ timeout: smokeConfig.timeouts.navigation });
    await waitForWebchatIdle(chat);
    await expect(chat.locator('body')).not.toContainText(/another robot/i);
    return chat;
}

async function turn(chat, token) {
    const previous = await chat.locator(ANSWER).count();
    await setComposer(chat, `Reply with exactly this token and no Markdown: ${token}`);
    const accepted = chat.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname === '/webchat/input' && response.request().method() === 'POST'
            && response.request().postData()?.includes(token);
    }, { timeout: smokeConfig.timeouts.relay });
    await chat.locator('#send').click();
    expect((await accepted).status(), 'the exact prompt must be accepted').toBe(204);
    await expect.poll(async () => {
        const messages = chat.locator(ANSWER);
        if (await messages.count() <= previous) return '';
        return (await messages.last().innerText()).trim();
    }, { timeout: smokeConfig.timeouts.relay, message: 'the new assistant answer must contain the marker' }).toContain(token);
    await waitForWebchatIdle(chat, smokeConfig.timeouts.relay);
}

test.describe('RoboTeam robot card conversations', () => {
    test.skip(!ENABLED, 'Set SMOKE_ROBOT_CARD_CONVERSATIONS=1 for the dedicated robot-card cohort.');

    test('robot cards reopen their own Copilot conversations', async ({ context, page }, testInfo) => {
        test.setTimeout(4 * smokeConfig.timeouts.relay + 8 * smokeConfig.timeouts.navigation);
        requireFreeCopilotSetup();
        const robots = [];
        const ownedDirectories = [];
        const openChats = new Set();
        const errors = [];
        const cleanupErrors = [];
        const deletedRobots = new Set();
        let allChatsClosed = true;
        const nonce = crypto.randomBytes(8).toString('hex');
        const names = [0, 1].map(index => `cards-${nonce}-${index}`);
        const tokens = [0, 1].map(index => `CARD_${nonce.toUpperCase()}_${index}`);
        let finishRoutes;
        let failure;

        try {
            await signIn(page, smokeConfig.primaryUser, '/explorer/index.html');
            const inventoryResponse = await page.request.get(`${DASHBOARD}api/robots`, { maxRedirects: 0 });
            expect(inventoryResponse.status()).toBe(200);
            const inventory = await inventoryResponse.json();
            expect(inventory.ok).toBe(true);
            expect(inventory.canAdmin).toBe(true);
            expect(Array.isArray(inventory.robots)).toBe(true);
            expect(inventory.robots.some(robot => names.includes(robot.name))).toBe(false);

            for (const name of names) {
                const robot = await createRobot(page, name, ['opencode']);
                robots.push(robot);
                expect(robot.name).toBe(name);
                await configureFreeCopilotRobot(page, robot.id);
            }
            expect(robots[0].id).not.toBe(robots[1].id);

            // Claim each exact directory before opening WebChat. Never reuse an existing robot folder.
            const root = await callAgentToolViaRouter(page, { agent: 'explorer', tool: 'list_directory', args: { path: '.' } });
            const hasParent = (root.rawText || '').split('\n').includes('[DIR] achilles-cli');
            if (hasParent) {
                const listing = await callAgentToolViaRouter(page, { agent: 'explorer', tool: 'list_directory', args: { path: 'achilles-cli' } });
                for (const robot of robots) {
                    expect((listing.rawText || '').split('\n')).not.toContain(`[DIR] ${robot.id}`);
                    expect((listing.rawText || '').split('\n')).not.toContain(`[FILE] ${robot.id}`);
                }
            }
            for (const robot of robots) {
                const directory = `achilles-cli/${robot.id}`;
                const created = await callAgentToolViaRouter(page, { agent: 'explorer', tool: 'create_directory', args: { path: directory } });
                expect(created.rawText).toBe(`Successfully created directory ${directory}`);
                ownedDirectories.push(directory);
            }

            finishRoutes = await observeFreeCopilotRoutes(context, testInfo);
            await page.goto(DASHBOARD, { waitUntil: 'domcontentloaded' });
            await expect(page.locator('html')).toHaveAttribute('data-roboteam-ready', 'true', { timeout: smokeConfig.timeouts.navigation });
            for (let index = 0; index < robots.length; index += 1) {
                const chat = await openCard(context, page, robots[index], openChats, errors);
                await turn(chat, tokens[index]);
                await expect(chat.locator('#chatList')).not.toContainText(tokens[1 - index]);
                await chat.close();
                openChats.delete(chat);
            }

            for (let index = 0; index < robots.length; index += 1) {
                const chat = await openCard(context, page, robots[index], openChats, errors);
                await expect(chat.locator(ANSWER).filter({ hasText: tokens[index] })).toHaveCount(1, { timeout: smokeConfig.timeouts.navigation });
                await expect(chat.locator('#chatList')).not.toContainText(tokens[1 - index]);
                await chat.close();
                openChats.delete(chat);
            }
            expect(errors, 'robot-card WebChat pages must not report browser errors').toEqual([]);
        } catch (error) {
            failure = error;
        } finally {
            for (const chat of openChats) {
                if (!chat.isClosed()) {
                    await cancelWebchatGenerationIfActive(chat).catch(error => cleanupErrors.push(error));
                    await chat.close().catch(error => { allChatsClosed = false; cleanupErrors.push(error); });
                }
            }
            if (finishRoutes) await finishRoutes().catch(error => cleanupErrors.push(error));
            for (const robot of robots.toReversed()) {
                await deleteRobot(page, robot.id)
                    .then(() => deletedRobots.add(robot.id))
                    .catch(error => cleanupErrors.push(error));
            }
            for (const directory of ownedDirectories.toReversed()) {
                const robotId = directory.slice('achilles-cli/'.length);
                if (!allChatsClosed || !deletedRobots.has(robotId)) {
                    cleanupErrors.push(new Error(`Retained ${directory} because its robot or chat cleanup was not confirmed.`));
                    continue;
                }
                await callAgentToolViaRouter(page, { agent: 'explorer', tool: 'delete_directory', args: { path: directory } })
                    .then(result => expect(result.rawText).toBe(`Successfully deleted directory ${directory}`))
                    .catch(error => cleanupErrors.push(error));
            }
        }
        if (cleanupErrors.length) throw new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], 'Robot-card test or cleanup failed.');
        if (failure) throw failure;
    });
});
