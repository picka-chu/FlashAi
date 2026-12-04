/**
 * Professional API Caching System for Gemini AI
 * Optimized for real-time prediction accuracy.
 *
 * TTL Strategy (accuracy-first):
 *   Context (injuries/lineups) → 15 min  [was 2h — stale lineups are the #1 accuracy killer]
 *   Match analysis             → 20 min  [was 2h — model kept serving stale AI reasoning]
 *   Predictions                → 20 min
 *   Live match data            →  3 min
 *   Top fixtures               → 15 min
 *   H2H / historical           → 60 min  [slow-changing, OK to cache longer]
 *   Fallback AI-sourced stats  → 10 min  [estimates — expire quickly]
 */

import { createHash } from "crypto";
import { GoogleGenAI } from "@google/genai";

/** Deterministic JSON serialization (sorted object keys at every depth). */
function stableStringify(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

export interface CacheConfig {
  ttl: number;
  maxEntries?: number;
}

export interface CachedResponse<T> {
  data: T;
  timestamp: number;
  expiresAt: number;
  key: string;
  metadata?: {
    model: string;
    apiKeyIndex: number;
    tokensUsed?: number;
  };
}

// ─── TTL constants (single source of truth) ──────────────────────────────────
export const TTL = {
  CONTEXT:    15 * 60 * 1000,  // injuries/lineups — must expire fast
  ANALYSIS:   20 * 60 * 1000,  // AI match analysis
  PREDICTION: 20 * 60 * 1000,  // full prediction results
  LIVE:        3 * 60 * 1000,  // live in-play state
  FIXTURES:   15 * 60 * 1000,  // today's fixture list
  H2H:        60 * 60 * 1000,  // head-to-head history
  FALLBACK:   10 * 60 * 1000,  // AI-sourced team stats (short — they are estimates)
} as const;

const ANALYSIS_CACHE_CONFIG:  CacheConfig = { ttl: TTL.ANALYSIS,    maxEntries: 500 };
const PREDICTION_CACHE_CONFIG: CacheConfig = { ttl: TTL.PREDICTION,  maxEntries: 300 };
const GLOBAL_CACHE_CONFIG:    CacheConfig = { ttl: TTL.FIXTURES,     maxEntries: 200 };

// ─── Cache Manager ────────────────────────────────────────────────────────────
class ApiCacheManager {
  private cache: Map<string, CachedResponse<any>>;
  private config: CacheConfig;

  constructor(config: CacheConfig) {
    this.cache = new Map();
    this.config = config;
    setInterval(() => this.cleanup(), 5 * 60 * 1000).unref?.();
  }

  generateKey(prefix: string, params: any): string {
    const normalizedParams = stableStringify(params);
    return `${prefix}_${this.hashKey(normalizedParams)}`;
  }

  private hashKey(str: string): string {
    // SHA-256 avoids the collisions inherent to short 32-bit hashes, which
    // could otherwise serve one match's analysis for a different match.
    return createHash("sha256").update(str).digest("hex").slice(0, 32);
  }

  get<T>(key: string): CachedResponse<T> | null {
    const cached = this.cache.get(key);
    if (!cached) return null;
    if (Date.now() > cached.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return cached as CachedResponse<T>;
  }

  set<T>(
    key: string,
    data: T,
    metadata?: CachedResponse<T>['metadata'],
    customTtl?: number
  ): void {
    const ttl = customTtl ?? this.config.ttl;
    const maxEntries = this.config.maxEntries ?? 1000;

    if (this.cache.size >= maxEntries) {
      const oldest = [...this.cache.entries()]
        .sort(([, a], [, b]) => a.timestamp - b.timestamp)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }

    this.cache.set(key, {
      data,
      timestamp: Date.now(),
      expiresAt: Date.now() + ttl,
      key,
      metadata,
    });
  }

  delete(key: string): void {
    this.cache.delete(key);
  }

  /** Invalidate all cache entries whose key starts with `prefix`. */
  invalidatePrefix(prefix: string): number {
    let count = 0;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) { this.cache.delete(key); count++; }
    }
    return count;
  }

  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) this.cache.delete(key);
    }
  }

  stats() {
    return { size: this.cache.size, maxEntries: this.config.maxEntries, ttlMs: this.config.ttl };
  }
}

