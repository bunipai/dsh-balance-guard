// dsh-plugin-balance — host half.
//
// Registers a same-origin HTTP endpoint (/api/dsh-plugin-balance) that reads
// the DeepSeek balance on the server side (the browser cannot call
// api.deepseek.com directly: CORS + credential exposure) and returns JSON.
//
// The API key resolves through the same credential seam the deepseek adapter
// uses (ctx.credentials, ref "DEEPSEEK_API_KEY" by default), so the balance
// plugin always follows the key the product actually chats with — including
// keys the web Models page writes to $DSH_HOME/.credentials.yaml.
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import z from "@deepseek-ai/schemastery";

/** Cordis plugin name (the loader row id). */
const name = "plugin-balance";
/** No required services: webServer/settings/credentials are optional seams. */
const inject = [];

const DEFAULT_API_KEY_ENV = "DEEPSEEK_API_KEY";
const DEFAULT_BASE_URL = "https://api.deepseek.com";
/** Environment variable naming this provider's endpoint (same as llm-deepseek). */
const BASE_URL_ENV = "DEEPSEEK_BASE_URL";
/** Durable user-settings section this plugin registers. */
const SETTINGS_NAMESPACE = "plugin-balance";
/** Default low-balance alert threshold (per configured currency). */
const DEFAULT_LOW_BALANCE_THRESHOLD = 5;
/** Default currency the threshold is compared against. */
const DEFAULT_LOW_BALANCE_CURRENCY = "CNY";

const Config = z.object({
  apiKeyEnv: z.string().role("credential-ref").default(DEFAULT_API_KEY_ENV),
  baseURL: z.string().default(DEFAULT_BASE_URL),
  cacheMs: z.number().step(1).min(1000).max(3600000).default(15000),
  timeoutMs: z.number().step(1).min(1000).max(120000).default(10000),
  pollIntervalMs: z.number().step(1).min(5000).max(3600000).default(30000),
  lowBalanceThreshold: z.number().min(0).max(1000000).default(DEFAULT_LOW_BALANCE_THRESHOLD),
  lowBalanceCurrency: z.string().min(1).default(DEFAULT_LOW_BALANCE_CURRENCY)
});

/** Normalize a wire amount to a string (DeepSeek returns decimal strings). */
function fmtAmount(value) {
  return typeof value === "string" || typeof value === "number" ? String(value) : "0.00";
}

/**
 * Decide whether the balance is below the alert threshold for one currency.
 * DeepSeek accounts are CNY-only in practice; the currency is configurable so
 * a multi-currency account can still alert on the one that matters.
 * @param balanceInfos - normalized balance rows from the API.
 * @param currency - the currency the threshold applies to.
 * @param threshold - alert threshold amount.
 * @returns a JSON-safe low-balance marker for the wire envelope.
 */
function computeLowBalance(balanceInfos, currency, threshold) {
  const row = balanceInfos.find((info) => info.currency === currency);
  if (row === void 0) {
    return { active: false, currency, threshold, amount: null };
  }
  const value = Number(row.totalBalance);
  return {
    active: Number.isFinite(value) && value <= threshold,
    currency,
    threshold,
    amount: row.totalBalance
  };
}

/**
 * Fetch the DeepSeek account balance. Pure of Cordis: exported so the
 * installer can smoke-test it against a real key.
 * @param options - apiKey plus optional baseURL/timeoutMs.
 * @returns a JSON-safe ok/error envelope.
 */
