import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createCacheKeeper,
  DEFAULT_CACHE_KEEPER_CONFIG,
  sanitizeCacheKeeperConfig,
} from '../sidecars/agy_monitor/backend/cache_keeper.mjs';
import { resolvePaths } from '../sidecars/agy_monitor/backend/paths.mjs';
import { createStorage } from '../sidecars/agy_monitor/backend/storage.mjs';
import { createMonitorHandlers } from '../sidecars/agy_monitor/main.mjs';

function makeMemoryStore(initialConfig = {}) {
  let saved = sanitizeCacheKeeperConfig(initialConfig);
  return {
    async getCacheKeeperConfig() {
      return saved;
    },
    async saveCacheKeeperConfig(next) {
      saved = sanitizeCacheKeeperConfig(next);
      return saved;
    },
    async getPrefs() {
      return { cacheKeeper: saved, quotaQueryEnabled: false };
    },
    async updatePrefs(patch = {}) {
      if (patch.cacheKeeper) {
        saved = sanitizeCacheKeeperConfig(patch.cacheKeeper);
      }
      return { cacheKeeper: saved };
    },
  };
}

test('sanitizeCacheKeeperConfig clamps bounds, deduplicates convIds, and enforces lead < ttl - 30', () => {
  const clean = sanitizeCacheKeeperConfig({
    ttlSec: 90, // clamped to 120
    pingBeforeExpirySec: 150, // clamped to <= 120 - 30 = 90
    maxConsecutivePings: 999, // clamped to 60
    minContextTokens: -10, // clamped to 0
    pingPrompt: '   ', // fallback to default
    enabledConversations: [
      'conv-alpha-1',
      'bad id with space',
      'conv-alpha-1',
      'conv_beta_2',
      'x',
    ],
  });

  assert.equal(clean.ttlSec, 120);
  assert.equal(clean.pingBeforeExpirySec, 90);
  assert.equal(clean.maxConsecutivePings, 60);
  assert.equal(clean.minContextTokens, 0);
  assert.equal(clean.pingPrompt, DEFAULT_CACHE_KEEPER_CONFIG.pingPrompt);
  assert.deepEqual(clean.enabledConversations, ['conv-alpha-1', 'conv_beta_2']);

  const def = sanitizeCacheKeeperConfig({});
  assert.equal(def.ttlSec, 240);
  assert.equal(def.pingBeforeExpirySec, 60);
});

