// service/main.ts
import fs2 from "node:fs";
import http from "node:http";
import os from "node:os";
import path2 from "node:path";
import { randomUUID as randomUUID2 } from "node:crypto";

// service/quota.ts
import { execFile } from "node:child_process";

// service/daily.ts
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
var localDateKey = (now) => {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};
var readState = (file) => {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return null;
    const record = parsed;
    if (typeof record.date !== "string")
      return null;
    if (typeof record.baseline !== "number" || !Number.isFinite(record.baseline))
      return null;
    return { date: record.date, baseline: record.baseline };
  } catch {
    return null;
  }
};
var writeState = (dataDir, file, state) => {
  const temporary = path.join(dataDir, `.daily-${randomUUID()}.tmp`);
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 448 });
    fs.writeFileSync(temporary, `${JSON.stringify(state)}
`, { mode: 384 });
    fs.chmodSync(temporary, 384);
    fs.renameSync(temporary, file);
  } catch {} finally {
    try {
      fs.unlinkSync(temporary);
    } catch {}
  }
};
var trackDailyUsed = (dataDir, currentUsed, now = new Date) => {
  if (!dataDir || !Number.isFinite(currentUsed))
    return null;
  const file = path.join(dataDir, "daily-usage.json");
  const date = localDateKey(now);
  const state = readState(file);
  const baseline = state && state.date === date && currentUsed >= state.baseline ? state.baseline : currentUsed;
  if (!state || state.date !== date || baseline !== state.baseline) {
    writeState(dataDir, file, { date, baseline });
  }
  return Math.max(0, currentUsed - baseline);
};

// service/quota.ts
var DEFAULT_BASE_URL = "https://www.cctq.ai";
var readFnoxValue = (name, profile) => new Promise((resolve) => {
  const args = profile ? ["get", "-P", profile, name] : ["get", name];
  execFile("fnox", args, {
    timeout: 5000,
    maxBuffer: 64 * 1024,
    env: process.env
  }, (error, stdout) => {
    if (error) {
      resolve(null);
      return;
    }
    const value = String(stdout).trim();
    resolve(value || null);
  });
});
var readFnoxSecret = async (name) => {
  const profile = process.env.FNOX_PROFILE?.trim();
  return readFnoxValue(name, profile || undefined);
};
var readEnvSecret = (names) => {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value)
      return value;
  }
  return null;
};
var resolveCctqConfig = async (saved) => {
  const apiKeyFromEnv = readEnvSecret(["CCTQ_API_KEY"]);
  const apiKeyFromFnox = apiKeyFromEnv ? null : await readFnoxSecret("CCTQ_API_KEY");
  const apiKey = apiKeyFromEnv ?? apiKeyFromFnox ?? saved.apiKey;
  const apiKeySource = apiKeyFromEnv ? "environment" : apiKeyFromFnox ? "fnox" : saved.apiKey ? "config" : undefined;
  const accessTokenFromEnv = readEnvSecret(["CCTQ_ACCESS_TOKEN", "CCTQ_ACCESS_KEY"]);
  const accessTokenFromFnox = accessTokenFromEnv ? null : await readFnoxSecret("CCTQ_ACCESS_TOKEN") ?? await readFnoxSecret("CCTQ_ACCESS_KEY");
  const accessToken = accessTokenFromEnv ?? accessTokenFromFnox ?? saved.accessToken;
  const accessTokenSource = accessTokenFromEnv ? "environment" : accessTokenFromFnox ? "fnox" : saved.accessToken ? "config" : undefined;
  return {
    baseUrl: saved.baseUrl || DEFAULT_BASE_URL,
    ...apiKey ? { apiKey } : {},
    ...accessToken ? { accessToken } : {},
    ...saved.userId ? { userId: saved.userId } : {},
    ...apiKeySource ? { apiKeySource } : {},
    ...accessTokenSource ? { accessTokenSource } : {}
  };
};
var FETCH_TIMEOUT_MS = 12000;
var MAX_BODY_BYTES = 1e6;
var STATUS_CACHE_MS = 10 * 60000;
var ERROR_MAX = 2000;
var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var isPrivateHost = (hostname) => hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || /^127(?:\.\d{1,3}){3}$/u.test(hostname) || /^10(?:\.\d{1,3}){3}$/u.test(hostname) || /^192\.168(?:\.\d{1,3}){2}$/u.test(hostname) || /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/u.test(hostname) || hostname === "::1" || hostname === "[::1]";
var normalizeBaseUrl = (input) => {
  if (typeof input !== "string")
    return null;
  const raw = input.trim();
  if (!raw || raw.length > 2048)
    return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash)
    return null;
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return null;
  if (url.protocol === "http:" && !isPrivateHost(url.hostname))
    return null;
  let basePath = url.pathname.replace(/\/+$/u, "");
  if (basePath.endsWith("/v1"))
    basePath = basePath.slice(0, -3);
  basePath = basePath.replace(/\/+$/u, "");
  return `${url.origin}${basePath}`;
};
var numberValue = (value) => {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim())
    return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};
