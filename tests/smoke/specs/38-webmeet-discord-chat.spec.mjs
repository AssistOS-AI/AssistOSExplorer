// End-to-end gate for the Discord-style WebMeet chat: timestamps, the drop-anywhere upload tray,
// edit, delete, reactions, replies, markdown, the poll path for a viewer who has not joined the
// call, administrator pins, the guest invitation path, and deletion of a room with a shared file.
// It needs two distinct configured accounts, and the primary account must be an administrator
// (pins). Opt in with SMOKE_WEBMEET_CHAT=1 (`npm run test:webmeet-chat`).
//
// Deleting the room keeps its /WebMeet folder with the shared file. When SMOKE_WORKSPACE_ROOT names
// the target's local workspace, the spec checks that folder and then removes it, matching only the
// exact `<run-owned title>-<8 hex>` name; on a remote target the folder stays.
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, attachPageDiagnostics, installRtcProbe, expectNoUnfilteredBrowserErrors } from '../lib/fixtures.mjs';
import { smokeConfig } from '../lib/config.mjs';
import {
  assertDistinctAuthenticatedPrincipals,
  normalizePrincipalComponent,
  signIn,
} from '../lib/auth.mjs';
import { mcpToolNamesFromPostData } from '../lib/webmeet-public-room.mjs';
import { createReleaseGateFailureCollector } from '../lib/release-gate-failures.mjs';
import { explorerUrl } from '../lib/explorer.mjs';
import {
  attachJsonEvidence,
  createRoom,
  deleteRoomIfPresent,
  enableMedia,
  expectTwoDistinctWebMeetParticipants,
  joinRoom,
  joinStandaloneGuestRoom,
  leaveWebMeetRoomIfJoined,
  openWebMeet,
  readRoomShareLink,
  sendWebMeetChat,
  webMeetSurface,
} from '../lib/webmeet.mjs';

const TIMESTAMP = /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/;
const TOOLTIP = /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/;
const DAY_SEPARATOR = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}\/\d{2}\/\d{4}$/;
const THUMBS_UP = '\u{1F44D}';
const VIEWPORT = { width: 1440, height: 900 };
const enabled = /^(1|true|yes|on)$/i.test(String(process.env.SMOKE_WEBMEET_CHAT || '').trim());

async function shot2(shotsDir, name, target, { selector = '#webmeetChatSidebar' } = {}) {
  fs.mkdirSync(shotsDir, { recursive: true });
  await webMeetSurface(target).locator(selector).screenshot({ path: path.join(shotsDir, name), animations: 'disabled' });
  await target.screenshot({ path: path.join(shotsDir, name.replace(/\.png$/, '-page.png')), animations: 'disabled' });
}

function firstLine(message) {
  return String(message || '').split('\n').filter(Boolean).slice(0, 3).join(' / ').slice(0, 400);
}

// Every message item is found through its own text element: reply previews, the reply bar and the
// delete dialog repeat the original text elsewhere, but never inside [data-role="chat-text"].
function messageItem(page, token) {
  const surface = webMeetSurface(page);
  return surface.locator('#webmeetChatList .webmeet-feed-item').filter({
    has: surface.locator('[data-role="chat-text"]', { hasText: token }),
  });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Room deletion keeps the room's /WebMeet folder when it holds Explorer content, and the dropped
// file is such content. On a local target this records what the kept folder holds and then removes
// it: only a directory named exactly `<run-owned title>-<8 hex>` below <workspace>/WebMeet.
function collectAndRemoveKeptRoomFolders(title) {
  const root = smokeConfig.workspaceRoot;
  if (!root) return { checked: false, reason: 'SMOKE_WORKSPACE_ROOT is not set', kept: [] };
  if (!title.startsWith('e2e-chat38-')) throw new Error(`refusing to remove the folder of a room this run did not create: ${title}`);
  const webMeetRoot = path.join(root, 'WebMeet');
  const pattern = new RegExp(`^${escapeRegExp(title)}-[0-9a-f]{8}$`);
  const entries = fs.existsSync(webMeetRoot) ? fs.readdirSync(webMeetRoot, { withFileTypes: true }) : [];
  const kept = entries.filter((entry) => entry.isDirectory() && pattern.test(entry.name)).map((entry) => {
    const directory = path.join(webMeetRoot, entry.name);
    const files = fs.readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile())
      .map((file) => path.relative(directory, path.join(file.parentPath || file.path, file.name)));
    return { folder: entry.name, files };
  });
  for (const { folder } of kept) fs.rmSync(path.join(webMeetRoot, folder), { recursive: true });
  return { checked: true, kept };
}

async function hoverActionBar(page, item) {
  await item.hover();
  const bar = item.locator('.webmeet-chat-actions');
  await expect(bar).toBeVisible();
  await expect.poll(() => bar.evaluate((node) => getComputedStyle(node).opacity), {
    message: 'the hover action bar must fade in',
  }).toBe('1');
  return bar;
}

// Sends text exactly as typed (sendWebMeetChat also asserts that the raw text stays visible,
// which markdown rendering legitimately removes).
async function sendRawChat(page, text) {
  const surface = webMeetSurface(page);
  await surface.locator('#webmeetChatInput').fill(text);
  await surface.locator('.webmeet-compose [data-local-action="sendChat"]').click();
}

async function editOwnMessage(page, token, newText) {
  const item = messageItem(page, token);
  await expect(item).toHaveCount(1);
  const bar = await hoverActionBar(page, item);
  await bar.locator('[data-chat-action="edit"]').click();
  const input = item.locator('.webmeet-chat-edit-input');
  await expect(input).toBeVisible();
  await input.fill(newText);
  await input.press('Enter');
}

