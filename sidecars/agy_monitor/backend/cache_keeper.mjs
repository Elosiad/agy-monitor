/**
 * Minimalist Conversation KV-Cache Keeper:
 * - Opt-in per-conversation keepalive with user-configurable TTL / pre-expiry / safety cap
 * - Never interrupts running conversations
 * - Resets consecutive ping counter automatically when user activity advances modifiedMs
 */

import crypto from 'node:crypto';

export const VALID_KEEPALIVE_CONV_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
export const MAX_ENABLED_KEEPALIVE_CONVS = 12;
export const DEFAULT_KEEPALIVE_PROMPT = '[AGY Keepalive] Reply OK only.';

export const DEFAULT_CACHE_KEEPER_CONFIG = Object.freeze({
  ttlSec: 240,
  pingBeforeExpirySec: 60,
  maxConsecutivePings: 6,
  minContextTokens: 0,
  pingPrompt: DEFAULT_KEEPALIVE_PROMPT,
  enabledConversations: Object.freeze([]),
});

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function isValidKeepaliveConvId(convId) {
  return typeof convId === 'string' && VALID_KEEPALIVE_CONV_ID_RE.test(convId.trim());
}

export function sanitizeCacheKeeperConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const ttlSec = clampInt(src.ttlSec, 120, 1800, DEFAULT_CACHE_KEEPER_CONFIG.ttlSec);
  const maxAllowedLead = Math.max(15, ttlSec - 30);
  const rawLead = clampInt(
    src.pingBeforeExpirySec,
    15,
    180,
    DEFAULT_CACHE_KEEPER_CONFIG.pingBeforeExpirySec,
  );
  const pingBeforeExpirySec = Math.min(rawLead, maxAllowedLead);
  const maxConsecutivePings = clampInt(
    src.maxConsecutivePings,
    1,
    60,
    DEFAULT_CACHE_KEEPER_CONFIG.maxConsecutivePings,
  );
  const minContextTokens = clampInt(
    src.minContextTokens,
    0,
    500_000,
    DEFAULT_CACHE_KEEPER_CONFIG.minContextTokens,
  );

  let pingPrompt =
    typeof src.pingPrompt === 'string' ? src.pingPrompt.replace(/\r\n?/g, '\n').trim() : '';
  if (!pingPrompt) {
    pingPrompt = DEFAULT_KEEPALIVE_PROMPT;
  } else if (pingPrompt.length > 200) {
    pingPrompt = pingPrompt.slice(0, 200).trim() || DEFAULT_KEEPALIVE_PROMPT;
  }

  const seen = new Set();
  const enabledConversations = [];
  if (Array.isArray(src.enabledConversations)) {
    for (const item of src.enabledConversations) {
      const id = typeof item === 'string' ? item.trim() : '';
      if (!isValidKeepaliveConvId(id) || seen.has(id)) continue;
      seen.add(id);
      enabledConversations.push(id);
      if (enabledConversations.length >= MAX_ENABLED_KEEPALIVE_CONVS) break;
    }
  }

  return {
    ttlSec,
    pingBeforeExpirySec,
    maxConsecutivePings,
    minContextTokens,
    pingPrompt,
    enabledConversations,
  };
}

function collectSessionsIndex(sessionsHub) {
  const byId = new Map();
  const activeIds = new Set();
  if (!sessionsHub || typeof sessionsHub !== 'object') {
    return { byId, activeIds };
  }
  const buckets = [
    sessionsHub.allSelectable,
    sessionsHub.recent,
    sessionsHub.unread,
    sessionsHub.waiting,
    sessionsHub.favorites,
    sessionsHub.active,
  ];
  for (const list of buckets) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || !item.id) continue;
      const prev = byId.get(item.id);
      const modifiedMs = Math.max(Number(prev?.modifiedMs) || 0, Number(item.modifiedMs) || 0);
      byId.set(item.id, {
        ...prev,
        ...item,
        modifiedMs,
      });
    }
  }
  if (Array.isArray(sessionsHub.active)) {
    for (const item of sessionsHub.active) {
      if (item?.id && (item.status === 'running' || !item.status)) {
        activeIds.add(item.id);
      }
    }
  }
  return { byId, activeIds };
}