var positiveFinite = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
var clampPercent = (value) => Math.min(100, Math.max(0, value));
var errorText = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, ERROR_MAX);
};
var failure = (error) => ({
  ok: false,
  configured: true,
  error: error.slice(0, ERROR_MAX),
  usage: null
});
var formatNumber = (value) => new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2
}).format(value);
var formatCurrency = (value, symbol) => {
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  if (absolute !== 0 && absolute < 0.005) {
    const amount = absolute < 0.000000000001 ? absolute.toExponential(2) : new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 3, maximumFractionDigits: 12 }).format(absolute);
    return `${sign}${symbol}${amount}`;
  }
  const amount = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(absolute);
  return `${sign}${symbol}${amount}`;
};
var rawQuotaLabel = (quota) => `${formatNumber(quota)} quota`;
var formatQuota = (quota, status) => {
  if (!status)
    return rawQuotaLabel(quota);
  let type = status.quota_display_type;
  if (typeof type !== "string" || !type.trim()) {
    if (typeof status.display_in_currency !== "boolean")
      return rawQuotaLabel(quota);
    type = status.display_in_currency ? "USD" : "TOKENS";
  }
  const displayType = type.trim().toUpperCase();
  if (displayType === "TOKENS")
    return `${formatNumber(quota)} tokens`;
  if (displayType !== "USD" && displayType !== "CNY" && displayType !== "CUSTOM")
    return rawQuotaLabel(quota);
  const perUnit = status.quota_per_unit;
  if (!positiveFinite(perUnit))
    return rawQuotaLabel(quota);
  if (displayType === "USD") {
    const amount = quota / perUnit;
    return formatCurrency(amount, "$");
  }
  if (displayType === "CNY") {
    const rate = positiveFinite(status.usd_exchange_rate) ? status.usd_exchange_rate : 1;
    return formatCurrency(quota / perUnit * rate, "¥");
  }
  const symbol = typeof status.custom_currency_symbol === "string" ? status.custom_currency_symbol.trim() : "";
  if (!symbol || symbol.length > 12 || /[<>]/u.test(symbol) || /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(symbol)) {
    return rawQuotaLabel(quota);
  }
  if (!positiveFinite(status.custom_currency_exchange_rate))
    return rawQuotaLabel(quota);
  return formatCurrency(quota / perUnit * status.custom_currency_exchange_rate, symbol);
};
var envelopeOk = (root) => {
  if (root.success === false)
    return false;
  if (root.success === true)
    return true;
  if (root.code === true)
    return true;
  if (root.code === false)
    return false;
  if (typeof root.code === "number")
    return root.code === 0 || root.code === 200;
  return root.data !== undefined;
};
var readEnvelope = (text) => {
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return { ok: false, error: "返回的不是 JSON" };
  }
  if (!isRecord(root))
    return { ok: false, error: "响应格式无效" };
  if (!envelopeOk(root)) {
    const message = typeof root.message === "string" && root.message.trim() ? root.message.trim().slice(0, 200) : "请求被站点拒绝";
    return { ok: false, error: message };
  }
  return { ok: true, data: root.data !== undefined ? root.data : root };
};
var requestJson = async (url, headers = {}) => {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json", ...headers },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES)
    throw new Error("站点响应过大");
  return { status: response.status, text };
};
var statusCache = null;
var readStatus = async (baseUrl) => {
  const now = Date.now();
  if (statusCache && statusCache.baseUrl === baseUrl && now - statusCache.at < STATUS_CACHE_MS) {
    return statusCache.config;
  }
  let config = null;
  try {
    const response = await requestJson(`${baseUrl}/api/status`);
    if (response.status >= 200 && response.status < 300) {
      const parsed = readEnvelope(response.text);
      if (parsed.ok && isRecord(parsed.data))
        config = parsed.data;
    }
  } catch {
    config = null;
  }
  statusCache = { baseUrl, at: now, config };
  return config;
};
var fetchTokenUsage = async (baseUrl, apiKey) => {
  let response;
  try {
    response = await requestJson(`${baseUrl}/api/usage/token/`, { Authorization: `Bearer ${apiKey}` });
    if (response.status === 404) {
      response = await requestJson(`${baseUrl}/api/usage/token`, { Authorization: `Bearer ${apiKey}` });
    }
  } catch (error) {
    return { ok: false, error: `无法连接 CCTQ：${errorText(error)}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: "CCTQ API Key 无效或已过期，请在扩展面板检查密钥" };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, error: `CCTQ /api/usage/token/ 返回 HTTP ${response.status}` };
  }
  const parsed = readEnvelope(response.text);
  if (!parsed.ok)
    return { ok: false, error: `CCTQ 拒绝了查询：${parsed.error}` };
  if (!isRecord(parsed.data))
    return { ok: false, error: "CCTQ 返回的 token usage 格式无效" };
  const userQuota = parsed.data.user_quota;
  if (isRecord(userQuota)) {
    const available = numberValue(userQuota.total_available);
    const used = numberValue(userQuota.total_used);
    if (available !== null)
      return { ok: true, balance: { available, used } };
  }
  return {
    ok: false,
    error: "当前 API Key 没有返回 user_quota，请在 CCTQ 令牌设置开启“允许查询用户额度”，或在扩展面板填写账号 Access Token 和 New-Api-User"
  };
};
var fetchAccessTokenUsage = async (baseUrl, accessToken, userId) => {
  let response;
  try {
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (userId)
      headers["New-Api-User"] = userId;
    response = await requestJson(`${baseUrl}/api/user/self`, headers);
  } catch (error) {
    return { ok: false, error: `无法连接 CCTQ：${errorText(error)}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: "CCTQ Access Token 无效、已过期或缺少 New-Api-User，请在扩展面板检查" };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, error: `CCTQ /api/user/self 返回 HTTP ${response.status}` };
  }
  const parsed = readEnvelope(response.text);
  if (!parsed.ok)
    return { ok: false, error: `CCTQ 拒绝了账号查询：${parsed.error}` };
  if (!isRecord(parsed.data))
    return { ok: false, error: "CCTQ 返回的账号信息格式无效" };
  const available = numberValue(parsed.data.quota);
  if (available === null)
    return { ok: false, error: "CCTQ 账号信息中没有 quota 字段" };
  const used = numberValue(parsed.data.used_quota);
  return { ok: true, balance: { available, used } };
};
var formatDailyPercent = (percent) => {
  if (percent === null)
    return "";
  if (percent <= 0)
    return " · 0%";
  if (percent < 0.01)
    return " · <0.01%";
  const value = percent >= 10 ? Math.round(percent) : Number(percent.toFixed(2));
  return ` · ${value}%`;
};
var buildResult = (balance, status, dailyUsed) => {
  const total = balance.used === null ? null : balance.available + balance.used;
  const usedPercent = balance.used !== null && total !== null && total > 0 ? clampPercent(balance.used / total * 100) : null;
  const dailyPercent = dailyUsed !== null && total !== null && total > 0 ? clampPercent(dailyUsed / total * 100) : null;
  const valueLabel = formatQuota(balance.available, status);
  return {
    ok: true,
    configured: true,
    usage: {
      windows: {
        ...dailyUsed !== null ? {
          daily: {
            usedPercent: dailyPercent,
            windowSeconds: 86400,
            resetAt: null,
            valueLabel: `今日已用 ${formatQuota(dailyUsed, status)}${formatDailyPercent(dailyPercent)}`
          }
        } : {},
        credits_balance: {
          usedPercent,
          windowSeconds: null,
          resetAt: null,
          valueLabel
        }
      }
    }
  };
};
var fetchCctqUsage = async (config, options = {}) => {
  const baseUrl = normalizeBaseUrl(config.baseUrl || DEFAULT_BASE_URL);
  if (!baseUrl)
    return failure("CCTQ 站点地址无效，请在扩展面板填写 HTTPS 根地址");
  if (!config.apiKey && !config.accessToken) {
    return failure("尚未配置 CCTQ，请打开 CCTQ Usage 扩展面板填写 API Key 或账号 Access Token");
  }
  const statusPromise = readStatus(baseUrl);
  const now = options.now ?? new Date;
  let tokenError = null;
  if (config.apiKey) {
    const tokenResult = await fetchTokenUsage(baseUrl, config.apiKey);
    if (tokenResult.ok) {
      const dailyUsed = tokenResult.balance.used === null ? null : trackDailyUsed(options.dataDir, tokenResult.balance.used, now);
      return buildResult(tokenResult.balance, await statusPromise, dailyUsed);
    }
    tokenError = tokenResult.error;
    if (!config.accessToken)
      return failure(tokenResult.error);
  }
  if (config.accessToken) {
    const accessResult = await fetchAccessTokenUsage(baseUrl, config.accessToken, config.userId);
    if (accessResult.ok) {
      const dailyUsed = accessResult.balance.used === null ? null : trackDailyUsed(options.dataDir, accessResult.balance.used, now);
      return buildResult(accessResult.balance, await statusPromise, dailyUsed);
    }
    return failure(accessResult.error);
  }
  return failure(tokenError ?? "尚未配置 CCTQ");
};

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !serviceToken) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR ?? path2.join(os.homedir(), ".config", "openchamber", "guest-data", "cctq-usage");
var configFile = path2.join(dataDir, "config.json");
var MAX_REQUEST_BYTES = 32000;
var MAX_SECRET_LENGTH = 4096;
var defaultConfig = () => ({ baseUrl: DEFAULT_BASE_URL });
var resolvedConfigCache = null;
var resolvedConfig = async (force = false) => {
  if (!force && resolvedConfigCache && Date.now() - resolvedConfigCache.at < 60000) {
    return resolvedConfigCache.config;
  }
  const config = await resolveCctqConfig(readConfig());
  resolvedConfigCache = { at: Date.now(), config };
  return config;
};
var isRecord2 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var readConfig = () => {
  let raw;
  try {
    raw = fs2.readFileSync(configFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT")
      return defaultConfig();
    console.warn("[cctq-usage] could not read config.json");
    return defaultConfig();
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord2(parsed))
      return defaultConfig();
    const baseUrl = normalizeBaseUrl(parsed.baseUrl) ?? DEFAULT_BASE_URL;
    const apiKey = typeof parsed.apiKey === "string" && parsed.apiKey.trim() ? parsed.apiKey.trim() : undefined;
    const accessToken = typeof parsed.accessToken === "string" && parsed.accessToken.trim() ? parsed.accessToken.trim() : undefined;
    const userId = typeof parsed.userId === "string" && /^[1-9]\d*$/u.test(parsed.userId.trim()) ? parsed.userId.trim() : undefined;
    return { baseUrl, ...apiKey ? { apiKey } : {}, ...accessToken ? { accessToken } : {}, ...userId ? { userId } : {} };
  } catch {
    console.warn("[cctq-usage] config.json is not valid JSON");
    return defaultConfig();
  }
};
var writeConfig = (config) => {
  fs2.mkdirSync(dataDir, { recursive: true, mode: 448 });
  fs2.chmodSync(dataDir, 448);
  const temporary = path2.join(dataDir, `.config-${randomUUID2()}.tmp`);
  try {
    fs2.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}
`, { mode: 384 });
    fs2.chmodSync(temporary, 384);
    fs2.renameSync(temporary, configFile);
    fs2.chmodSync(configFile, 384);
  } finally {
    try {
      fs2.unlinkSync(temporary);
    } catch {}
  }
};
var publicConfig = (config) => ({
  baseUrl: config.baseUrl,
  hasApiKey: Boolean(config.apiKey),
  hasAccessToken: Boolean(config.accessToken),
  apiKeySource: config.apiKeySource ?? null,
  accessTokenSource: config.accessTokenSource ?? null,
  userId: config.userId ?? ""
});
var cleanSecret = (value, current) => {
  if (value === undefined || value === "")
    return { ok: true, value: current };
  if (value === null)
    return { ok: true, value: undefined };
  if (typeof value !== "string")
    return { ok: false, error: "密钥格式无效" };
  const trimmed = value.trim();
  if (!trimmed)
    return { ok: true, value: current };
  if (trimmed.length > MAX_SECRET_LENGTH)
    return { ok: false, error: "密钥过长" };
  if (/[\u0000-\u001f\u007f\s]/u.test(trimmed))
    return { ok: false, error: "密钥不能包含空白或控制字符" };
  return { ok: true, value: trimmed };
};
var updateConfig = (body) => {
  if (!isRecord2(body))
    return { ok: false, error: "请求格式无效" };
  const current = readConfig();
  let baseUrl = current.baseUrl;
  if (body.baseUrl !== undefined) {
    if (typeof body.baseUrl !== "string")
      return { ok: false, error: "站点地址格式无效" };
    const normalized = normalizeBaseUrl(body.baseUrl || DEFAULT_BASE_URL);
    if (!normalized)
      return { ok: false, error: "请填写有效的 HTTPS 站点根地址，例如 https://www.cctq.ai" };
    baseUrl = normalized;
  }
  const apiKey = cleanSecret(body.apiKey, current.apiKey);
  if (!apiKey.ok)
    return { ok: false, error: apiKey.error };
  const accessToken = cleanSecret(body.accessToken, current.accessToken);
  if (!accessToken.ok)
    return { ok: false, error: accessToken.error };
  let userId = current.userId;
  if (body.userId !== undefined) {
    if (typeof body.userId !== "string")
      return { ok: false, error: "用户 ID 必须是正整数" };
    const trimmed = body.userId.trim();
    if (!trimmed)
      userId = undefined;
    else if (!/^[1-9]\d*$/u.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
      return { ok: false, error: "用户 ID 必须是正整数" };
    } else
      userId = trimmed;
  }
  return {
    ok: true,
    config: {
      baseUrl,
      ...apiKey.value ? { apiKey: apiKey.value } : {},
      ...accessToken.value ? { accessToken: accessToken.value } : {},
      ...userId ? { userId } : {}
    }
  };
};
var readBody = (req) => new Promise((resolve) => {
  let size = 0;
  const chunks = [];
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      chunks.length = 0;
      req.destroy();
      resolve(undefined);
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => resolve(size > MAX_REQUEST_BYTES ? undefined : Buffer.concat(chunks).toString("utf8")));
  req.on("error", () => resolve(undefined));
});
var send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};
var parseQuotaRequest = (body) => {
  if (!isRecord2(body) || body.v !== 1 || body.method !== "usage.read")
    return false;
  if (typeof body.requestId !== "string" || !body.requestId || typeof body.provider !== "string" || !body.provider)
    return false;
  return isRecord2(body.input) && isRecord2(body.input.credentials);
};
var quotaAnswer = (result) => ({ ok: true, data: result });
var server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${serviceToken}`) {
    send(res, 401, { error: "unauthorized" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/config") {
    resolvedConfig().then((config) => send(res, 200, publicConfig(config))).catch(() => send(res, 200, publicConfig(readConfig())));
    return;
  }
  if ((req.method === "PUT" || req.method === "POST") && url.pathname === "/config") {
    readBody(req).then((raw) => {
      if (raw === undefined) {
        send(res, 413, { error: "请求过大" });
        return;
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        send(res, 400, { error: "请求格式无效" });
        return;
      }
      const updated = updateConfig(body);
      if (!updated.ok) {
        send(res, 400, { error: updated.error });
        return;
      }
      writeConfig(updated.config);
      resolvedConfigCache = null;
      resolvedConfig(true).then((config) => send(res, 200, publicConfig(config))).catch(() => send(res, 200, publicConfig(updated.config)));
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/test") {
    resolvedConfig().then((config) => fetchCctqUsage(config, { dataDir })).then((result) => send(res, 200, result)).catch(() => send(res, 200, { ok: false, configured: true, error: "查询 CCTQ 失败，请稍后重试", usage: null }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/quota") {
    readBody(req).then(async (raw) => {
      if (raw === undefined) {
        send(res, 413, { error: "请求过大" });
        return;
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        send(res, 400, { error: "not JSON" });
        return;
      }
      if (!parseQuotaRequest(body)) {
        send(res, 400, { error: "not a usage call this service understands" });
        return;
      }
      try {
        send(res, 200, quotaAnswer(await fetchCctqUsage(await resolvedConfig(), { dataDir })));
      } catch {
        send(res, 200, { ok: false, error: { message: "查询 CCTQ 失败，请稍后重试" } });
      }
    });
    return;
  }
  send(res, 404, { error: "not-found" });
});
server.listen(port, "127.0.0.1");