test.describe('WebMeet Discord-style chat', () => {
  test.skip(!enabled, 'Set SMOKE_WEBMEET_CHAT=1 for the WebMeet chat profile (two configured accounts, an administrator primary account).');

  test('owner, member and a non-joined viewer exercise the new chat features', async ({ page, browser }, testInfo) => {
    test.setTimeout(Math.max(smokeConfig.timeouts.test, 600_000));
    const shotsDir = testInfo.outputPath('shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    const id = smokeConfig.runId;
    const roomTitle = `e2e-chat38-${id}`;
    const tokens = {
      a: `own-A-${id}`,
      b: `own-B-${id}`,
      caption: `drop-caption-${id}`,
      reply: `reply-${id}`,
      bold: `bold-${id}`,
      pollSend: `poll-send-${id}`,
      pollEdit: `poll-send-${id} polled-${id}`,
    };
    const editedA = `${tokens.a} edited-${id}`;
    const fileName = `drop-${id}.png`;
    const outcomes = [];
    const shots = [];
    const failureCollector = createReleaseGateFailureCollector();
    let ownerContext = null;
    let memberContext = null;
    let thirdContext = null;
    let ownerPage = page;
    let memberPage = null;
    let thirdPage = null;
    let seedDiagnostics = null;
    let ownerDiagnostics = null;
    let memberDiagnostics = null;
    let thirdDiagnostics = null;
    let roomCreationAttempted = false;
    let fileShared = false;
    let roomId = '';
    let ownerStorageState = null;
    let ownerName = '';
    let primaryError = null;
    let pollRequests = 0;
    const evidence = {};

    const shot = async (name, target, { selector = '#webmeetChatSidebar', pageToo = false } = {}) => {
      const file = path.join(shotsDir, name);
      await webMeetSurface(target).locator(selector).screenshot({ path: file, animations: 'disabled' });
      shots.push(file);
      if (pageToo) {
        const pageFile = file.replace(/\.png$/, '-page.png');
        await target.screenshot({ path: pageFile, animations: 'disabled' });
        shots.push(pageFile);
      }
    };

    const failureShots = async (label) => {
      const safe = label.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 50);
      for (const [who, target] of [['owner', ownerPage], ['member', memberPage], ['third', thirdPage]]) {
        if (!target || target.isClosed()) continue;
        const file = path.join(shotsDir, `FAIL-${outcomes.length + 1}-${safe}-${who}.png`);
        try {
          await target.screenshot({ path: file, animations: 'disabled' });
          shots.push(file);
        } catch { /* best effort */ }
      }
    };

    // One row of the spec table. Hard failures and expect.soft failures are both recorded, the
    // run goes on with the next row, and the test fails at the end if any row failed.
    const runStep = async (name, body) => {
      const softBefore = testInfo.errors.length;
      let error = '';
      try {
        await test.step(name, body);
      } catch (caught) {
        error = firstLine(caught?.message || caught);
      }
      if (!error && testInfo.errors.length > softBefore) {
        error = testInfo.errors.slice(softBefore).map((e) => firstLine(e.message)).join(' || ');
      }
      outcomes.push({ step: name, ok: !error, error });
      console.log(`STEP-OUTCOME ${error ? 'FAIL' : 'PASS'} ${name}${error ? `: ${error}` : ''}`);
      if (error) await failureShots(name);
    };

    try {
      expect(smokeConfig.flags.failOnBrowserErrors, 'SMOKE_ALLOW_BROWSER_ERRORS must not be set').toBe(true);
      expect(
        normalizePrincipalComponent(smokeConfig.secondaryUser.username, 'secondary configured account username'),
        'two distinct normalized configured account usernames are required',
      ).not.toBe(normalizePrincipalComponent(smokeConfig.primaryUser.username, 'primary configured account username'));

      // Authentication seeds, as in spec 30: one sign-in per account, then storage-state contexts.
      seedDiagnostics = attachPageDiagnostics(page, testInfo, 'chat38-primary-auth-seed');
      const ownerPrincipal = await signIn(page, smokeConfig.primaryUser, explorerUrl(), { requireConfiguredPrincipal: true });
      ownerStorageState = await page.context().storageState();
      const memberSeedContext = await browser.newContext({ baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true });
      let memberStorageState;
      let memberPrincipal;
      try {
        const memberSeedPage = await memberSeedContext.newPage();
        memberPrincipal = await signIn(memberSeedPage, smokeConfig.secondaryUser, explorerUrl(), { requireConfiguredPrincipal: true });
        memberStorageState = await memberSeedContext.storageState();
      } finally {
        await failureCollector.required('secondary authentication seed context close', () => memberSeedContext.close());
      }
      assertDistinctAuthenticatedPrincipals(ownerPrincipal, memberPrincipal);

      const contextOptions = { baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true, viewport: VIEWPORT, deviceScaleFactor: 2 };
      ownerContext = await browser.newContext({ ...contextOptions, permissions: ['camera', 'microphone'], storageState: ownerStorageState });
      memberContext = await browser.newContext({ ...contextOptions, permissions: ['camera', 'microphone'], storageState: memberStorageState });
      await Promise.all([installRtcProbe(ownerContext), installRtcProbe(memberContext)]);
      ownerPage = await ownerContext.newPage();
      memberPage = await memberContext.newPage();
      ownerDiagnostics = attachPageDiagnostics(ownerPage, testInfo, 'chat38-owner');
      memberDiagnostics = attachPageDiagnostics(memberPage, testInfo, 'chat38-member');

      await openWebMeet(ownerPage);
      roomCreationAttempted = true;
      roomId = await createRoom(ownerPage, roomTitle);
      await joinRoom(ownerPage, roomTitle);
      await openWebMeet(memberPage, smokeConfig.secondaryUser, { expectCreateRoom: false });
      await joinRoom(memberPage, roomTitle);
      const identities = await expectTwoDistinctWebMeetParticipants(ownerPage, memberPage);
      await attachJsonEvidence(testInfo, 'chat38-participant-identities', identities);
      await enableMedia(ownerPage);
      await enableMedia(memberPage);

      // ---- Step 1: timestamps, day separator, grouping ----------------------------------------
      await runStep('1 owner sends a message: dd/mm/yyyy HH:mm timestamp with a seconds tooltip', async () => {
        await sendWebMeetChat(ownerPage, tokens.a);
        await sendWebMeetChat(ownerPage, tokens.b);
        const itemA = messageItem(ownerPage, tokens.a);
        await expect(itemA).toHaveCount(1);
        ownerName = String(await itemA.locator('[data-role="chat-author"]').textContent() || '').trim();
        expect(ownerName, 'the owner message must carry an author name').not.toBe('');
        const time = itemA.locator('[data-role="chat-time"]');
        await expect(time).toHaveText(TIMESTAMP);
        expect(await time.getAttribute('title'), 'the timestamp title must include seconds').toMatch(TOOLTIP);
        await expect(messageItem(memberPage, tokens.a)).toHaveCount(1);
        await expect(messageItem(memberPage, tokens.a).locator('[data-role="chat-time"]')).toHaveText(TIMESTAMP);
        // The same feed also shows a day separator and groups the second consecutive message.
        const separator = webMeetSurface(ownerPage).locator('#webmeetChatList .webmeet-chat-day-separator').first();
        await expect.soft(separator, 'a day separator before the first message').toHaveText(DAY_SEPARATOR);
        await expect.soft(messageItem(ownerPage, tokens.b), 'the second consecutive message is grouped')
          .toHaveClass(/webmeet-feed-item-grouped/);
        await shot('1-feed-day-separator-grouped-timestamp.png', ownerPage, { pageToo: true });
      });

      // ---- Step 2: drop on the participant stage, tray, caption, send --------------------------
      await runStep('2 member drops a file on the participant stage: overlay, tray, send with caption', async () => {
        const surface = webMeetSurface(memberPage);
        const feedCount = async (target) => webMeetSurface(target).locator('#webmeetChatList .webmeet-feed-item').count();
        const [ownerBefore, memberBefore] = [await feedCount(ownerPage), await feedCount(memberPage)];
        const observed = await surface.evaluate(async (name) => {
          const canvas = document.createElement('canvas');
          canvas.width = 320;
          canvas.height = 180;
          const ctx = canvas.getContext('2d');
          const gradient = ctx.createLinearGradient(0, 0, 320, 180);
          gradient.addColorStop(0, '#2563eb');
          gradient.addColorStop(1, '#db2777');
          ctx.fillStyle = gradient;
          ctx.fillRect(0, 0, 320, 180);
          ctx.fillStyle = '#ffffff';
          ctx.font = '28px sans-serif';
          ctx.fillText('e2e drop', 24, 100);
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
          const file = new File([blob], name, { type: 'image/png' });
          const transfer = new DataTransfer();
          transfer.items.add(file);
          const stageVideo = document.querySelector('#webmeetVideoGrid video');
          const stage = stageVideo || document.querySelector('#webmeetVideoGrid');
          const overlay = document.querySelector('#webmeetChatDropOverlay');
          const fire = (type) => !stage.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
          const result = { stage: stageVideo ? 'video tile in #webmeetVideoGrid' : '#webmeetVideoGrid', overlayHiddenBefore: overlay.hidden };
          result.dragenterPrevented = fire('dragenter');
          result.dragoverPrevented = fire('dragover');
          const rect = overlay.getBoundingClientRect();
          result.overlayHiddenDuringDrag = overlay.hidden;
          result.pointerEvents = getComputedStyle(overlay).pointerEvents;
          result.display = getComputedStyle(overlay).display;
          result.overlayWidth = Math.round(rect.width);
          result.overlayHeight = Math.round(rect.height);
          result.label = overlay.textContent.replace(/\s+/g, ' ').trim();
          result.dropPrevented = fire('drop');
          result.overlayHiddenAfterDrop = overlay.hidden;
          return result;
        }, fileName);
        evidence.dropObservation = observed;
        console.log(`DROP-OBSERVATION ${JSON.stringify(observed)}`);
        await attachJsonEvidence(testInfo, 'chat38-drop-observation', observed);
        expect.soft(observed.overlayHiddenDuringDrag, 'the drop overlay is shown during the drag').toBe(false);
        expect.soft(observed.display, 'the drop overlay is displayed during the drag').not.toBe('none');
        expect.soft(observed.overlayWidth * observed.overlayHeight, 'the drop overlay covers an area').toBeGreaterThan(0);
        expect(observed.pointerEvents, 'the visible drop overlay must not take pointer events').toBe('none');
        expect.soft(observed.label, 'the overlay names the room').toContain('Drop files to share');
        expect.soft(observed.dropPrevented, 'the drop is cancelled so the browser never opens the file').toBe(true);
        expect.soft(observed.overlayHiddenAfterDrop, 'the overlay is hidden after the drop').toBe(true);

        // Staged, not sent.
        const tray = surface.locator('#webmeetChatUploadTray');
        await expect(tray).toBeVisible();
        await expect(tray.locator('.webmeet-chat-upload-item')).toHaveCount(1);
        await expect(tray.locator('.webmeet-chat-upload-name')).toHaveText(fileName);
        await memberPage.waitForTimeout(1500);
        expect(await feedCount(memberPage), 'nothing is sent on the member page by the drop').toBe(memberBefore);
        expect(await feedCount(ownerPage), 'nothing reaches the owner page by the drop').toBe(ownerBefore);
        await expect(webMeetSurface(ownerPage).locator(`#webmeetChatList [aria-label="View ${fileName}"]`)).toHaveCount(0);

        // Send with a caption: the composer text becomes the caption of the file message.
        await surface.locator('#webmeetChatInput').fill(tokens.caption);
        await shot('4-upload-tray-staged-file-with-caption.png', memberPage, { pageToo: true });
        await surface.locator('.webmeet-compose [data-local-action="sendChat"]').click();
        for (const target of [memberPage, ownerPage]) {
          const item = messageItem(target, tokens.caption);
          await expect(item, 'file message with its caption').toHaveCount(1, { timeout: smokeConfig.timeouts.navigation });
          fileShared = true;
          await expect(item.locator(`[aria-label="View ${fileName}"], .webmeet-chat-file-attachment`)).toHaveCount(1);
        }
        await expect(tray, 'the tray empties after sending').toBeHidden();
      });

      // ---- Step 3: edit -------------------------------------------------------------------------
      await runStep('3 owner edits own message: new text and (edited) on both pages within 10 s', async () => {
        const item = messageItem(ownerPage, tokens.a);
        await hoverActionBar(ownerPage, item);
        await shot('2-hover-action-bar-owner-message.png', ownerPage, { pageToo: true });
        await editOwnMessage(ownerPage, tokens.a, editedA);
        for (const target of [ownerPage, memberPage]) {
          const edited = messageItem(target, tokens.a);
          await expect(edited.locator('[data-role="chat-text"]')).toContainText(editedA, { timeout: 10_000 });
          await expect(edited.locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 10_000 });
        }
      });

      // ---- Step 4: member has no Edit ------------------------------------------------------------
      await runStep('4 member hovers the owner message: no Edit, Copy present', async () => {
        const item = messageItem(memberPage, tokens.a);
        const bar = await hoverActionBar(memberPage, item);
        await expect(bar.locator('[data-chat-action="copy"]')).toHaveCount(1);
        await expect(bar.locator('[data-chat-action="edit"]')).toHaveCount(0);
        await expect.soft(bar.locator('[data-chat-action="delete"]'), 'a non-owner non-admin gets no Delete either').toHaveCount(0);
      });

      // ---- Step 5: reaction ------------------------------------------------------------------------
      await runStep('5 member reacts with a thumbs up: chip with count 1 on both pages', async () => {
        const item = messageItem(memberPage, tokens.a);
        const bar = await hoverActionBar(memberPage, item);
        await bar.locator('[data-chat-action="react"]').click();
        const picker = webMeetSurface(memberPage).locator('.webmeet-emoji-picker');
        await expect(picker).toBeVisible();
        await shot('5-emoji-picker-open.png', memberPage, { selector: '.webmeet-emoji-picker', pageToo: true });
        await picker.locator(`[data-emoji="${THUMBS_UP}"]`).first().click();
        for (const target of [memberPage, ownerPage]) {
          const chip = messageItem(target, tokens.a).locator(`.webmeet-chat-reaction[data-reaction-emoji="${THUMBS_UP}"]`);
          await expect(chip).toHaveCount(1, { timeout: 10_000 });
          await expect(chip.locator('.webmeet-chat-reaction-count')).toHaveText('1', { timeout: 10_000 });
        }
        const memberChip = messageItem(memberPage, tokens.a).locator(`.webmeet-chat-reaction[data-reaction-emoji="${THUMBS_UP}"]`);
        await expect(memberChip, 'the member chip is highlighted').toHaveClass(/webmeet-chat-reaction-active/);
        await expect(memberChip).toHaveAttribute('aria-pressed', 'true');
        const ownerChip = messageItem(ownerPage, tokens.a).locator(`.webmeet-chat-reaction[data-reaction-emoji="${THUMBS_UP}"]`);
        await expect.soft(ownerChip, 'the owner did not react: the chip is not highlighted').not.toHaveClass(/webmeet-chat-reaction-active/);
        await expect.soft(ownerChip).toHaveAttribute('aria-pressed', 'false');
      });

      // ---- Step 6: reply ------------------------------------------------------------------------------
      await runStep('6 member replies to the owner message: preview with owner name and original text', async () => {
        const item = messageItem(memberPage, tokens.a);
        const bar = await hoverActionBar(memberPage, item);
        await bar.locator('[data-chat-action="reply"]').click();
        const replyBar = webMeetSurface(memberPage).locator('#webmeetChatReplyBar');
        await expect(replyBar).toBeVisible();
        await expect(replyBar.locator('#webmeetChatReplyName')).toHaveText(ownerName);
        await sendWebMeetChat(memberPage, tokens.reply);
        for (const target of [memberPage, ownerPage]) {
          const reply = messageItem(target, tokens.reply);
          await expect(reply).toHaveCount(1, { timeout: 10_000 });
          const preview = reply.locator('.webmeet-chat-reply');
          await expect(preview.locator('.webmeet-chat-reply-author')).toHaveText(ownerName, { timeout: 10_000 });
          await expect(preview.locator('.webmeet-chat-reply-text')).toHaveText(editedA, { timeout: 10_000 });
        }
        // Park both pointers so no hover bar overlaps the reaction chip in the shots.
        await Promise.all([ownerPage.mouse.move(2, 2), memberPage.mouse.move(2, 2)]);
        await shot('3-reaction-edited-reply-owner-view.png', ownerPage, { pageToo: true });
        await shot('3-reaction-edited-reply-member-view.png', memberPage);
      });

      // ---- Step 7: delete --------------------------------------------------------------------------------
      await runStep('7 owner deletes the edited message: gone on both pages, reply preview says deleted', async () => {
        const item = messageItem(ownerPage, tokens.a);
        const bar = await hoverActionBar(ownerPage, item);
        await bar.locator('[data-chat-action="delete"]').click();
        const confirm = webMeetSurface(ownerPage).locator('.webmeet-chat-dialog-confirm');
        await expect(confirm).toBeVisible();
        await confirm.click();
        for (const target of [ownerPage, memberPage]) {
          await expect(messageItem(target, tokens.a), 'the deleted message leaves the feed').toHaveCount(0, { timeout: 10_000 });
          const preview = messageItem(target, tokens.reply).locator('.webmeet-chat-reply');
          await expect(preview).toHaveText('Original message was deleted', { timeout: 10_000 });
        }
      });

      // ---- Step 8: markdown -------------------------------------------------------------------------------
      await runStep('8 markdown: **bold** renders a strong element on the other page', async () => {
        await sendRawChat(memberPage, `**${tokens.bold}**`);
        const item = messageItem(ownerPage, tokens.bold);
        await expect(item).toHaveCount(1, { timeout: 10_000 });
        const text = item.locator('[data-role="chat-text"]');
        await expect(text.locator('strong')).toHaveText(tokens.bold);
        expect(await text.textContent(), 'the markers are consumed by the rendering').not.toContain('**');
        await expect(messageItem(memberPage, tokens.bold).locator('[data-role="chat-text"] strong')).toHaveText(tokens.bold);
      });

      // ---- Step 9: third page, poll path ---------------------------------------------------------------------
      thirdContext = await browser.newContext({ ...contextOptions, storageState: ownerStorageState });
      thirdPage = await thirdContext.newPage();
      thirdDiagnostics = attachPageDiagnostics(thirdPage, testInfo, 'chat38-third-viewer');
      thirdPage.on('request', (request) => {
        if (request.method() === 'POST' && String(request.postData() || '').includes('webmeet_room_events_list')) pollRequests += 1;
      });
      await runStep('9a third page (owner account, not joined) opens the room and shows the existing chat', async () => {
        await openWebMeet(thirdPage);
        // Active rooms are wired to select-and-join; the only way to view one without joining is
        // the presenter's own selectMeeting (the call the archived-room rows make).
        await webMeetSurface(thirdPage).evaluate(async (targetId) => {
          const presenter = document.querySelector('webmeet-dashboard').webSkelPresenter;
          await presenter.selectMeeting({ dataset: { id: targetId } });
        }, roomId);
        await expect(messageItem(thirdPage, tokens.bold), 'baseline message visible on the viewer page').toHaveCount(1, { timeout: 15_000 });
        const state = await webMeetSurface(thirdPage).evaluate(() => {
          const presenter = document.querySelector('webmeet-dashboard').webSkelPresenter;
          return {
            participantIdentity: presenter.state?.session?.participantIdentity || null,
            hasLiveKitRoom: Boolean(presenter.roomLiveKit?.getRoom?.() || presenter.room),
            roomState: presenter.state?.roomState || null,
            selected: presenter.state?.selectedMeetingId || null,
          };
        });
        evidence.thirdPageState = state;
        console.log(`THIRD-PAGE-STATE ${JSON.stringify(state)}`);
        await attachJsonEvidence(testInfo, 'chat38-third-page-state', state);
        expect(state.participantIdentity, 'the viewer must not have joined the call').toBeNull();
        expect(state.hasLiveKitRoom, 'the viewer must not be connected to LiveKit').toBe(false);
        expect(state.selected).toBe(roomId);
        await expect(messageItem(thirdPage, tokens.a), 'the deleted message is not shown to the viewer').toHaveCount(0);
      });
      await runStep('9b member sends a message: the non-joined page shows it within 15 s', async () => {
        await sendWebMeetChat(memberPage, tokens.pollSend);
        await expect(messageItem(thirdPage, tokens.pollSend)).toHaveCount(1, { timeout: 15_000 });
        expect(pollRequests, 'the viewer page polled webmeet_room_events_list').toBeGreaterThan(0);
      });
      await runStep('9c member edits that message: the non-joined page shows the edit within 15 s', async () => {
        await editOwnMessage(memberPage, tokens.pollSend, tokens.pollEdit);
        await expect(messageItem(memberPage, tokens.pollSend).locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 10_000 });
        const viewerItem = messageItem(thirdPage, tokens.pollSend);
        await expect(viewerItem.locator('[data-role="chat-text"]')).toContainText(tokens.pollEdit, { timeout: 15_000 });
        await expect(viewerItem.locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 15_000 });
      });

      // ---- Part 2: admin pin ---------------------------------------------------------------------------------
      await runStep('10 owner (admin) pins a message through More > Pin: icon, header count, panel, member page', async () => {
        const item = messageItem(ownerPage, tokens.b);
        await expect(item).toHaveCount(1);
        const bar = await hoverActionBar(ownerPage, item);
        await bar.locator('[data-chat-action="more"]').click();
        await item.locator('.webmeet-chat-more-item[data-chat-more="pin"]').click();
        const ownerSurface = webMeetSurface(ownerPage);
        await expect(item.locator('.webmeet-chat-pin-icon'), 'pin icon on the message').toHaveCount(1, { timeout: 10_000 });
        const pinsButton = ownerSurface.locator('[data-chat-tool="pins"]');
        await expect(pinsButton.locator('.webmeet-chat-tool-count'), 'header pin count').toHaveText('1', { timeout: 10_000 });
        await pinsButton.click();
        const panel = ownerSurface.locator('.webmeet-chat-panel');
        await expect(panel).toBeVisible();
        await expect(panel.locator('.webmeet-chat-result', { hasText: tokens.b }), 'pinned panel lists the message').toHaveCount(1);
        await ownerPage.mouse.move(2, 2);
        await shot('7-pinned-panel-owner-view.png', ownerPage, { pageToo: true });
        // The member sees it through the realtime hint (or the next poll).
        const memberItem = messageItem(memberPage, tokens.b);
        await expect(memberItem.locator('.webmeet-chat-pin-icon'), 'pin icon on the member page').toHaveCount(1, { timeout: 15_000 });
        await expect(webMeetSurface(memberPage).locator('[data-chat-tool="pins"] .webmeet-chat-tool-count')).toHaveText('1', { timeout: 15_000 });
        const memberBar = await hoverActionBar(memberPage, memberItem);
        // The More menu stays (Copy message link is for everyone) but offers no Pin to a non-admin.
        await memberBar.locator('[data-chat-action="more"]').click();
        const memberMenu = memberItem.locator('.webmeet-chat-more-menu');
        await expect(memberMenu).toBeVisible();
        await expect.soft(memberMenu.locator('[data-chat-more="copy-link"]')).toHaveCount(1);
        await expect.soft(memberMenu.locator('[data-chat-more="pin"]'), 'a non-admin member is not offered Pin').toHaveCount(0);
        await memberMenu.locator('[data-chat-more]').first().press('Escape');
      });
      await runStep('11 owner unpins: icon, count and panel entry disappear on both pages', async () => {
        const ownerSurface = webMeetSurface(ownerPage);
        const item = messageItem(ownerPage, tokens.b);
        const bar = await hoverActionBar(ownerPage, item);
        await bar.locator('[data-chat-action="more"]').click();
        const unpin = item.locator('.webmeet-chat-more-item[data-chat-more="pin"]');
        await expect(unpin).toHaveText('Unpin message');
        await unpin.click();
        await expect(item.locator('.webmeet-chat-pin-icon')).toHaveCount(0, { timeout: 10_000 });
        await expect(ownerSurface.locator('[data-chat-tool="pins"] .webmeet-chat-tool-count')).toBeHidden({ timeout: 10_000 });
        await expect(ownerSurface.locator('.webmeet-chat-panel .webmeet-chat-result')).toHaveCount(0);
        await expect(messageItem(memberPage, tokens.b).locator('.webmeet-chat-pin-icon')).toHaveCount(0, { timeout: 15_000 });
        await ownerSurface.locator('.webmeet-chat-panel-close').click();
      });

      const failed = outcomes.filter((outcome) => !outcome.ok);
      if (failed.length) {
        throw new Error(`${failed.length} of ${outcomes.length} steps failed:\n${failed.map((o) => `- ${o.step}: ${o.error}`).join('\n')}`);
      }
    } catch (error) {
      primaryError = error;
      for (const [who, target] of [['owner', ownerPage], ['member', memberPage], ['third', thirdPage]]) {
        if (!target || target.isClosed()) continue;
        await failureCollector.required(`${who} failure screenshot`, () => (
          target.screenshot({ path: testInfo.outputPath(`chat38-${who}-failure.png`), fullPage: true })
        ));
      }
    } finally {
      const summary = { runId: id, roomTitle, outcomes, shots, pollRequests, evidence };
      await failureCollector.required('step outcome evidence', async () => {
        fs.writeFileSync(path.join(shotsDir, `outcomes-${id}.json`), JSON.stringify(summary, null, 2));
        await attachJsonEvidence(testInfo, 'chat38-step-outcomes', summary);
      });
      if (thirdContext) await failureCollector.required('third viewer context close', () => thirdContext.close());
      if (memberContext) await failureCollector.required('member context close before room deletion', () => memberContext.close());
      if (roomCreationAttempted) {
        let roomDeleted = false;
        await failureCollector.required('WebMeet room deletion', async () => {
          let cleanupPage = ownerPage && !ownerPage.isClosed() ? ownerPage : null;
          if (!cleanupPage && ownerContext) cleanupPage = await ownerContext.newPage();
          if (!cleanupPage) throw new Error('no live primary-account browser page remains for room deletion');
          await openWebMeet(cleanupPage, smokeConfig.primaryUser, { requireConfiguredPrincipal: true });
          await deleteRoomIfPresent(cleanupPage, roomTitle);
          roomDeleted = true;
          console.log(`ROOM-DELETED ${roomTitle}`);
          const keptFolders = collectAndRemoveKeptRoomFolders(roomTitle);
          evidence.keptRoomFolders = keptFolders;
          console.log(`KEPT-ROOM-FOLDERS ${JSON.stringify(keptFolders)}`);
          await attachJsonEvidence(testInfo, 'chat38-kept-room-folders', keptFolders);
          if (fileShared) {
            // The room had a shared file: deletion succeeds, keeps the room's /WebMeet folder and says where it is.
            await expect(webMeetSurface(cleanupPage).locator('#webmeetToastContainer')).toContainText(new RegExp(
              `Room deleted permanently\\. Its shared files were kept in /WebMeet/${escapeRegExp(roomTitle)}-[0-9a-f]{8}\\.`,
            ));
            if (keptFolders.checked) {
              expect(keptFolders.kept, 'exactly one kept room folder').toHaveLength(1);
              expect(keptFolders.kept[0].files.length, 'the shared file stays in the kept folder').toBeGreaterThan(0);
            }
          }
        });
        await failureCollector.required('WebMeet cleanup evidence', () => (
          attachJsonEvidence(testInfo, 'chat38-cleanup', { roomTitle, attempted: true, deleted: roomDeleted })
        ));
      }
      if (ownerContext) await failureCollector.required('owner context close', () => ownerContext.close());
      for (const [label, diagnostics] of [
        ['seed', seedDiagnostics],
        ['owner', ownerDiagnostics],
        ['member', memberDiagnostics],
        ['third viewer', thirdDiagnostics],
      ]) {
        if (!diagnostics) continue;
        await failureCollector.required(`${label} final diagnostics`, () => diagnostics.flush());
        await failureCollector.required(`${label} zero browser errors`, () => expectNoUnfilteredBrowserErrors(diagnostics, label));
      }
    }
    failureCollector.throwIfAny({ primaryError, label: 'WebMeet Discord chat gate' });
  });
  test('guest via invite link: view edit and reaction, react, send, edit own, no Edit on others, no denied MCP call', async ({ page, browser }, testInfo) => {
    test.setTimeout(Math.max(smokeConfig.timeouts.test, 480_000));
    const shotsDir = testInfo.outputPath('shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    const id = smokeConfig.runId;
    const roomTitle = `e2e-chat38g-${id}`;
    const guestName = `e2e-guest-${id}`;
    const ownerToken = `g-own-${id}`;
    const ownerEdited = `${ownerToken} owner-edited-${id}`;
    const guestToken = `g-guest-${id}`;
    const guestEdited = `${guestToken} guest-edited-${id}`;
    const GRIN = '\u{1F600}';
    const outcomes = [];
    const failureCollector = createReleaseGateFailureCollector();
    const mcpCalls = [];
    const mcpPending = [];
    let ownerDiagnostics = null;
    let guestDiagnostics = null;
    let guestContext = null;
    let guestPage = null;
    let roomCreationAttempted = false;
    let ownerName = '';
    let primaryError = null;

    const runStep = async (name, body) => {
      const softBefore = testInfo.errors.length;
      let error = '';
      try {
        await test.step(name, body);
      } catch (caught) {
        error = firstLine(caught?.message || caught);
      }
      if (!error && testInfo.errors.length > softBefore) {
        error = testInfo.errors.slice(softBefore).map((e) => firstLine(e.message)).join(' || ');
      }
      outcomes.push({ step: name, ok: !error, error });
      console.log(`STEP-OUTCOME ${error ? 'FAIL' : 'PASS'} ${name}${error ? `: ${error}` : ''}`);
      if (error) {
        for (const [who, target] of [['owner', page], ['guest', guestPage]]) {
          if (!target || target.isClosed()) continue;
          try { await target.screenshot({ path: path.join(shotsDir, `FAIL-guest-${outcomes.length}-${who}.png`), animations: 'disabled' }); } catch { /* best effort */ }
        }
      }
    };

    try {
      expect(smokeConfig.flags.failOnBrowserErrors, 'SMOKE_ALLOW_BROWSER_ERRORS must not be set').toBe(true);
      ownerDiagnostics = attachPageDiagnostics(page, testInfo, 'chat38g-owner');
      await page.setViewportSize(VIEWPORT);
      await openWebMeet(page);
      roomCreationAttempted = true;
      const publicRoomId = await createRoom(page, roomTitle, { roomType: 'guest' });
      const inviteUrl = await readRoomShareLink(page, roomTitle);
      expect(inviteUrl, 'the UI invitation link names the new room').toContain(publicRoomId);
      await joinRoom(page, roomTitle);

      await runStep('G0 owner sends, edits and reacts (thumbs up) in the public room', async () => {
        await sendWebMeetChat(page, ownerToken);
        ownerName = String(await messageItem(page, ownerToken).locator('[data-role="chat-author"]').textContent() || '').trim();
        await editOwnMessage(page, ownerToken, ownerEdited);
        await expect(messageItem(page, ownerToken).locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 10_000 });
        const bar = await hoverActionBar(page, messageItem(page, ownerToken));
        await bar.locator('[data-chat-action="react"]').click();
        await webMeetSurface(page).locator(`.webmeet-emoji-picker [data-emoji="${THUMBS_UP}"]`).first().click();
        await expect(messageItem(page, ownerToken).locator(`.webmeet-chat-reaction[data-reaction-emoji="${THUMBS_UP}"] .webmeet-chat-reaction-count`)).toHaveText('1', { timeout: 10_000 });
      });

      guestContext = await browser.newContext({ baseURL: smokeConfig.baseURL, ignoreHTTPSErrors: true, viewport: VIEWPORT, deviceScaleFactor: 2 });
      guestPage = await guestContext.newPage();
      guestDiagnostics = attachPageDiagnostics(guestPage, testInfo, 'chat38g-guest');
      guestPage.on('response', (response) => {
        const request = response.request();
        if (request.method() !== 'POST' || new URL(response.url()).pathname !== '/webmeetAgent/mcp') return;
        const tools = mcpToolNamesFromPostData(request.postData());
        mcpPending.push(response.text().then((text) => ({ tools, status: response.status(), text }), (error) => ({ tools, status: response.status(), text: `<unreadable: ${error.message}>` }))
          .then((record) => { mcpCalls.push(record); }));
      });
      await runStep('G1 guest joins through the invitation link', async () => {
        expect(await guestContext.storageState(), 'the guest context starts with no cookies or storage').toEqual({ cookies: [], origins: [] });
        await joinStandaloneGuestRoom(guestPage, { url: inviteUrl, displayName: guestName });
      });
      await runStep('G2 guest sees the owner edit and the owner reaction chip within 15 s', async () => {
        const item = messageItem(guestPage, ownerToken);
        await expect(item.locator('[data-role="chat-text"]')).toContainText(ownerEdited, { timeout: 15_000 });
        await expect(item.locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 15_000 });
        const chip = item.locator(`.webmeet-chat-reaction[data-reaction-emoji="${THUMBS_UP}"]`);
        await expect(chip.locator('.webmeet-chat-reaction-count')).toHaveText('1', { timeout: 15_000 });
        await expect.soft(chip, 'the guest did not react: chip not highlighted').not.toHaveClass(/webmeet-chat-reaction-active/);
      });
      await runStep('G3 guest hovers the owner message: Reply, Copy, React present; no Edit', async () => {
        const bar = await hoverActionBar(guestPage, messageItem(guestPage, ownerToken));
        await expect(bar.locator('[data-chat-action="copy"]')).toHaveCount(1);
        await expect.soft(bar.locator('[data-chat-action="react"]')).toHaveCount(1);
        await expect(bar.locator('[data-chat-action="edit"]')).toHaveCount(0);
        await expect.soft(bar.locator('[data-chat-action="delete"]'), 'no Delete on the owner message for a guest').toHaveCount(0);
      });
      await runStep('G4 guest reacts to the owner message: the owner page shows the new chip', async () => {
        const bar = await hoverActionBar(guestPage, messageItem(guestPage, ownerToken));
        await bar.locator('[data-chat-action="react"]').click();
        await webMeetSurface(guestPage).locator(`.webmeet-emoji-picker [data-emoji="${GRIN}"]`).first().click();
        const guestChip = messageItem(guestPage, ownerToken).locator(`.webmeet-chat-reaction[data-reaction-emoji="${GRIN}"]`);
        await expect(guestChip).toHaveCount(1, { timeout: 15_000 });
        await expect(guestChip).toHaveClass(/webmeet-chat-reaction-active/);
        const ownerChip = messageItem(page, ownerToken).locator(`.webmeet-chat-reaction[data-reaction-emoji="${GRIN}"]`);
        await expect(ownerChip).toHaveCount(1, { timeout: 15_000 });
        await expect(ownerChip.locator('.webmeet-chat-reaction-count')).toHaveText('1', { timeout: 15_000 });
        await expect.soft(ownerChip, 'the owner did not react with this emoji').not.toHaveClass(/webmeet-chat-reaction-active/);
        await guestPage.mouse.move(2, 2);
        await shot2(shotsDir, '6-guest-view-reaction-chip.png', guestPage, { selector: '#webmeetChatSidebar' });
      });
      await runStep('G5 guest sends a message: the owner sees it', async () => {
        await sendRawChat(guestPage, guestToken);
        await expect(messageItem(guestPage, guestToken)).toHaveCount(1, { timeout: 15_000 });
        const ownerItem = messageItem(page, guestToken);
        await expect(ownerItem).toHaveCount(1, { timeout: 15_000 });
        await expect(ownerItem.locator('[data-role="chat-author"]')).toHaveText(guestName);
      });
      await runStep('G6 guest edits own message (Edit present): the owner sees the edit', async () => {
        const bar = await hoverActionBar(guestPage, messageItem(guestPage, guestToken));
        await expect(bar.locator('[data-chat-action="edit"]'), 'Edit on the guest own message').toHaveCount(1);
        await editOwnMessage(guestPage, guestToken, guestEdited);
        await expect(messageItem(guestPage, guestToken).locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 10_000 });
        const ownerItem = messageItem(page, guestToken);
        await expect(ownerItem.locator('[data-role="chat-text"]')).toContainText(guestEdited, { timeout: 15_000 });
        await expect(ownerItem.locator('.webmeet-chat-edited')).toHaveText('(edited)', { timeout: 15_000 });
        const ownerBar = await hoverActionBar(page, ownerItem);
        await expect.soft(ownerBar.locator('[data-chat-action="edit"]'), 'the owner gets no Edit on the guest message').toHaveCount(0);
      });
      await runStep('G7 no guest MCP tool call was denied', async () => {
        await Promise.all(mcpPending);
        const denied = mcpCalls.filter((call) => call.status === 401 || call.status === 403
          || /access denied|forbidden|not allowed|unauthori[sz]ed|permission/i.test(call.text));
        const errors = mcpCalls.filter((call) => /"isError"\s*:\s*true|"error"\s*:\s*\{/.test(call.text));
        const names = [...new Set(mcpCalls.flatMap((call) => call.tools))].sort();
        const summary = {
          toolsCalled: names,
          calls: mcpCalls.length,
          statuses: [...new Set(mcpCalls.map((call) => call.status))],
          denied: denied.map((call) => ({ tools: call.tools, status: call.status, text: call.text.slice(0, 300) })),
          errors: errors.map((call) => ({ tools: call.tools, status: call.status, text: call.text.slice(0, 300) })),
        };
        console.log(`GUEST-MCP ${JSON.stringify(summary)}`);
        await attachJsonEvidence(testInfo, 'chat38g-guest-mcp', summary);
        fs.writeFileSync(path.join(shotsDir, `guest-mcp-${id}.json`), JSON.stringify(summary, null, 2));
        expect(denied, 'no guest tool call may carry an access-denied response').toEqual([]);
        for (const required of ['webmeet_chat_list_guest', 'webmeet_chat_react_guest', 'webmeet_chat_edit_guest']) {
          expect.soft(names, `the guest called ${required}`).toContain(required);
        }
        expect.soft(errors, 'no guest tool call returned an error').toEqual([]);
      });

      const failed = outcomes.filter((outcome) => !outcome.ok);
      if (failed.length) {
        throw new Error(`${failed.length} of ${outcomes.length} guest steps failed:\n${failed.map((o) => `- ${o.step}: ${o.error}`).join('\n')}`);
      }
    } catch (error) {
      primaryError = error;
    } finally {
      await failureCollector.required('guest step outcome evidence', async () => {
        fs.writeFileSync(path.join(shotsDir, `outcomes-guest-${id}.json`), JSON.stringify({ runId: id, roomTitle, outcomes }, null, 2));
      });
      if (guestPage && !guestPage.isClosed()) {
        await failureCollector.required('guest UI leave before room deletion', () => leaveWebMeetRoomIfJoined(guestPage));
      }
      if (guestContext) await failureCollector.required('guest context close before room deletion', () => guestContext.close());
      if (roomCreationAttempted && !page.isClosed()) {
        await failureCollector.required('WebMeet room deletion', async () => {
          await openWebMeet(page, smokeConfig.primaryUser, { requireConfiguredPrincipal: true });
          await deleteRoomIfPresent(page, roomTitle);
          console.log(`ROOM-DELETED ${roomTitle}`);
        });
      }
      for (const [label, diagnostics] of [['guest-test owner', ownerDiagnostics], ['guest', guestDiagnostics]]) {
        if (!diagnostics) continue;
        await failureCollector.required(`${label} final diagnostics`, () => diagnostics.flush());
        await failureCollector.required(`${label} zero browser errors`, () => expectNoUnfilteredBrowserErrors(diagnostics, label));
      }
    }
    failureCollector.throwIfAny({ primaryError, label: 'WebMeet guest chat gate' });
  });
});
