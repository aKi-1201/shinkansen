// model-fallback.js — 模型額度用完時自動切到備援模型
//
// 規則（settings.modelFallback = { enabled, from, to }）：
//   - 只有請求用的模型 === from 才適用，使用者手動選的其他模型不受影響。
//   - 每日配額（RPD）用完 → from 冷卻到下一個太平洋時間午夜（官方的 RPD 重置時間）。
//   - 每分鐘配額（RPM / TPM）重試後仍失敗 → 短冷卻（Google 給的 retryDelay，最多 60 秒）。
//   - 冷卻期間 from 的請求直接改走 to，不再白打一次 429；時間到自動切回。
// 冷卻狀態寫 storage.local：service worker 回收、瀏覽器重開後都還在。

import { browser } from './compat.js';
import { debugLog } from './logger.js';
import { addUsage, attachUsage } from './llm-common.js';

const STORAGE_KEY = 'geminiModelCooldowns';
const MAX_SHORT_COOLDOWN_MS = 60_000;
const DAY_SECONDS = 86_400;

const PACIFIC_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

function pacificSecondsIntoDay(ms) {
  const parts = Object.fromEntries(PACIFIC_CLOCK.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
}

/** 下一個太平洋時間 00:00:00 的 epoch ms。夏令時間切換日一天不是 24 小時，用落點校正。 */
export function nextPacificMidnightMs(now = Date.now()) {
  const wholeSecond = now - (now % 1000);
  const candidate = wholeSecond + (DAY_SECONDS - pacificSecondsIntoDay(now)) * 1000;
  const drift = pacificSecondsIntoDay(candidate);
  return drift > DAY_SECONDS / 2
    ? candidate + (DAY_SECONDS - drift) * 1000
    : candidate - drift * 1000;
}

let _cooldownsLoading = null;

function loadCooldowns() {
  if (!_cooldownsLoading) {
    _cooldownsLoading = (async () => {
      try {
        const stored = (await browser.storage.local.get(STORAGE_KEY))?.[STORAGE_KEY];
        return (stored && typeof stored === 'object') ? { ...stored } : {};
      } catch {
        return {};
      }
    })();
  }
  return _cooldownsLoading;
}

async function isCoolingDown(model) {
  const until = (await loadCooldowns())[model];
  return Number.isFinite(until) && until > Date.now();
}

async function startCooldown(model, until) {
  const cooldowns = await loadCooldowns();
  cooldowns[model] = Math.max(until, cooldowns[model] || 0);
  try {
    await browser.storage.local.set({ [STORAGE_KEY]: cooldowns });
  } catch { /* 寫不進去只影響 SW 重啟後的記憶 */ }
}

/** 這個請求模型的備援模型；不適用時回 null。 */
function fallbackModelFor(model, settings) {
  const cfg = settings?.modelFallback;
  if (!cfg?.enabled || !cfg.to || cfg.from !== model || cfg.to === model) return null;
  return cfg.to;
}

/**
 * 這個錯誤該讓模型冷卻到什麼時候；不是配額錯誤回 null。
 * 必須排除其他 429 以外的錯誤（網路、安全過濾等），那些換模型也救不了。
 */
function quotaCooldownUntil(err, now = Date.now()) {
  if (err?.name === 'DailyQuotaExceededError') return nextPacificMidnightMs(now);
  if (err?.httpStatus === 429) {
    const ms = err.retryAfterMs > 0 ? err.retryAfterMs : MAX_SHORT_COOLDOWN_MS;
    return now + Math.min(ms, MAX_SHORT_COOLDOWN_MS);
  }
  return null;
}

/** 單次請求（術語表等不走 runWithModelFallback 的路徑）該用哪個模型。 */
export async function resolveActiveModel(model, settings) {
  const fallback = fallbackModelFor(model, settings);
  return (fallback && await isCoolingDown(model)) ? fallback : model;
}

/**
 * 以 settings.geminiConfig.model 跑 run；額度用完就標記冷卻，改用備援模型再跑一次。
 * run 收到的 settings 已換好模型，請求 body 的模型相依欄位（temperature 等）會跟著重組。
 *
 * @param {object} settings
 * @param {(settings: object) => Promise<{usage: object}>} run
 */
export async function runWithModelFallback(settings, run) {
  const primary = settings?.geminiConfig?.model;
  const fallback = fallbackModelFor(primary, settings);
  if (!fallback) return run(settings);

  const fallbackSettings = { ...settings, geminiConfig: { ...settings.geminiConfig, model: fallback } };
  if (await isCoolingDown(primary)) return run(fallbackSettings);

  try {
    return await run(settings);
  } catch (err) {
    const until = quotaCooldownUntil(err);
    if (until === null) throw err;
    await startCooldown(primary, until);
    debugLog('warn', 'api', 'gemini quota exhausted, switching to fallback model', {
      from: primary, to: fallback, reason: err.name === 'DailyQuotaExceededError' ? 'RPD' : (err.quotaDimension || 'unknown'),
      until: new Date(until).toISOString(),
    });
    let result;
    try {
      result = await run(fallbackSettings);
    } catch (fallbackErr) {
      throw attachUsage(fallbackErr, err.usage);
    }
    return err.usage ? { ...result, usage: addUsage(err.usage, result.usage) } : result;
  }
}