test('cache_keeper triggers keepalive after idle threshold, skips running sessions, resets on user activity, and halts at cap', async () => {
  let nowMs = 1_700_000_000_000;
  const sentCalls = [];
  const store = makeMemoryStore({
    ttlSec: 300,
    pingBeforeExpirySec: 45, // triggerAfter = 255s
    maxConsecutivePings: 2,
    enabledConversations: ['conv-idle-1', 'conv-run-2'],
  });

  const hubState = {
    active: [
      { id: 'conv-run-2', title: 'Busy', status: 'running', modifiedMs: nowMs - 400_000 },
    ],
    recent: [
      { id: 'conv-idle-1', title: 'Long Session', status: 'idle', modifiedMs: nowMs - 100_000 },
    ],
    unread: [],
    waiting: [],
    favorites: [],
    allSelectable: [],
  };

  const keeper = createCacheKeeper({
    store,
    sidecarBridge: {
      getConfig: () => ({ projectId: 'proj-1' }),
      async sendMessage(convId, message, opts) {
        sentCalls.push({ convId, message, opts, at: nowMs });
        return { ok: true };
      },
    },
    getSessionsHub: async () => hubState,
    nowFn: () => nowMs,
  });

  // 1) Not yet reached 255s idle -> armed, no ping
  const r1 = await keeper.tick();
  assert.equal(r1.pinged, 0);
  assert.equal(sentCalls.length, 0);

  // Also verify etag stays identical as time advances without state change
  const etagBefore = keeper.getEtagSummary();
  nowMs += 50_000; // idle = 150s
  assert.equal(keeper.getEtagSummary(), etagBefore);

  // 2) Advance past 255s idle -> conv-idle-1 pings (1/2), conv-run-2 is skipped because running
  nowMs += 110_000; // idle = 260s
  const r2 = await keeper.tick();
  assert.equal(r2.pinged, 1);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].convId, 'conv-idle-1');
  assert.equal(sentCalls[0].opts.projectId, 'proj-1');
  assert.equal(keeper.getStatus(hubState).sessions['conv-idle-1'].consecutivePings, 1);

  // 3) Advance another 260s -> pings 2/2
  nowMs += 260_000;
  const r3 = await keeper.tick();
  assert.equal(r3.pinged, 1);
  assert.equal(sentCalls.length, 2);
  assert.equal(keeper.getStatus(hubState).sessions['conv-idle-1'].consecutivePings, 2);
  assert.equal(keeper.getStatus(hubState).sessions['conv-idle-1'].halted, false);

  // 4) Advance another 260s -> reaches cap, marks halted, no 3rd ping
  nowMs += 260_000;
  const r4 = await keeper.tick();
  assert.equal(r4.pinged, 0);
  assert.equal(r4.halted, 1);
  assert.equal(sentCalls.length, 2);
  assert.equal(keeper.getStatus(hubState).sessions['conv-idle-1'].halted, true);

  // 5) User sends a new message (modifiedMs advances well past lastPingAtMs) -> resets counter & halted
  const userMsgAt = nowMs + 30_000;
  hubState.recent[0].modifiedMs = userMsgAt;
  nowMs = userMsgAt + 260_000;
  const r5 = await keeper.tick();
  assert.equal(r5.pinged, 1);
  assert.equal(sentCalls.length, 3);
  const stAfter = keeper.getStatus(hubState).sessions['conv-idle-1'];
  assert.equal(stAfter.consecutivePings, 1);
  assert.equal(stAfter.halted, false);
});

test('cache_keeper respects minContextTokens threshold and pingNow guards running sessions', async () => {
  let nowMs = 1_700_000_000_000;
  let contextTokens = 12_000;
  const sent = [];

  const keeper = createCacheKeeper({
    store: makeMemoryStore({
      ttlSec: 300,
      pingBeforeExpirySec: 45,
      minContextTokens: 40_000,
      enabledConversations: ['conv-small-1'],
    }),
    sidecarBridge: {
      async sendMessage(convId, message) {
        sent.push({ convId, message });
        return { ok: true };
      },
    },
    getSessionsHub: async () => ({
      active: [{ id: 'conv-busy-1', status: 'running', modifiedMs: nowMs }],
      recent: [{ id: 'conv-small-1', status: 'idle', modifiedMs: nowMs - 280_000 }],
    }),
    getContextTokens: async () => contextTokens,
    nowFn: () => nowMs,
  });

  // Below threshold -> skipped
  const r1 = await keeper.tick();
  assert.equal(r1.pinged, 0);
  assert.equal(keeper.getStatus().sessions['conv-small-1'].lastStatus, 'below_threshold');

  // Above threshold -> fires
  contextTokens = 55_000;
  const r2 = await keeper.tick();
  assert.equal(r2.pinged, 1);
  assert.equal(sent.length, 1);

  // Manual pingNow on running session is rejected with 409
  const busyRes = await keeper.pingNow('conv-busy-1');
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.status, 409);

  // Manual pingNow on idle session resets consecutivePings to 0
  const okRes = await keeper.pingNow('conv-small-1');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status.sessions['conv-small-1'].consecutivePings, 0);
});