// ─── API Key Manager ──────────────────────────────────────────────────────────
const GEMINI_KEY_ENV_NAMES = [
  'GEMINI_API_KEY',
  'GOOGLE_AI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_KEY',
  'GEMINI_API_KEYS',
  'GEMINI_KEYS',
  'VITE_GEMINI_API_KEY',
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => `GEMINI_API_KEY_${i}`),
  'GEMINI_PREDICTION_KEY',
  ...[1, 2, 3].map((i) => `GEMINI_PREDICTION_KEY_${i}`),
  'GEMINI_AGENT_KEY',
  ...[1, 2, 3].map((i) => `GEMINI_AGENT_KEY_${i}`),
  'GEMINI_SUPPORT_KEY',
  ...[1, 2, 3].map((i) => `GEMINI_SUPPORT_KEY_${i}`),
];

const cleanGeminiKey = (value: unknown) =>
  String(value || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\s+/g, '');

interface DiscoveredKey {
  key: string;
  /** Env var (and list position) the key came from, for operator diagnostics. */
  source: string;
}

const readGeminiApiKeys = (): DiscoveredKey[] => {
  const discovered: DiscoveredKey[] = [];
  const seen = new Set<string>();

  for (const name of GEMINI_KEY_ENV_NAMES) {
    const raw = process.env[name];
    if (!raw) continue;

    const parts = String(raw)
      .split(/[\n,;]+/)
      .map(cleanGeminiKey)
      .filter(Boolean);

    parts.forEach((key, partIndex) => {
      if (key.length < 20 || /^(your|replace|paste|enter)/i.test(key)) return;
      if (seen.has(key)) return;
      seen.add(key);
      discovered.push({
        key,
        source: parts.length > 1 ? `${name}[${partIndex + 1}]` : name,
      });
    });
  }

  return discovered;
};

const toKeyRecords = (discovered: DiscoveredKey[]): KeyRecord[] =>
  discovered.map(({ key, source }, index) => ({
    key,
    source,
    index,
    health: 'healthy',
    circuitOpenUntil: 0,
    failureCount: 0,
    requestCount: 0,
    windowStart: Date.now(),
    lastFailureAt: null,
    lastSuccessAt: null,
    disabledReason: null,
    lastErrorCode: null,
    lastErrorMessage: null,
  }));

type KeyHealth = 'healthy' | 'degraded' | 'disabled';

interface KeyRecord {
  key: string;
  source: string;             // env var the key was read from
  index: number;
  health: KeyHealth;
  circuitOpenUntil: number;   // timestamp when circuit closes
  failureCount: number;       // consecutive failures
  requestCount: number;       // requests in current window
  windowStart: number;        // window start timestamp
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  disabledReason: string | null;
  lastErrorCode: number | null;
  lastErrorMessage: string | null;
}

/**
 * Production-grade Gemini API key manager with per-key circuit breakers.
 *
 * Each of the 6 keys is tracked independently. When a key returns a retryable
 * error (429, quota, overloaded) it is degraded for a cooldown period. When
 * all keys are degraded/circuit-open, the system reports exhaustion and
 * callers should return 503 instead of blindly retrying.
 */
class ApiKeyManager {
  private keys: KeyRecord[];
  private currentIndex = 0;
  private readonly CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
  private readonly WINDOW_RESET_MS = 60 * 60 * 1000;     // 1 hour request window
  private readonly MAX_FAILURES_BEFORE_CIRCUIT = 3;

  constructor() {
    this.keys = toKeyRecords(readGeminiApiKeys());
    this.logStatus();
  }

  private logStatus(): void {
    if (this.keys.length > 0) {
      const labels = this.keys.map((record) => `${record.index}=${record.source}`).join(', ');
      console.log(`[ApiKeyManager] Gemini API keys loaded: ${this.keys.length} (${labels}).`);
    } else {
      console.warn(
        '[ApiKeyManager] No Gemini API keys found. Set GEMINI_API_KEY (or GEMINI_API_KEY_1..GEMINI_API_KEY_6) in the runtime environment.',
      );
    }
  }

