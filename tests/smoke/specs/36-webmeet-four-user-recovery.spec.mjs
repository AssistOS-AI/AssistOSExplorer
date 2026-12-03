import { test, expect, attachPageDiagnostics, installRtcProbe, setPageDiagnosticsExpectedOffline } from '../lib/fixtures.mjs';
import { assertDistinctAuthenticatedPrincipals } from '../lib/auth.mjs';
import { smokeConfig } from '../lib/config.mjs';
import { createReleaseGateFailureCollector } from '../lib/release-gate-failures.mjs';
import {
  attachJsonEvidence,
  createRoom,
  deleteRoomIfPresent,
  enableMedia,
  expectBidirectionalAudioVideoRtp,
  expectWebMeetMediaState,
  joinRoom,
  leaveWebMeetRoomIfJoined,
  openWebMeet,
  webMeetSurface,
} from '../lib/webmeet.mjs';

const enabled = /^(1|true|yes|on)$/i.test(String(process.env.SMOKE_WEBMEET_FOUR_USER_RECOVERY || '').trim());

function additionalAccount(role) {
  const prefix = `SMOKE_WEBMEET_${role}`;
  const username = String(process.env[`${prefix}_USERNAME`] || '').trim();
  const loginEmail = String(process.env[`${prefix}_LOGIN_EMAIL`] || username).trim();
  const signInMethod = String(process.env[`${prefix}_SIGN_IN_METHOD`] || 'emailCode').trim();
  if (!username || !loginEmail || !['password', 'emailCode', 'totp'].includes(signInMethod)) {
    throw new Error(`${prefix}_USERNAME and a supported sign-in method are required.`);
  }
  return {
    username,
    loginEmail,
    signInMethod,
    password: String(process.env[`${prefix}_PASSWORD`] || ''),
    accountPassword: String(process.env[`${prefix}_ACCOUNT_PASSWORD`] || ''),
    totpSecret: String(process.env[`${prefix}_TOTP_SECRET`] || ''),
  };
}

async function participantSnapshot(page) {
  return webMeetSurface(page).evaluate(() => {
    const cards = Array.from(document.querySelectorAll('webmeet-participant-card[data-participant-id]'))
      .map((card) => ({
        identity: String(card.dataset.participantId || '').trim(),
        local: String(card.dataset.local || card.getAttribute('data-is-local') || '') === 'true',
      }));
    return {
      local: cards.find((card) => card.local)?.identity || '',
      identities: cards.map((card) => card.identity).sort(),
    };
  });
}

async function expectFourParticipants(pages, expectedIdentities = null) {
  let snapshots;
  await expect.poll(async () => {
    snapshots = await Promise.all(pages.map(participantSnapshot));
    const localIds = snapshots.map((snapshot) => snapshot.local);
    if (localIds.some((id) => !id) || new Set(localIds).size !== 4) return false;
    const identities = [...localIds].sort();
    if (expectedIdentities && JSON.stringify(identities) !== JSON.stringify(expectedIdentities)) return false;
    return snapshots.every((snapshot) => JSON.stringify(snapshot.identities) === JSON.stringify(identities));
  }, {
    message: 'all four browsers must show exactly the same four distinct participant identities',
    timeout: smokeConfig.timeouts.media,
  }).toBe(true);
  return snapshots.map((snapshot) => snapshot.local).sort();
}

async function installRosterProbe(page) {
  await webMeetSurface(page).evaluate(() => {
    const presenter = document.querySelector('webmeet-dashboard')?.webSkelPresenter;
    const room = presenter?.roomLiveKit?.getRoom?.() || presenter?.room;
    const events = window.LivekitClient?.RoomEvent;
    if (!room || !events?.ParticipantConnected || !events?.ParticipantDisconnected) {
      throw new Error('WebMeet LiveKit room or participant events are unavailable.');
    }
    if (!events.Reconnecting || !events.SignalReconnecting || !events.Disconnected) {
      throw new Error('WebMeet LiveKit transport interruption events are unavailable.');
    }
    const probe = { room, changes: [], interruptions: [], localIdentity: room.localParticipant?.identity || '' };
    room.on(events.ParticipantConnected, (participant) => probe.changes.push({ type: 'connected', identity: participant.identity }));
    room.on(events.ParticipantDisconnected, (participant) => probe.changes.push({ type: 'disconnected', identity: participant.identity }));
    for (const event of [events.Reconnecting, events.SignalReconnecting, events.Disconnected]) {
      room.on(event, () => probe.interruptions.push(event));
    }
    window.__fourUserRecoveryRoster = probe;
  });
}