export function createCacheKeeper({
  store,
  sidecarBridge = null,
  getSessionsHub = null,
  getLatestModelAtMap = null,
  getContextTokens = null,
  triggerRescan = null,
  intervalMs = 10_000,
  userActivityGraceMs = 20_000,
  nowFn = () => Date.now(),
} = {}) {
  let cachedConfig = null;
  let configLoadPromise = null;
  let timer = null;
  let tickInFlight = false;
  let isLeaderActive = true;

  /** @type {Map<string, { consecutivePings: number, lastPingAtMs: number, lastObservedModifiedMs: number, halted: boolean, lastError: string, lastStatus: string, inFlight: boolean }>} */
  const runtimeByConv = new Map();

  function ensureRuntime(convId) {
    let entry = runtimeByConv.get(convId);
    if (!entry) {
      entry = {
        consecutivePings: 0,
        lastPingAtMs: 0,
        lastObservedModifiedMs: 0,
        halted: false,
        lastError: '',
        lastStatus: 'idle',
        inFlight: false,
      };
      runtimeByConv.set(convId, entry);
    }
    return entry;
  }

  async function loadConfig() {
    if (cachedConfig) return cachedConfig;
    if (!configLoadPromise) {
      configLoadPromise = (async () => {
        try {
          if (typeof store?.getCacheKeeperConfig === 'function') {
            cachedConfig = sanitizeCacheKeeperConfig(await store.getCacheKeeperConfig());
          } else if (typeof store?.getPrefs === 'function') {
            const prefs = await store.getPrefs();
            cachedConfig = sanitizeCacheKeeperConfig(prefs?.cacheKeeper);
          } else {
            cachedConfig = sanitizeCacheKeeperConfig(DEFAULT_CACHE_KEEPER_CONFIG);
          }
        } catch {
          cachedConfig = sanitizeCacheKeeperConfig(DEFAULT_CACHE_KEEPER_CONFIG);
        } finally {
          configLoadPromise = null;
        }
        return cachedConfig;
      })();
    }
    return configLoadPromise;
  }

  async function persistConfig(nextConfig) {
    const clean = sanitizeCacheKeeperConfig(nextConfig);
    if (typeof store?.saveCacheKeeperConfig === 'function') {
      cachedConfig = sanitizeCacheKeeperConfig(await store.saveCacheKeeperConfig(clean));
    } else if (typeof store?.updatePrefs === 'function') {
      const updated = await store.updatePrefs({ cacheKeeper: clean });
      cachedConfig = sanitizeCacheKeeperConfig(updated?.cacheKeeper || clean);
    } else {
      cachedConfig = clean;
    }
    return cachedConfig;
  }

  function reconcileUserActivity(convId, sessionModifiedMs) {
    const state = ensureRuntime(convId);
    const modMs = Number(sessionModifiedMs) || 0;
    if (modMs <= 0) return state;

    if (
      state.lastPingAtMs > 0 &&
      modMs > state.lastPingAtMs + userActivityGraceMs &&
      modMs > state.lastObservedModifiedMs
    ) {
      state.consecutivePings = 0;
      state.halted = false;
      state.lastError = '';
      if (state.lastStatus === 'halted') {
        state.lastStatus = 'armed';
      }
    }
    if (modMs > state.lastObservedModifiedMs) {
      state.lastObservedModifiedMs = modMs;
    }
    return state;
  }

  async function resolveProjectId(convId) {
    let projectId = sidecarBridge?.getConfig?.()?.projectId || '';
    if (!projectId && typeof sidecarBridge?.getConversationMetadata === 'function') {
      try {
        const metaResp = await sidecarBridge.getConversationMetadata(convId);
        const metaEvent =
          metaResp?.response?.conversationMetadata || metaResp?.response?.conversation_metadata;
        const resolved = metaEvent?.metadata?.projectId || metaEvent?.metadata?.project_id || '';
        if (resolved) projectId = String(resolved);
      } catch {
        // Non-fatal: proceed without explicit projectId override
      }
    }
    return projectId;
  }

  async function dispatchKeepalive(convId, promptText, { resetCounter = false } = {}) {
    if (typeof sidecarBridge?.sendMessage !== 'function') {
      return { ok: false, status: 503, error: '当前运行环境不支持向会话发送保活消息' };
    }
    const state = ensureRuntime(convId);
    if (state.inFlight) {
      return { ok: false, status: 409, error: '该会话已有保活请求正在发送中' };
    }

    state.inFlight = true;
    try {
      const projectId = await resolveProjectId(convId);
      await sidecarBridge.sendMessage(convId, promptText, {
        title: 'AGY 控制台·保温',
        ...(projectId ? { projectId } : {}),
      });
      const sentAt = nowFn();
      state.lastPingAtMs = sentAt;
      state.consecutivePings = resetCounter ? 0 : state.consecutivePings + 1;
      state.halted = false;
      state.lastError = '';
      state.lastStatus = 'pinged';
      triggerRescan?.();
      return { ok: true, sentAt, consecutivePings: state.consecutivePings };
    } catch (err) {
      const msg = String(err?.message || err || '发送保活消息失败').slice(0, 160);
      state.lastError = msg;
      state.lastStatus = 'error';
      return { ok: false, status: 502, error: msg };
    } finally {
      state.inFlight = false;
    }
  }

  function readModelAtMapSafe(convIds) {
    if (typeof getLatestModelAtMap !== 'function' || !Array.isArray(convIds) || convIds.length === 0) {
      return null;
    }
    try {
      return getLatestModelAtMap(convIds) || null;
    } catch {
      return null;
    }
  }

  function resolveSessionActivityMs(convId, session, modelAtMap) {
    const rawModelAt =
      modelAtMap instanceof Map
        ? modelAtMap.get(convId)
        : modelAtMap && typeof modelAtMap === 'object'
          ? modelAtMap[convId]
          : 0;
    const modelAtMs = Number(rawModelAt) || 0;
    const modifiedMs = Number(session?.modifiedMs) || 0;
    return modelAtMs > 0 ? modelAtMs : modifiedMs;
  }

  async function tick() {
    if (tickInFlight || !isLeaderActive) return { skipped: true };
    tickInFlight = true;
    const summary = { checked: 0, pinged: 0, skipped: 0, halted: 0, errors: 0 };
    try {
      const cfg = await loadConfig();
      if (!cfg.enabledConversations.length) {
        return summary;
      }
      if (typeof getSessionsHub !== 'function') {
        return summary;
      }
      const sessionsHub = await getSessionsHub();
      const { byId, activeIds } = collectSessionsIndex(sessionsHub);
      const modelAtMap = readModelAtMapSafe(cfg.enabledConversations);
      const triggerAfterMs = Math.max(15, cfg.ttlSec - cfg.pingBeforeExpirySec) * 1000;
      const nowMs = nowFn();

      for (const convId of cfg.enabledConversations) {
        summary.checked += 1;
        const session = byId.get(convId);
        const state = ensureRuntime(convId);
        if (!session) {
          state.lastStatus = 'missing';
          summary.skipped += 1;
          continue;
        }

        const activityMs = resolveSessionActivityMs(convId, session, modelAtMap);
        reconcileUserActivity(convId, activityMs);

        if (activeIds.has(convId) || session.status === 'running') {
          state.lastStatus = 'running_skip';
          summary.skipped += 1;
          continue;
        }

        const anchorMs = Math.max(activityMs, state.lastPingAtMs || 0);
        if (anchorMs <= 0) {
          state.lastStatus = 'idle';
          summary.skipped += 1;
          continue;
        }

        const idleMs = Math.max(0, nowMs - anchorMs);
        if (idleMs < triggerAfterMs) {
          if (state.lastStatus !== 'error') {
            state.lastStatus = 'armed';
          }
          summary.skipped += 1;
          continue;
        }

        if (cfg.minContextTokens > 0 && typeof getContextTokens === 'function') {
          try {
            const ctxTokens = await getContextTokens(convId);
            if (typeof ctxTokens === 'number' && Number.isFinite(ctxTokens) && ctxTokens < cfg.minContextTokens) {
              state.lastStatus = 'below_threshold';
              summary.skipped += 1;
              continue;
            }
          } catch {
            // Non-fatal: continue if context size lookup is unavailable
          }
        }

        if (state.consecutivePings >= cfg.maxConsecutivePings) {
          state.halted = true;
          state.lastStatus = 'halted';
          summary.halted += 1;
          continue;
        }

        const res = await dispatchKeepalive(convId, cfg.pingPrompt, { resetCounter: false });
        if (res.ok) {
          summary.pinged += 1;
        } else {
          summary.errors += 1;
        }
      }
    } finally {
      tickInFlight = false;
    }
    return summary;
  }

  function getStatus(sessionsHub = null) {
    const cfg = cachedConfig || sanitizeCacheKeeperConfig(DEFAULT_CACHE_KEEPER_CONFIG);
    const { byId, activeIds } = collectSessionsIndex(sessionsHub);
    const modelAtMap = readModelAtMapSafe(cfg.enabledConversations);
    const sessions = {};
    for (const convId of cfg.enabledConversations) {
      const session = byId.get(convId);
      const activityMs = resolveSessionActivityMs(convId, session, modelAtMap);
      const state = session
        ? reconcileUserActivity(convId, activityMs)
        : ensureRuntime(convId);
      const isRunning = Boolean(activeIds.has(convId) || session?.status === 'running');
      const anchorMs = Math.max(activityMs, state.lastPingAtMs || 0);
      sessions[convId] = {
        enabled: true,
        running: isRunning,
        anchorMs,
        modelAtMs: activityMs,
        ttlSec: cfg.ttlSec,
        pingBeforeExpirySec: cfg.pingBeforeExpirySec,
        consecutivePings: state.consecutivePings,
        maxConsecutivePings: cfg.maxConsecutivePings,
        halted: Boolean(state.halted),
        lastPingAtMs: state.lastPingAtMs,
        lastStatus: isRunning ? 'running_skip' : state.lastStatus,
        lastError: state.lastError,
        inFlight: state.inFlight,
      };
    }
    return {
      config: { ...cfg, enabledConversations: [...cfg.enabledConversations] },
      sessions,
    };
  }

  function getEtagSummary() {
    const cfg = cachedConfig || sanitizeCacheKeeperConfig(DEFAULT_CACHE_KEEPER_CONFIG);
    const runtimeSig = cfg.enabledConversations.map((id) => {
      const st = runtimeByConv.get(id);
      return `${id}:${st?.consecutivePings || 0}:${st?.halted ? 1 : 0}:${st?.lastPingAtMs || 0}:${st?.lastStatus || 'idle'}`;
    });
    const seed = JSON.stringify({
      t: cfg.ttlSec,
      l: cfg.pingBeforeExpirySec,
      m: cfg.maxConsecutivePings,
      c: cfg.minContextTokens,
      p: cfg.pingPrompt,
      e: runtimeSig,
    });
    return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12);
  }

  async function toggleConversation(convId, enabled) {
    const cleanId = typeof convId === 'string' ? convId.trim() : '';
    if (!isValidKeepaliveConvId(cleanId)) {
      return { ok: false, status: 400, error: '目标会话 ID 无效' };
    }
    const cfg = await loadConfig();
    const currentlyEnabled = cfg.enabledConversations.includes(cleanId);
    const targetEnabled = typeof enabled === 'boolean' ? enabled : !currentlyEnabled;

    let nextList;
    if (targetEnabled) {
      if (!currentlyEnabled && cfg.enabledConversations.length >= MAX_ENABLED_KEEPALIVE_CONVS) {
        return {
          ok: false,
          status: 400,
          error: `最多同时为 ${MAX_ENABLED_KEEPALIVE_CONVS} 个会话开启保温`,
        };
      }
      nextList = currentlyEnabled
        ? [...cfg.enabledConversations]
        : [...cfg.enabledConversations, cleanId];
      const state = ensureRuntime(cleanId);
      state.consecutivePings = 0;
      state.halted = false;
      state.lastError = '';
      state.lastStatus = 'armed';
    } else {
      nextList = cfg.enabledConversations.filter((id) => id !== cleanId);
      runtimeByConv.delete(cleanId);
    }

    const nextCfg = await persistConfig({ ...cfg, enabledConversations: nextList });
    const hub = typeof getSessionsHub === 'function' ? await getSessionsHub().catch(() => null) : null;
    return {
      ok: true,
      conversationId: cleanId,
      enabled: targetEnabled,
      status: getStatus(hub),
      config: nextCfg,
    };
  }

  async function updateConfig(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      return { ok: false, status: 400, error: '无效的保温策略参数' };
    }
    const current = await loadConfig();
    const mergedInput = {
      ...current,
      ...(patch.ttlSec !== undefined ? { ttlSec: patch.ttlSec } : {}),
      ...(patch.pingBeforeExpirySec !== undefined
        ? { pingBeforeExpirySec: patch.pingBeforeExpirySec }
        : {}),
      ...(patch.maxConsecutivePings !== undefined
        ? { maxConsecutivePings: patch.maxConsecutivePings }
        : {}),
      ...(patch.minContextTokens !== undefined ? { minContextTokens: patch.minContextTokens } : {}),
      ...(patch.pingPrompt !== undefined ? { pingPrompt: patch.pingPrompt } : {}),
    };
    const nextCfg = await persistConfig(mergedInput);

    for (const convId of nextCfg.enabledConversations) {
      const state = runtimeByConv.get(convId);
      if (state && state.halted && state.consecutivePings < nextCfg.maxConsecutivePings) {
        state.halted = false;
        state.lastStatus = 'armed';
      }
    }

    const hub = typeof getSessionsHub === 'function' ? await getSessionsHub().catch(() => null) : null;
    return {
      ok: true,
      config: nextCfg,
      status: getStatus(hub),
    };
  }

  async function pingNow(convId) {
    const cleanId = typeof convId === 'string' ? convId.trim() : '';
    if (!isValidKeepaliveConvId(cleanId)) {
      return { ok: false, status: 400, error: '目标会话 ID 无效' };
    }
    const cfg = await loadConfig();
    const hub = typeof getSessionsHub === 'function' ? await getSessionsHub().catch(() => null) : null;
    const { activeIds } = collectSessionsIndex(hub);
    if (activeIds.has(cleanId)) {
      return { ok: false, status: 409, error: '该会话正在运行中，已跳过手动保温以免打断任务' };
    }

    const res = await dispatchKeepalive(cleanId, cfg.pingPrompt, { resetCounter: true });
    if (!res.ok) {
      return res;
    }
    return {
      ok: true,
      conversationId: cleanId,
      sentAt: res.sentAt,
      status: getStatus(hub),
    };
  }

  function start({ leader = true } = {}) {
    isLeaderActive = Boolean(leader);
    void loadConfig();
    if (timer) return;
    const safeInterval = Math.max(1_000, Number(intervalMs) || 10_000);
    timer = setInterval(() => {
      void tick();
    }, safeInterval);
    timer.unref?.();
  }

  function setLeader(leader) {
    isLeaderActive = Boolean(leader);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    loadConfig,
    getStatus,
    getEtagSummary,
    toggleConversation,
    updateConfig,
    pingNow,
    tick,
    start,
    setLeader,
    stop,
  };
}