  private reloadIfEmpty(): void {
    if (this.keys.length > 0) return;
    const found = readGeminiApiKeys();
    if (!found.length) return;
    this.keys = toKeyRecords(found);
    this.currentIndex = 0;
    this.logStatus();
  }

  private resetWindowIfNeeded(record: KeyRecord): void {
    const now = Date.now();
    if (now - record.windowStart > this.WINDOW_RESET_MS) {
      record.requestCount = 0;
      record.windowStart = now;
    }
  }

  /**
   * Returns the next healthy key, or null when every key is disabled or
   * circuit-open. Disabled keys are never auto-recovered; a manual probe or a
   * service restart is required after the operator fixes billing/key access.
   */
  getNextKey(): { key: string; index: number } | null {
    this.reloadIfEmpty();
    if (this.keys.length === 0) return null;

    const now = Date.now();

    // Close circuits whose cooldown elapsed. Never revive disabled keys.
    for (const record of this.keys) {
      if (record.health === 'degraded' && now > record.circuitOpenUntil) {
        record.health = 'healthy';
        record.failureCount = 0;
        console.log(`[ApiKeyManager] Key ${record.index} (${record.source}) recovered from circuit-open.`);
      }
    }

    const active = this.keys.filter((record) => record.health !== 'disabled');
    if (!active.length) {
      console.warn('[ApiKeyManager] All Gemini keys are disabled by permanent errors. Replace the affected keys.');
      return null;
    }

    const start = this.currentIndex % active.length;
    for (let offset = 0; offset < active.length; offset += 1) {
      const record = active[(start + offset) % active.length];
      if (record.health === 'healthy' && now > record.circuitOpenUntil) {
        this.currentIndex = (start + offset + 1) % active.length;
        this.resetWindowIfNeeded(record);
        record.requestCount += 1;
        return { key: record.key, index: record.index };
      }
    }

    // Every active key is circuit-open. Recover only the least-recently-failed
    // one; resetting all of them would immediately re-hammer bad keys.
    const fallback = active
      .slice()
      .sort((a, b) => (a.lastFailureAt ?? 0) - (b.lastFailureAt ?? 0))[0];
    fallback.health = 'healthy';
    fallback.failureCount = 0;
    fallback.circuitOpenUntil = 0;
    this.currentIndex = (active.indexOf(fallback) + 1) % active.length;
    this.resetWindowIfNeeded(fallback);
    fallback.requestCount += 1;
    console.warn(
      `[ApiKeyManager] All active Gemini keys circuit-open — forcing fallback to Key ${fallback.index} (${fallback.source}).`,
    );
    return { key: fallback.key, index: fallback.index };
  }

  /** Mark a key as degraded due to a retryable error (429/5xx/timeouts). */
  markKeyFailed(index: number, isQuotaExhausted: boolean = false, error?: any): void {
    const record = this.keys.find((r) => r.index === index);
    if (!record) return;

    record.failureCount += 1;
    record.lastFailureAt = Date.now();
    if (error) {
      const info = describeGeminiError(error);
      record.lastErrorCode = info.code;
      record.lastErrorMessage = info.message;
    }

    if (isQuotaExhausted || record.failureCount >= this.MAX_FAILURES_BEFORE_CIRCUIT) {
      record.health = 'degraded';
      record.circuitOpenUntil = Date.now() + this.CIRCUIT_COOLDOWN_MS;
      console.warn(
        `[ApiKeyManager] Key ${index} (${record.source}) CIRCUIT OPEN (${record.failureCount} failures, cooldown ${Math.round(this.CIRCUIT_COOLDOWN_MS / 60000)}m)`,
      );
    } else {
      record.health = 'degraded';
      console.warn(
        `[ApiKeyManager] Key ${index} (${record.source}) degraded (failure ${record.failureCount}/${this.MAX_FAILURES_BEFORE_CIRCUIT})`,
      );
    }
  }

