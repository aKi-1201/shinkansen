// rate-limiter.js — Gemini 請求的事前節流（RPM / TPM，依模型分開計算）
//
// 動機：Gemini 免費層每個模型每分鐘只有十幾個請求。fetchWithRetry 的 429 退避是事後補救，
// 長文 / 字幕這種連續送的場景會連鎖 429、把重試次數用光。這裡在送出前先過閘，超過
// settings.apiRateLimit 就排隊等額度。
//
// 設計要點：
//   1. 滑動視窗（60 秒）而非固定視窗：固定視窗在邊界會允許 2 倍突發。
//   2. 依模型分開計：Google 的配額是 per project、per model，備援模型有自己的額度。
//   3. 每個模型一條 promise chain：評估一次只跑一個，得到 FIFO，也避免多個併發 acquire
//      同時醒來一起放行。
//   4. TPM 先估算、後校正：送出前只知道 body 大小，回應後用 promptTokenCount 回填
//      （官方 TPM 只算 input token）。
//   5. 單筆就超過 TPM 上限時直接放行，否則等多久都不會有額度。
//   6. 等待有上限（MAX_WAIT_MS，短於 content 端 90 秒批次逾時）：超時放行，交給 429 退避。
//   7. 排隊期間定期呼叫擴充 API：MV3 service worker 閒置 30 秒會被回收，單純 setTimeout
//      不算活動，等到一半被回收就整批掛掉。
//   8. 視窗寫進 storage.session：service worker 被回收重啟後仍記得最近 60 秒送過多少，
//      否則重啟後的第一波請求會把額度再打滿一次。

import { browser } from './compat.js';
import { debugLog } from './logger.js';

const WINDOW_MS = 60_000;
const MAX_WAIT_MS = 80_000;
const MIN_SLEEP_MS = 50;
const KEEPALIVE_SLICE_MS = 20_000;
const SESSION_KEY = 'geminiRateLimitWindows';

/** 不節流 / 排隊中被取消時回傳的空 ticket，呼叫端不必分支。 */
const NOOP_TICKET = { settle() { /* no-op */ } };

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function touchServiceWorker() {
  try {
    browser.runtime?.getPlatformInfo?.()?.catch?.(() => {});
  } catch { /* 非 extension 環境 */ }
}

/**
 * 依 request body 的 JSON 長度粗估 input token：英文約 4 char/token、中日韓約 1.5-2，
 * 翻譯場景混合取 3。回應回來後會用真實 promptTokenCount 校正。
 * @param {number} bodyChars JSON.stringify(body).length
 */
export function estimateInputTokens(bodyChars) {
  if (!Number.isFinite(bodyChars) || bodyChars <= 0) return 0;
  return Math.ceil(bodyChars / 3);
}

export class SlidingWindowRateLimiter {
  constructor(name = 'api') {
    this._name = name;
    this._enabled = false;
    this._rpm = 0;
    this._tpm = 0;
    this._windows = new Map(); // model → [{ ts, tokens }]（舊到新）
    this._chains = new Map();  // model → 序列化閘門
    this._hydrated = null;
  }

  /**
   * 套用設定（值相同即 no-op）。cfg 為 null / undefined 時維持現狀而非關閉，
   * 真正的關閉會以 { enabled: false } 傳進來。rpm / tpm 是預設上限，perModel 依模型覆蓋
   * （免費層各模型額度不同，例如 Hydrogen 每分鐘只有 5 次）。
   * @param {{enabled?: boolean, rpm?: number, tpm?: number, perModel?: Object<string, {rpm?: number, tpm?: number}>}|null|undefined} cfg
   */
  configure(cfg) {
    if (cfg == null || typeof cfg !== 'object') return;
    const toLimit = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    this._enabled = cfg.enabled === true;
    this._rpm = this._enabled ? toLimit(cfg.rpm) : 0;
    this._tpm = this._enabled ? toLimit(cfg.tpm) : 0;
    this._perModel = {};
    if (this._enabled && cfg.perModel && typeof cfg.perModel === 'object') {
      for (const [model, l] of Object.entries(cfg.perModel)) {
        this._perModel[model] = { rpm: toLimit(l?.rpm), tpm: toLimit(l?.tpm) };
      }
    }
  }

  get active() {
    return this._enabled && (this._rpm > 0 || this._tpm > 0
      || Object.values(this._perModel || {}).some((l) => l.rpm > 0 || l.tpm > 0));
  }

  _limitsFor(model) {
    return this._perModel?.[model] || { rpm: this._rpm, tpm: this._tpm };
  }