async function rosterProbe(page) {
  return webMeetSurface(page).evaluate(() => {
    const presenter = document.querySelector('webmeet-dashboard')?.webSkelPresenter;
    const room = presenter?.roomLiveKit?.getRoom?.() || presenter?.room;
    const probe = window.__fourUserRecoveryRoster;
    return {
      sameRoom: Boolean(probe && room === probe.room),
      sameLocalIdentity: Boolean(probe?.localIdentity && room?.localParticipant?.identity === probe.localIdentity),
      changes: probe?.changes || null,
      interruptions: probe?.interruptions || null,
    };
  });
}

async function remoteMediaSnapshot(page) {
  return webMeetSurface(page).evaluate(async () => {
    const presenter = document.querySelector('webmeet-dashboard')?.webSkelPresenter;
    const room = presenter?.roomLiveKit?.getRoom?.() || presenter?.room;
    const receivers = (window.__e2ePeerConnections || []).flatMap((pc) => pc.getReceivers());
    const remotes = [];
    for (const participant of room?.remoteParticipants?.values?.() || []) {
      const tracks = {};
      for (const publication of participant.trackPublications?.values?.() || []) {
        const source = String(publication.source || '');
        if (!['microphone', 'camera'].includes(source)) continue;
        const media = publication.track?.mediaStreamTrack;
        const receiver = receivers.find((candidate) => candidate.track === media);
        if (!publication.isSubscribed || publication.isMuted || !media || media.readyState !== 'live' || !receiver) continue;
        const stats = await receiver.getStats();
        let packets = 0;
        let bytes = 0;
        let frames = 0;
        stats.forEach((entry) => {
          if (entry.type !== 'inbound-rtp' || entry.isRemote) return;
          packets += Number(entry.packetsReceived || 0);
          bytes += Number(entry.bytesReceived || 0);
          frames += Number(entry.framesDecoded || 0);
        });
        tracks[source] = { id: media.id, packets, bytes, frames };
      }
      const card = Array.from(document.querySelectorAll('webmeet-participant-card[data-participant-id]'))
        .find((element) => element.dataset.participantId === participant.identity);
      const video = card?.querySelector('video');
      const visibleVideo = Boolean(video && !video.paused && !video.ended && video.readyState >= 2
        && video.videoWidth > 0 && video.videoHeight > 0
        && Array.from(video.srcObject?.getVideoTracks?.() || []).some((track) => track.id === tracks.camera?.id));
      remotes.push({ identity: String(participant.identity || ''), tracks, visibleVideo });
    }
    return { localIdentity: String(room?.localParticipant?.identity || ''), remotes };
  });
}

async function expectEveryRemoteMedia(page, identities, label, testInfo) {
  const expected = (snapshot) => identities.filter((identity) => identity !== snapshot.localIdentity);
  const complete = (snapshot) => Boolean(identities.includes(snapshot.localIdentity)
    && snapshot.remotes.length === 3
    && expected(snapshot).every((identity) => snapshot.remotes.some((remote) => (
      remote.identity === identity && remote.visibleVideo
      && remote.tracks.microphone?.id && remote.tracks.camera?.id
    ))));
  let before;
  await expect.poll(async () => {
    before = await remoteMediaSnapshot(page);
    return complete(before);
  }, { message: `${label} must subscribe to all three remote cameras and microphones`, timeout: smokeConfig.timeouts.media }).toBe(true);
  await expect.poll(async () => {
    const after = await remoteMediaSnapshot(page);
    if (!complete(after) || after.localIdentity !== before.localIdentity) return false;
    return expected(before).every((identity) => {
      const initial = before.remotes.find((remote) => remote.identity === identity);
      const current = after.remotes.find((remote) => remote.identity === identity);
      return ['microphone', 'camera'].every((source) => (
        current.tracks[source].id === initial.tracks[source].id
        && current.tracks[source].packets > initial.tracks[source].packets
        && current.tracks[source].bytes > initial.tracks[source].bytes
        && (source !== 'camera' || current.tracks[source].frames > initial.tracks[source].frames)
      ));
    });
  }, { message: `${label} must receive increasing audio and video from every remote participant`, timeout: smokeConfig.timeouts.media }).toBe(true);
  await attachJsonEvidence(testInfo, `${label}-per-participant-media`, { remoteParticipants: 3, audioAndVideoIncreasing: true });
}