test('storage persists cacheKeeper config and main.mjs exposes /api/cache-keeper/* routes', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-monitor-ck-'));
  try {
    const paths = resolvePaths({
      pluginDataDir: tempRoot,
      brainDir: path.join(tempRoot, 'brain'),
      conversationsDir: path.join(tempRoot, 'convs'),
    });
    const storage = createStorage(paths);
    const saved = await storage.saveCacheKeeperConfig({
      ttlSec: 420,
      pingBeforeExpirySec: 60,
      maxConsecutivePings: 8,
      minContextTokens: 30000,
      pingPrompt: 'Ping',
      enabledConversations: ['conv-route-1'],
    });
    assert.equal(saved.ttlSec, 420);
    assert.deepEqual(saved.enabledConversations, ['conv-route-1']);

    const sent = [];
    const routes = createMonitorHandlers({
      paths,
      storage,
      ResponseCtor: Response,
      sidecarBridge: {
        getConfig: () => ({}),
        async sendMessage(convId, message) {
          sent.push({ convId, message });
          return { ok: true };
        },
      },
    });

    const getStatusHandler = routes.get('GET /api/cache-keeper/status');
    const toggleHandler = routes.get('POST /api/cache-keeper/toggle');
    const configHandler = routes.get('POST /api/cache-keeper/config');
    const pingHandler = routes.get('POST /api/cache-keeper/ping');
    const snapshotHandler = routes.get('GET /api/snapshot');

    assert.ok(getStatusHandler && toggleHandler && configHandler && pingHandler && snapshotHandler);

    const statusRes = await getStatusHandler({});
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.config.ttlSec, 420);

    const badToggle = await toggleHandler({ conversationId: 'bad id' });
    assert.equal(badToggle.status, 400);

    const toggleOff = await toggleHandler({ conversationId: 'conv-route-1', enabled: false });
    assert.equal(toggleOff.ok, true);
    assert.deepEqual(toggleOff.config.enabledConversations, []);

    const toggleOn = await toggleHandler({ conversationId: 'conv-route-2', enabled: true });
    assert.equal(toggleOn.ok, true);
    assert.deepEqual(toggleOn.config.enabledConversations, ['conv-route-2']);

    const cfgRes = await configHandler({ ttlSec: 360, maxConsecutivePings: 10 });
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.config.ttlSec, 360);
    assert.equal(cfgRes.config.maxConsecutivePings, 10);
    assert.deepEqual(cfgRes.config.enabledConversations, ['conv-route-2']);

    const pingRes = await pingHandler({ conversationId: 'conv-route-2' });
    assert.equal(pingRes.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].convId, 'conv-route-2');

    const snap = await snapshotHandler({});
    assert.equal(snap.unchanged, false);
    assert.equal(snap.cacheKeeper.config.ttlSec, 360);
    assert.equal(snap.cacheKeeper.sessions['conv-route-2'].enabled, true);
  } finally {
    await new Promise((r) => setTimeout(r, 50));
    await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});

test('cache_keeper anchors idle countdown to getLatestModelAtMap when modifiedMs is skewed forward', async () => {
  let nowMs = 1_700_000_000_000;
  const lastModelAtMs = nowMs - 190_000; // real LLM call was 190s ago (> 180s idle threshold for 240/60)
  const skewedModifiedMs = nowMs - 40_000; // UI/summary modifiedMs drifted forward to only 40s ago
  const sent = [];

  const keeper = createCacheKeeper({
    store: makeMemoryStore({
      ttlSec: 240,
      pingBeforeExpirySec: 60, // triggers after 180s
      enabledConversations: ['conv-anchor-1'],
    }),
    sidecarBridge: {
      async sendMessage(convId, message) {
        sent.push({ convId, message, at: nowMs });
        return { ok: true };
      },
    },
    getSessionsHub: async () => ({
      active: [],
      recent: [{ id: 'conv-anchor-1', status: 'idle', modifiedMs: skewedModifiedMs }],
    }),
    getLatestModelAtMap: () => new Map([['conv-anchor-1', lastModelAtMs]]),
    nowFn: () => nowMs,
  });

  await keeper.loadConfig();
  const beforeStatus = keeper.getStatus({
    active: [],
    recent: [{ id: 'conv-anchor-1', status: 'idle', modifiedMs: skewedModifiedMs }],
  });
  assert.equal(beforeStatus.sessions['conv-anchor-1'].anchorMs, lastModelAtMs);
  assert.equal(beforeStatus.sessions['conv-anchor-1'].modelAtMs, lastModelAtMs);

  const res = await keeper.tick();
  assert.equal(res.pinged, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].convId, 'conv-anchor-1');
});
