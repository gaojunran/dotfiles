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
var DEFAULT_BASE_URL = "https://openapi.token.woa.com";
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
var resolveCodebuddyConfig = async (saved) => {
  const taiTokenFromEnv = process.env.TAI_TOKEN?.trim() || null;
  const taiTokenFromFnox = taiTokenFromEnv ? null : await readFnoxSecret("TAI_TOKEN");
  const taiToken = taiTokenFromEnv ?? taiTokenFromFnox ?? saved.taiToken;
  const taiTokenSource = taiTokenFromEnv ? "environment" : taiTokenFromFnox ? "fnox" : saved.taiToken ? "config" : undefined;
  return {
    ...taiToken ? { taiToken } : {},
    ...taiTokenSource ? { taiTokenSource } : {}
  };
};
var FETCH_TIMEOUT_MS = 12000;
var MAX_BODY_BYTES = 1e6;
var CACHE_TTL_MS = 5 * 60000;
var STALE_ON_RATE_LIMIT_MS = 30 * 60000;
var ERROR_MAX = 2000;
var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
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
var numberValue = (value) => {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim())
    return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};
var clampPercent = (value) => Math.min(100, Math.max(0, value));
var formatCurrency = (value) => {
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  if (absolute !== 0 && absolute < 0.005) {
    const amount = absolute < 0.000000000001 ? absolute.toExponential(2) : new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 3, maximumFractionDigits: 12 }).format(absolute);
    return `${sign}¥${amount}`;
  }
  const amount = new Intl.NumberFormat("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(absolute);
  return `${sign}¥${amount}`;
};
var baseUrl = () => (process.env.TOKEN_WOA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/u, "");