  /**
   * 取得送出請求的許可，額度不足時 await 到有額度為止（上限 MAX_WAIT_MS）。
   * 呼叫端必須在起 fetch timeout 之前排隊，否則排隊時間會被算進逾時。
   *
   * @param {string} model
   * @param {number} estTokens estimateInputTokens 的估算值
   * @param {{signal?: AbortSignal}} [opts] 排隊中被取消就不佔額度
   * @returns {Promise<{settle: (actualTokens: number) => void}>}
   */
  async acquire(model, estTokens = 0, { signal } = {}) {
    if (!this.active) return NOOP_TICKET;
    const key = model || 'unknown';
    const limits = this._limitsFor(key);
    if (!(limits.rpm > 0 || limits.tpm > 0)) return NOOP_TICKET;
    const deadline = Date.now() + MAX_WAIT_MS;
    const prev = this._chains.get(key) || Promise.resolve();
    const admitted = prev.then(() => this._admit(key, estTokens, deadline, signal));
    // 吞掉 rejection，否則一次失敗會讓後面排隊的全部連鎖 reject
    this._chains.set(key, admitted.then(() => {}, () => {}));
    return admitted;
  }

  _prunedWindow(key, now) {
    let entries = this._windows.get(key);
    if (!entries) {
      entries = [];
      this._windows.set(key, entries);
    }
    const cutoff = now - WINDOW_MS;
    let i = 0;
    while (i < entries.length && entries[i].ts <= cutoff) i += 1;
    if (i > 0) entries.splice(0, i);
    return entries;
  }

  /** 還要等多久才有額度，0 = 現在就可以送。兩個維度都要滿足，取較長者。 */
  _waitMs(entries, now, estTokens, { rpm, tpm }) {
    let wait = 0;
    if (rpm > 0 && entries.length >= rpm) {
      const pivot = entries[entries.length - rpm];
      wait = Math.max(wait, pivot.ts + WINDOW_MS - now);
    }
    if (tpm > 0 && estTokens > 0 && estTokens < tpm) {
      let used = 0;
      for (const e of entries) used += e.tokens;
      const needFree = used + estTokens - tpm;
      if (needFree > 0) {
        let freed = 0;
        for (const e of entries) {
          freed += e.tokens;
          if (freed >= needFree) {
            wait = Math.max(wait, e.ts + WINDOW_MS - now);
            break;
          }
        }
      }
    }
    return wait;
  }

  async _admit(key, estTokens, deadline, signal) {
    await this._hydrate();
    let logged = false;
    for (;;) {
      if (signal?.aborted) return NOOP_TICKET;
      const now = Date.now();
      const entries = this._prunedWindow(key, now);
      const limits = this._limitsFor(key);
      const wait = this._waitMs(entries, now, estTokens, limits);
      if (wait <= 0) break;
      if (now >= deadline) {
        debugLog('warn', 'api', 'rate limit wait timed out, letting request through', {
          limiter: this._name, model: key, rpm: limits.rpm, tpm: limits.tpm,
        });
        break;
      }
      if (!logged) {
        logged = true;
        debugLog('info', 'api', 'rate limit throttling request', {
          limiter: this._name, model: key, rpm: limits.rpm, tpm: limits.tpm,
          inWindow: entries.length, estTokens, waitMs: wait,
        });
      }
      await sleep(Math.max(MIN_SLEEP_MS, Math.min(wait, deadline - now, KEEPALIVE_SLICE_MS)), signal);
      touchServiceWorker();
    }
    const entry = { ts: Date.now(), tokens: Math.max(0, estTokens) };
    this._prunedWindow(key, entry.ts).push(entry);
    this._persist();
    return {
      settle(actualTokens) {
        if (Number.isFinite(actualTokens) && actualTokens > 0) entry.tokens = actualTokens;
      },
    };
  }

  _hydrate() {
    if (!this._hydrated) {
      this._hydrated = (async () => {
        try {
          const area = browser.storage?.session;
          if (!area) return;
          const stored = (await area.get(SESSION_KEY))?.[SESSION_KEY];
          if (!stored || typeof stored !== 'object') return;
          const cutoff = Date.now() - WINDOW_MS;
          for (const [model, list] of Object.entries(stored)) {
            if (!Array.isArray(list)) continue;
            const fresh = list.filter((e) => Number.isFinite(e?.ts) && e.ts > cutoff && Number.isFinite(e?.tokens));
            if (fresh.length > 0) this._windows.set(model, fresh);
          }
        } catch { /* storage.session 不可用：從空視窗開始 */ }
      })();
    }
    return this._hydrated;
  }

  _persist() {
    try {
      browser.storage?.session?.set({ [SESSION_KEY]: Object.fromEntries(this._windows) })?.catch?.(() => {});
    } catch { /* 寫不進去只影響 SW 重啟後的計數 */ }
  }
}

// state 必須跨呼叫共用，background service worker 是唯一會發 Gemini 請求的 context。
export const geminiRateLimiter = new SlidingWindowRateLimiter('gemini');