async function fetchDeepSeekBalance({ apiKey, baseURL = DEFAULT_BASE_URL, timeoutMs = 10000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const endpoint = `${String(baseURL).replace(/\/+$/, "")}/user/balance`;
    const response = await fetch(endpoint, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json"
      },
      signal: controller.signal
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: { code: "invalid-api-key", status: response.status, message: `DeepSeek balance API rejected the key (HTTP ${response.status})` } };
    }
    if (!response.ok) {
      return { ok: false, error: { code: "api-error", status: response.status, message: `DeepSeek balance API returned HTTP ${response.status}` } };
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return { ok: false, error: { code: "bad-response", message: "DeepSeek balance API returned a non-JSON body" } };
    }
    if (typeof data !== "object" || data === null || typeof data.is_available !== "boolean" || !Array.isArray(data.balance_infos)) {
      return { ok: false, error: { code: "bad-response", message: "DeepSeek balance API returned an unexpected payload" } };
    }
    const balanceInfos = data.balance_infos.map((info) => ({
      currency: typeof info?.currency === "string" ? info.currency : "",
      totalBalance: fmtAmount(info?.total_balance),
      grantedBalance: fmtAmount(info?.granted_balance),
      toppedUpBalance: fmtAmount(info?.topped_up_balance)
    }));
    return { ok: true, value: { isAvailable: data.is_available, balanceInfos } };
  } catch (error) {
    return { ok: false, error: { code: "transport-error", message: error instanceof Error ? error.message : String(error) } };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Plugin body: serve the balance endpoint over the optional webServer seam and
 * register a durable settings section over the optional settings seam. Works
 * in headless profiles too (both seams simply stay absent).
 * @param ctx - host context.
 * @param config - validated plugin config (defaults applied).
 */
function apply(ctx, config) {
  let cached;
  let inflight = null;

  /** Effective config: plugin config overlaid by the durable settings section. */
  const effective = () => {
    const section = ctx.get("settings")?.get(SETTINGS_NAMESPACE);
    return {
      apiKeyEnv: config.apiKeyEnv ?? DEFAULT_API_KEY_ENV,
      baseURL: process.env[BASE_URL_ENV] || (section?.baseURL ?? config.baseURL ?? DEFAULT_BASE_URL),
      cacheMs: section?.cacheMs ?? config.cacheMs ?? 15000,
      timeoutMs: section?.timeoutMs ?? config.timeoutMs ?? 10000,
      pollIntervalMs: section?.pollIntervalMs ?? config.pollIntervalMs ?? 30000,
      lowBalanceThreshold: section?.lowBalanceThreshold ?? config.lowBalanceThreshold ?? DEFAULT_LOW_BALANCE_THRESHOLD,
      lowBalanceCurrency: section?.lowBalanceCurrency ?? config.lowBalanceCurrency ?? DEFAULT_LOW_BALANCE_CURRENCY
    };
  };

  /** Resolve the API key through the credential seam, falling back to the env var. */
  const resolveApiKey = async (cfg) => {
    const credentials = ctx.get("credentials");
    if (credentials !== void 0) {
      const hit = await credentials.resolve(credentialRef(cfg.apiKeyEnv));
      if (hit !== void 0 && hit.value !== "") return hit.value;
    }
    const fromEnv = process.env[cfg.apiKeyEnv];
    return typeof fromEnv === "string" && fromEnv !== "" ? fromEnv : void 0;
  };

  /** One full balance computation: key resolution + API call + envelope. */
  const compute = async () => {
    const cfg = effective();
    const apiKey = await resolveApiKey(cfg);
    if (apiKey === void 0) {
      return { ok: false, error: { code: "no-api-key", message: `DeepSeek API key is not configured (credential ref "${cfg.apiKeyEnv}")` }, pollIntervalMs: cfg.pollIntervalMs };
    }
    const result = await fetchDeepSeekBalance({ apiKey, baseURL: cfg.baseURL, timeoutMs: cfg.timeoutMs });
    if (result.ok) {
      result.value.updatedAt = Date.now();
      result.value.lowBalance = computeLowBalance(result.value.balanceInfos, cfg.lowBalanceCurrency, cfg.lowBalanceThreshold);
    }
    return { ...result, pollIntervalMs: cfg.pollIntervalMs };
  };

  const write = (res, status, payload) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(payload));
  };

  /** GET /api/dsh-plugin-balance — cached answer, single-flight under load. */
  const handle = async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      write(res, 405, { ok: false, error: { code: "method-not-allowed" } });
      return;
    }
    try {
      const cfg = effective();
      const now = Date.now();
      if (cached !== void 0 && now - cached.at < cfg.cacheMs) {
        write(res, 200, cached.payload);
        return;
      }
      inflight ??= compute().finally(() => {
        inflight = null;
      });
      const payload = await inflight;
      cached = { at: Date.now(), payload };
      write(res, 200, payload);
    } catch (error) {
      write(res, 500, { ok: false, error: { code: "internal-error", message: error instanceof Error ? error.message : String(error) } });
    }
  };

  ctx.inject(["webServer"], (http) => {
    http.effect(() => http.webServer.register({
      kind: "exact",
      path: "/api/dsh-plugin-balance",
      handler: handle
    }), "plugin-balance: balance route");
  });

  ctx.inject(["settings"], (settingsCtx) => {
    settingsCtx.settings.register(SETTINGS_NAMESPACE, z.object({
      pollIntervalMs: z.number().step(1).min(5000).max(3600000).default(30000),
      cacheMs: z.number().step(1).min(1000).max(3600000).default(15000),
      timeoutMs: z.number().step(1).min(1000).max(120000).default(10000),
      lowBalanceThreshold: z.number().min(0).max(1000000).default(DEFAULT_LOW_BALANCE_THRESHOLD),
      lowBalanceCurrency: z.string().min(1).default(DEFAULT_LOW_BALANCE_CURRENCY)
    }));
  });
}

export { Config, SETTINGS_NAMESPACE, apply, computeLowBalance, fetchDeepSeekBalance, inject, name };