  /**
   * Permanently disable a key for the lifetime of this process. Used for
   * 401/403 errors (invalid key, API not enabled, free tier unavailable) where
   * retrying can never succeed until the operator fixes the Google project.
   */
  markKeyDisabled(index: number, reason: string, error?: any): void {
    const record = this.keys.find((r) => r.index === index);
    if (!record || record.health === 'disabled') return;

    const info = error ? describeGeminiError(error) : null;
    record.health = 'disabled';
    record.disabledReason = reason;
    record.lastFailureAt = Date.now();
    if (info) {
      record.lastErrorCode = info.code;
      record.lastErrorMessage = info.message;
    }
    console.warn(`[ApiKeyManager] Key ${index} (${record.source}) DISABLED: ${reason}`);
  }

  /** Mark a key as healthy after a successful call. */
  markKeySuccess(index: number, reviveDisabled: boolean = false): void {
    const record = this.keys.find((r) => r.index === index);
    if (!record) return;
    if (record.health === 'disabled' && !reviveDisabled) return;

    record.failureCount = 0;
    record.health = 'healthy';
    record.circuitOpenUntil = 0;
    record.disabledReason = null;
    record.lastErrorCode = null;
    record.lastErrorMessage = null;
    record.lastSuccessAt = Date.now();
  }

  /** Check if every usable key is currently circuit-open (system exhausted). */
  isExhausted(): boolean {
    const now = Date.now();
    const active = this.keys.filter((record) => record.health !== 'disabled');
    if (!active.length) return true;
    return active.every(
      (record) => record.health === 'degraded' && now < record.circuitOpenUntil,
    );
  }

  get availableCount(): number {
    const now = Date.now();
    return this.keys.filter(
      (record) => record.health === 'healthy' && now > record.circuitOpenUntil,
    ).length;
  }

  get disabledCount(): number {
    return this.keys.filter((record) => record.health === 'disabled').length;
  }

  get totalCount(): number {
    return this.keys.length;
  }

  diagnostics() {
    this.reloadIfEmpty();
    const now = Date.now();
    const keyDetails = this.keys.map((record) => ({
      index: record.index,
      source: record.source,
      health: record.health,
      disabledReason: record.disabledReason,
      lastErrorCode: record.lastErrorCode,
      lastErrorMessage: record.lastErrorMessage,
      circuitOpenUntil: record.circuitOpenUntil,
      circuitOpenRemainingMs: Math.max(0, record.circuitOpenUntil - now),
      failureCount: record.failureCount,
      requestCount: record.requestCount,
      lastFailureAt: record.lastFailureAt,
      lastSuccessAt: record.lastSuccessAt,
    }));
    return {
      configured: this.keys.length > 0,
      totalKeys: this.keys.length,
      availableKeys: this.availableCount,
      disabledKeys: this.disabledCount,
      failedKeys: this.keys.length - this.availableCount,
      exhausted: this.isExhausted(),
      keyDetails,
    };
  }

  /**
   * Send a minimal request with every configured key and report which ones
   * work. Used by the admin diagnostics endpoint to identify bad keys.
   */
  async probeAll(): Promise<Array<{
    index: number;
    source: string;
    ok: boolean;
    code: number | null;
    status: string | number | null;
    message: string;
    freeTierUnavailable: boolean;
  }>> {
    this.reloadIfEmpty();
    const results: Array<{
      index: number;
      source: string;
      ok: boolean;
      code: number | null;
      status: string | number | null;
      message: string;
      freeTierUnavailable: boolean;
    }> = [];

    const probeModels = (process.env.GEMINI_PREDICTION_MODELS ||
      'gemini-2.5-flash,gemini-2.5-flash-lite')
      .split(',')
      .map((model) => model.trim())
      .filter(Boolean);

    for (const record of this.keys) {
      let lastError: any = null;
      let succeeded = false;

      for (const model of probeModels) {
        try {
          const ai = new GoogleGenAI({ apiKey: record.key });
          await ai.models.generateContent({
            model,
            contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }],
            config: { maxOutputTokens: 8 },
          });
          succeeded = true;
          break;
        } catch (error: any) {
          lastError = error;
          // A project-level 401/403 will fail on every model; stop early.
          if (isPermanentGeminiKeyError(error)) break;
        }
      }