class TaiRequestError extends Error {
  status;
  code;
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
var requestData = async (path, token) => {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES)
    throw new TaiRequestError("token.woa.com 响应过大", response.status);
  if (response.status === 401 || response.status === 403) {
    throw new TaiRequestError("TAI_TOKEN 无效或已过期，请在扩展面板检查 token.woa.com 的 TAI_TOKEN", response.status);
  }
  if (response.status === 429) {
    throw new TaiRequestError("token.woa.com 请求过于频繁（HTTP 429），请稍后重试", response.status);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new TaiRequestError(`token.woa.com 返回 HTTP ${response.status}`, response.status);
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    throw new TaiRequestError("token.woa.com 返回的不是 JSON", response.status);
  }
  if (!isRecord(root))
    throw new TaiRequestError("token.woa.com 响应格式无效", response.status);
  if (root.code !== undefined && root.code !== 0) {
    const code = numberValue(root.code);
    const message = typeof root.message === "string" && root.message.trim() ? root.message.trim().slice(0, 200) : "请求失败";
    throw new TaiRequestError(`token.woa.com 返回错误：${message}${code !== null ? `（code ${code}）` : ""}`, response.status, code ?? undefined);
  }
  if (!isRecord(root.data))
    throw new TaiRequestError("token.woa.com 响应缺少 data", response.status);
  return root.data;
};
var cache = null;
var clearCodebuddyCache = () => {
  cache = null;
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
var dailyWindow = (dailyUsed, totalQuota) => {
  if (dailyUsed === null)
    return {};
  const usedPercent = totalQuota !== null && totalQuota > 0 ? clampPercent(dailyUsed / totalQuota * 100) : null;
  return {
    daily: {
      usedPercent,
      windowSeconds: 86400,
      resetAt: null,
      valueLabel: `今日已用 ${formatCurrency(dailyUsed)}${formatDailyPercent(usedPercent)}`
    }
  };
};
var resultFromData = (quotaData, usageData, dataDir, now) => {
  const rawQuota = quotaData.quota;
  const rawCost = usageData.cost;
  const cost = numberValue(rawCost);
  if (cost === null)
    return failure("token.woa.com 的 usage/total 没有有效的 cost");
  if (rawQuota === "-" || rawQuota === "—") {
    const dailyUsed = trackDailyUsed(dataDir, cost, now);
    return {
      ok: true,
      configured: true,
      usage: {
        windows: {
          ...dailyWindow(dailyUsed, null),
          monthly: {
            usedPercent: null,
            windowSeconds: null,
            resetAt: null,
            valueLabel: `已用 ${formatCurrency(cost)} / 总额 —`
          }
        }
      }
    };
  }
  const quota = numberValue(rawQuota);
  if (quota === null || quota < 0)
    return failure("token.woa.com 的 quota/total 没有有效的 quota");
  const dailyUsed = trackDailyUsed(dataDir, cost, now);
  const usedPercent = quota > 0 ? clampPercent(cost / quota * 100) : null;
  const percentLabel = usedPercent === null ? "" : ` · ${Math.round(usedPercent)}%`;
  return {
    ok: true,
    configured: true,
    usage: {
      windows: {
        ...dailyWindow(dailyUsed, quota),
        monthly: {
          usedPercent,
          windowSeconds: null,
          resetAt: null,
          valueLabel: `已用 ${formatCurrency(cost)} / ${formatCurrency(quota)}${percentLabel}`
        }
      }
    }
  };
};
var fetchCodebuddyUsage = async (config, options = {}) => {
  const token = config.taiToken?.trim();
  if (!token) {
    return failure("尚未配置 CodeBuddy，请打开 CodeBuddy Usage 扩展面板填写 token.woa.com 的 TAI_TOKEN");
  }
  const now = options.now ?? new Date;
  const nowMs = now.getTime();
  if (cache && cache.token === token && nowMs - cache.at < CACHE_TTL_MS) {
    return cache.result;
  }
  try {
    const [quotaData, usageData] = await Promise.all([
      requestData("/api/v1/quota/total", token),
      requestData("/api/v1/usage/total", token)
    ]);
    const result = resultFromData(quotaData, usageData, options.dataDir, now);
    if (result.ok)
      cache = { token, at: nowMs, result };
    return result;
  } catch (error) {
    const requestError = error instanceof TaiRequestError ? error : null;
    if (requestError && cache && cache.token === token && nowMs - cache.at < STALE_ON_RATE_LIMIT_MS) {
      if (requestError.status === 429 || requestError.code === 100006) {
        return cache.result;
      }
    }
    if (requestError)
      return failure(requestError.message);
    return failure(`无法连接 token.woa.com：${errorText(error)}`);
  }
};

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !serviceToken) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}
var dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR ?? path2.join(os.homedir(), ".config", "openchamber", "guest-data", "codebuddy-usage");
var configFile = path2.join(dataDir, "config.json");
var MAX_REQUEST_BYTES = 16000;
var MAX_SECRET_LENGTH = 4096;
var isRecord2 = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var readConfig = () => {
  let raw;
  try {
    raw = fs2.readFileSync(configFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT")
      return {};
    console.warn("[codebuddy-usage] could not read config.json");
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord2(parsed))
      return {};
    const taiToken = typeof parsed.taiToken === "string" && parsed.taiToken.trim() ? parsed.taiToken.trim() : undefined;
    return taiToken ? { taiToken } : {};
  } catch {
    console.warn("[codebuddy-usage] config.json is not valid JSON");
    return {};
  }
};
var resolvedConfigCache = null;
var resolvedConfig = async (force = false) => {
  if (!force && resolvedConfigCache && Date.now() - resolvedConfigCache.at < 60000) {
    return resolvedConfigCache.config;
  }
  const config = await resolveCodebuddyConfig(readConfig());
  resolvedConfigCache = { at: Date.now(), config };
  return config;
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
  hasTaiToken: Boolean(config.taiToken),
  taiTokenSource: config.taiTokenSource ?? null
});
var updateConfig = (body) => {
  if (!isRecord2(body))
    return { ok: false, error: "请求格式无效" };
  const current = readConfig();
  let taiToken = current.taiToken;
  if (body.taiToken !== undefined && body.taiToken !== "") {
    if (body.taiToken === null) {
      taiToken = undefined;
    } else if (typeof body.taiToken !== "string") {
      return { ok: false, error: "TAI_TOKEN 格式无效" };
    } else {
      const trimmed = body.taiToken.trim();
      if (trimmed) {
        if (trimmed.length > MAX_SECRET_LENGTH)
          return { ok: false, error: "TAI_TOKEN 过长" };
        if (/[\u0000-\u001f\u007f\s]/u.test(trimmed))
          return { ok: false, error: "TAI_TOKEN 不能包含空白或控制字符" };
        taiToken = trimmed;
      }
    }
  }
  return { ok: true, config: taiToken ? { taiToken } : {} };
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
      clearCodebuddyCache();
      resolvedConfigCache = null;
      resolvedConfig(true).then((config) => send(res, 200, publicConfig(config))).catch(() => send(res, 200, publicConfig(updated.config)));
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/test") {
    resolvedConfig().then((config) => fetchCodebuddyUsage(config, { dataDir })).then((result) => send(res, 200, result)).catch(() => send(res, 200, { ok: false, configured: true, error: "查询 CodeBuddy 额度失败，请稍后重试", usage: null }));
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
        send(res, 200, quotaAnswer(await fetchCodebuddyUsage(await resolvedConfig(), { dataDir })));
      } catch {
        send(res, 200, { ok: false, error: { message: "查询 CodeBuddy 额度失败，请稍后重试" } });
      }
    });
    return;
  }
  send(res, 404, { error: "not-found" });
});
server.listen(port, "127.0.0.1");