test.describe('WebMeet four-user recovery', () => {
  test.skip(!enabled, 'Set SMOKE_WEBMEET_FOUR_USER_RECOVERY=1 for the dedicated four-account media profile.');

  test('four participants retain their room during network changes and recover media after offline', async ({ browser }, testInfo) => {
    test.setTimeout(Math.max(smokeConfig.timeouts.test, 600_000));
    expect(smokeConfig.flags.webmeetMedia, 'four-user recovery requires SMOKE_WEBMEET_MEDIA=1').toBe(true);
    expect(smokeConfig.flags.failOnBrowserErrors, 'four-user recovery requires browser diagnostics').toBe(true);
    const accounts = [smokeConfig.primaryUser, smokeConfig.secondaryUser, additionalAccount('THIRD'), additionalAccount('FOURTH')];
    const contexts = [];
    const pages = [];
    const diagnostics = [];
    const cdpSessions = [];
    const failures = createReleaseGateFailureCollector();
    const roomTitle = `e2e-four-user-${smokeConfig.runId}`;
    let roomCreationAttempted = false;
    let primaryError = null;

    try {
      const principals = [];
      for (const [index, account] of accounts.entries()) {
        const context = await browser.newContext({
          baseURL: smokeConfig.baseURL,
          ignoreHTTPSErrors: true,
          permissions: ['camera', 'microphone'],
        });
        contexts.push(context);
        await installRtcProbe(context);
        await context.addInitScript(() => {
          window.__fourUserRecoveryNetworkEvents = { change: 0, offline: 0, online: 0 };
          const signaling = new Set();
          const BrowserWebSocket = window.WebSocket;
          window.WebSocket = class extends BrowserWebSocket {
            constructor(url, ...options) {
              super(url, ...options);
              if (!new URL(url, location.href).pathname.endsWith('/rtc')) return;
              signaling.add(this);
              this.addEventListener('close', () => signaling.delete(this), { once: true });
            }
          };
          // Offline emulation may preserve an already-open WebSocket. Close
          // only this test browser's LiveKit signaling socket to force recovery.
          window.__fourUserLiveSignals = (close) => {
            const open = [...signaling].filter(socket => socket.readyState === BrowserWebSocket.OPEN);
            if (close) open.forEach(socket => socket.close(4001, 'WebMeet test network interruption'));
            return open.length;
          };
          navigator.connection?.addEventListener('change', () => { window.__fourUserRecoveryNetworkEvents.change += 1; });
          window.addEventListener('offline', () => { window.__fourUserRecoveryNetworkEvents.offline += 1; });
          window.addEventListener('online', () => { window.__fourUserRecoveryNetworkEvents.online += 1; });
        });
        const page = await context.newPage();
        pages.push(page);
        diagnostics.push(attachPageDiagnostics(page, testInfo, `webmeet-four-user-${index + 1}`));
        const principal = await openWebMeet(page, account, { expectCreateRoom: index === 0, requireConfiguredPrincipal: true });
        for (const prior of principals) assertDistinctAuthenticatedPrincipals(prior, principal);
        principals.push(principal);
      }

      const existingRoom = webMeetSurface(pages[0]).locator('#webmeetMeetingList .webmeet-list-item')
        .filter({ has: webMeetSurface(pages[0]).getByText(roomTitle, { exact: true }) });
      await expect(existingRoom, 'the run-owned room name must be unused').toHaveCount(0);
      roomCreationAttempted = true;
      await createRoom(pages[0], roomTitle);
      for (const page of pages) await joinRoom(page, roomTitle);
      const identities = await expectFourParticipants(pages);
      for (const page of pages) await enableMedia(page);
      await Promise.all(pages.map((page, index) => expectBidirectionalAudioVideoRtp(page, {
        label: `four-user-${index + 1}-before`, testInfo,
      })));
      await Promise.all(pages.map((page, index) => expectEveryRemoteMedia(page, identities, `four-user-${index + 1}-before`, testInfo)));
      await Promise.all(pages.map(installRosterProbe));

      // CDP changes each browser's connection type without taking the signaling
      // connection offline. Observe real navigator.connection events and roster churn.
      for (const page of pages.slice(2)) {
        const cdp = await page.context().newCDPSession(page);
        cdpSessions.push(cdp);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false, latency: 150, downloadThroughput: 750_000, uploadThroughput: 250_000, connectionType: 'cellular3g',
        });
        await expect.poll(() => webMeetSurface(page).evaluate(() => window.__fourUserRecoveryNetworkEvents.change), {
          message: 'the WebMeet frame must observe a real network information change',
          timeout: smokeConfig.timeouts.expect,
        }).toBeGreaterThan(0);
      }
      await Promise.all(cdpSessions.map((cdp) => cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1, connectionType: 'wifi',
      })));
      for (const page of pages.slice(2)) {
        await expect.poll(() => webMeetSurface(page).evaluate(() => window.__fourUserRecoveryNetworkEvents.change), {
          message: 'the WebMeet frame must observe the return to Wi-Fi',
          timeout: smokeConfig.timeouts.expect,
        }).toBeGreaterThan(1);
      }
      await pages[0].waitForTimeout(2_000);
      await expectFourParticipants(pages, identities);
      for (const page of pages) {
        const roster = await rosterProbe(page);
        expect(roster.sameRoom && roster.sameLocalIdentity, 'connection changes must retain the existing room and local participant').toBe(true);
        expect(roster.changes, 'connection changes must not cause participant leave or rejoin events').toEqual([]);
      }

      // Offline/online may cause a fresh WebMeet join-material lifecycle. Its
      // acceptance rule is eventual identity and media recovery across all four.
      const affectedPages = pages.slice(2);
      const priorInterruptions = (await Promise.all(affectedPages.map(rosterProbe))).map(probe => probe.interruptions.length);
      const openSignals = await Promise.all(affectedPages.map(page => webMeetSurface(page).evaluate(
        () => window.__fourUserLiveSignals(false),
      )));
      expect(openSignals.every(count => count > 0),
        'both affected browsers must have an established LiveKit signaling socket').toBe(true);
      affectedPages.forEach((page) => setPageDiagnosticsExpectedOffline(page, true));
      try {
        await Promise.all(affectedPages.map((page) => page.context().setOffline(true)));
        await expect.poll(async () => (await Promise.all(affectedPages.map((page) => webMeetSurface(page).evaluate(() => ({
          online: navigator.onLine, count: window.__fourUserRecoveryNetworkEvents.offline,
        }))))).every((state) => !state.online && state.count > 0), {
          message: 'both selected WebMeet browsers must observe offline', timeout: smokeConfig.timeouts.expect,
        }).toBe(true);
        await Promise.all(affectedPages.map(page => webMeetSurface(page).evaluate(
          () => window.__fourUserLiveSignals(true),
        )));
        await expect.poll(async () => (await Promise.all(affectedPages.map(rosterProbe)))
          .every((probe, index) => probe.interruptions?.length > priorInterruptions[index]), {
          message: 'both offline browsers must observe a LiveKit transport interruption',
          timeout: smokeConfig.timeouts.media,
          intervals: [500, 1_000, 2_000],
        }).toBe(true);
      } finally {
        try {
          await Promise.all(affectedPages.map((page) => page.context().setOffline(false)));
        } finally {
          affectedPages.forEach((page) => setPageDiagnosticsExpectedOffline(page, false));
        }
      }
      await expect.poll(async () => (await Promise.all(affectedPages.map((page) => webMeetSurface(page).evaluate(() => ({
        online: navigator.onLine, count: window.__fourUserRecoveryNetworkEvents.online,
      }))))).every((state) => state.online && state.count > 0), {
        message: 'both selected WebMeet browsers must observe online', timeout: smokeConfig.timeouts.expect,
      }).toBe(true);
      await expectFourParticipants(pages, identities);
      await Promise.all(pages.map((page, index) => expectBidirectionalAudioVideoRtp(page, {
        label: `four-user-${index + 1}-after`, testInfo,
      })));
      await Promise.all(pages.map((page, index) => expectWebMeetMediaState(page, {
        label: `four-user-${index + 1}-recovered`, testInfo,
      })));
      await Promise.all(pages.map((page, index) => expectEveryRemoteMedia(page, identities, `four-user-${index + 1}-after`, testInfo)));
      await attachJsonEvidence(testInfo, 'four-user-recovery', {
        participants: identities.length,
        networkChangesObserved: 2,
        offlineOnlineObserved: 2,
        sameIdentitiesAfterRecovery: true,
      });
    } catch (error) {
      primaryError = error;
    } finally {
      for (const cdp of cdpSessions) await failures.required('reset browser network emulation', () => cdp.detach());
      for (const [index, page] of pages.slice(1).entries()) {
        if (!page.isClosed()) await failures.required(`participant ${index + 2} leave`, () => leaveWebMeetRoomIfJoined(page));
      }
      if (pages[0] && !pages[0].isClosed()) {
        await failures.required('owner leave', () => leaveWebMeetRoomIfJoined(pages[0]));
        if (roomCreationAttempted) {
          await failures.required('delete owned WebMeet room', () => deleteRoomIfPresent(pages[0], roomTitle));
        }
      }
      for (const [index, context] of contexts.entries()) {
        await failures.required(`participant ${index + 1} context close`, () => context.close());
      }
      for (const [index, diagnostic] of diagnostics.entries()) {
        await failures.required(`participant ${index + 1} diagnostics`, async () => {
          await diagnostic.flush();
          expect(diagnostic.actionableEvents(), `participant ${index + 1} browser errors`).toEqual([]);
        });
      }
    }
    failures.throwIfAny({ primaryError, label: 'four-user WebMeet recovery' });
  });
});