      if (succeeded) {
        this.markKeySuccess(record.index, true);
        results.push({
          index: record.index,
          source: record.source,
          ok: true,
          code: null,
          status: null,
          message: 'OK',
          freeTierUnavailable: false,
        });
        continue;
      }

      const info = describeGeminiError(lastError);
      const freeTierUnavailable = /free tier is not available/i.test(info.message);
      if (isPermanentGeminiKeyError(lastError)) {
        this.markKeyDisabled(
          record.index,
          freeTierUnavailable
            ? 'Free tier not available for this project'
            : 'Permanent API key/project error',
          lastError,
        );
      } else {
        this.markKeyFailed(record.index, isQuotaExhaustedError(lastError), lastError);
      }
      results.push({
        index: record.index,
        source: record.source,
        ok: false,
        code: info.code,
        status: info.status,
        message: info.message,
        freeTierUnavailable,
      });
    }

    return results;
  }
}

export interface GeminiKeyDiagnostics {
  configured: boolean;
  totalKeys: number;
  availableKeys: number;
  disabledKeys: number;
  failedKeys: number;
  exhausted: boolean;
  keyDetails: Array<{
    index: number;
    source: string;
    health: string;
    disabledReason: string | null;
    lastErrorCode: number | null;
    lastErrorMessage: string | null;
    circuitOpenUntil: number;
    circuitOpenRemainingMs: number;
    failureCount: number;
    requestCount: number;
    lastFailureAt: number | null;
    lastSuccessAt: number | null;
  }>;
}

export function getGeminiKeyStatus() {
  return apiKeyManager.diagnostics();
}

export function probeGeminiKeys() {
  return apiKeyManager.probeAll();
}

// ─── Gemini client factory ────────────────────────────────────────────────────
export function createGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({ apiKey });
}

// ─── Error classifier ─────────────────────────────────────────────────────────
export interface GeminiErrorInfo {
  code: number | null;
  status: string | number | null;
  message: string;
}

/** Normalise GoogleGenAI / fetch / plain Error shapes into one structure. */
export function describeGeminiError(error: any): GeminiErrorInfo {
  if (!error) return { code: null, status: null, message: 'Unknown error' };

  let payload: any = null;
  const rawMessage = String(error?.message ?? error ?? '');
  if (rawMessage.trim().startsWith('{')) {
    try {
      payload = JSON.parse(rawMessage);
    } catch {}
  }

  const nested =
    error?.error && typeof error.error === 'object'
      ? error.error
      : payload?.error ?? null;
  const codeCandidate =
    nested?.code ??
    payload?.error?.code ??
    error?.code ??
    (typeof error?.status === 'number' ? error.status : null);
  const numericCode = Number(codeCandidate);
  const statusCandidate = nested?.status ?? error?.status ?? null;
  const message = String(
    nested?.message ??
      payload?.error?.message ??
      error?.message ??
      error ??
      'Unknown error',
  );

  return {
    code: Number.isFinite(numericCode) && numericCode > 0 ? numericCode : null,
    status: statusCandidate,
    message,
  };
}

/**
 * True when retrying the same key can never succeed until the operator fixes
 * the Google project: invalid key, API not enabled, billing/free-tier denial.
 */
export function isPermanentGeminiKeyError(error: any): boolean {
  const { code, status, message } = describeGeminiError(error);
  const msg = message.toLowerCase();
  const statusText = String(status ?? '').toUpperCase();

  if (code === 401 || code === 403) return true;
  if (statusText === 'PERMISSION_DENIED' || statusText === 'UNAUTHENTICATED') return true;

  return (
    msg.includes('free tier is not available') ||
    msg.includes('api key not valid') ||
    msg.includes('api_key_invalid') ||
    msg.includes('invalid api key') ||
    msg.includes('permission_denied') ||
    msg.includes('api has not been used') ||
    msg.includes('is disabled') ||
    msg.includes('not enabled') ||
    msg.includes('billing')
  );
}

export function isRetryableGeminiError(error: any): boolean {
  if (!error) return false;
  const { code, message } = describeGeminiError(error);
  const msg = message.toLowerCase();
  const status = code ?? 0;

  if (status === 429 || status === 503 || status === 502) return true;
  if (msg.includes('quota') || msg.includes('rate limit') || msg.includes('overloaded')) return true;
  if (msg.includes('resource_exhausted') || msg.includes('service unavailable')) return true;

  // Request/key-level failures: another key or model will not help.
  if (status === 400 || status === 401 || status === 403) return false;
  if (
    msg.includes('api key not valid') ||
    msg.includes('api_key_invalid') ||
    msg.includes('invalid api key') ||
    msg.includes('unauthorized') ||
    msg.includes('permission_denied')
  ) {
    return false;
  }

  // Plain Errors (JSON parse/shape problems, timeouts, network blips) are
  // retryable: the next model or key may return a valid payload.
  return true;
}

export function isQuotaExhaustedError(error: any): boolean {
  if (!error) return false;
  const { code, message } = describeGeminiError(error);
  const msg = message.toLowerCase();
  if (code === 429) return true;
  if (msg.includes('quota')) return true;
  if (msg.includes('resource_exhausted')) return true;
  if (msg.includes('rate limit')) return true;
  return false;
}

// ─── Universal execute-with-retry ────────────────────────────────────────────
export interface RetryOptions<T> {
  cache?: ApiCacheManager;
  cacheKey?: string;
  customTtl?: number;
  maxRetries?: number;
  metadata?: CachedResponse<T>['metadata'];
}

export async function executeWithRetry<T>(
  fn: (apiKey: string, keyIndex: number) => Promise<T>,
  options: RetryOptions<T> = {}
): Promise<T> {
  const { cache, cacheKey, customTtl, maxRetries = 3, metadata } = options;

  if (cache && cacheKey) {
    const cached = cache.get<T>(cacheKey);
    if (cached) {
      console.log(`✅ Cache hit: ${cacheKey}`);
      return cached.data;
    }
  }

  let lastError: any;
  // Allow enough attempts to rotate past keys that turn out to be permanently
  // disabled, even when the caller asked for only 3 retries.
  const maxAttempts = Math.max(maxRetries, apiKeyManager.totalCount + 1);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const keyData = apiKeyManager.getNextKey();
    if (!keyData) break;

    try {
      const result = await fn(keyData.key, keyData.index);
      apiKeyManager.markKeySuccess(keyData.index);
      if (cache && cacheKey) {
        cache.set(cacheKey, result, metadata, customTtl);
      }
      return result;
    } catch (error: any) {
      lastError = error;
      const info = describeGeminiError(error);
      console.warn(
        `[executeWithRetry] Attempt ${attempt + 1}/${maxAttempts} failed on Key ${keyData.index}: ${info.message}`,
      );

      if (isPermanentGeminiKeyError(error)) {
        const reason = /free tier is not available/i.test(info.message)
          ? 'Free tier not available for this project'
          : 'Permanent API key/project error';
        apiKeyManager.markKeyDisabled(keyData.index, reason, error);
        continue; // rotate immediately to another key
      }

      if (!isRetryableGeminiError(error)) throw error;
      apiKeyManager.markKeyFailed(keyData.index, isQuotaExhaustedError(error), error);

      if (attempt < maxAttempts - 1) {
        const delay = Math.min(1000 * Math.pow(2, Math.min(attempt, 3)), 8000);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  if (lastError) throw lastError;
  throw new Error('No usable Gemini API keys. All configured keys are disabled or missing.');
}

// ─── Singleton instances ──────────────────────────────────────────────────────
export const apiKeyManager   = new ApiKeyManager();
export const analysisCache   = new ApiCacheManager(ANALYSIS_CACHE_CONFIG);
export const predictionCache = new ApiCacheManager(PREDICTION_CACHE_CONFIG);
export const globalCache     = new ApiCacheManager(GLOBAL_CACHE_CONFIG);
