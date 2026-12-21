import { execFile } from 'node:child_process';
import { trackDailyUsed } from './daily.ts';

export type CctqConfig = {
  baseUrl: string;
  apiKey?: string;
  accessToken?: string;
  userId?: string;
};

export type CredentialSource = 'environment' | 'fnox' | 'config';

export type ResolvedCctqConfig = CctqConfig & {
  apiKeySource?: CredentialSource;
  accessTokenSource?: CredentialSource;
};

export type QuotaWindow = {
  usedPercent: number | null;
  windowSeconds?: number | null;
  resetAt?: number | null;
  valueLabel?: string | null;
};

export type QuotaUsageData = {
  ok: boolean;
  configured: boolean;
  error?: string;
  planLabel?: string | null;
  usage: { windows: Record<string, QuotaWindow> } | null;
};

export const DEFAULT_BASE_URL = 'https://www.cctq.ai';
export const PROVIDER_ID = 'ext-cctq-usage';

const readFnoxValue = (name: string, profile?: string): Promise<string | null> => new Promise((resolve) => {
  const args = profile ? ['get', '-P', profile, name] : ['get', name];
  execFile('fnox', args, {
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    env: process.env,
  }, (error, stdout) => {
    if (error) {
      resolve(null);
      return;
    }
    const value = String(stdout).trim();
    resolve(value || null);
  });
});

const readFnoxSecret = async (name: string): Promise<string | null> => {
  const profile = process.env.FNOX_PROFILE?.trim();
  return readFnoxValue(name, profile || undefined);
};

const readEnvSecret = (names: string[]): string | null => {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return null;
};

export const resolveCctqConfig = async (saved: CctqConfig): Promise<ResolvedCctqConfig> => {
  const apiKeyFromEnv = readEnvSecret(['CCTQ_API_KEY']);
  const apiKeyFromFnox = apiKeyFromEnv ? null : await readFnoxSecret('CCTQ_API_KEY');
  const apiKey = apiKeyFromEnv ?? apiKeyFromFnox ?? saved.apiKey;
  const apiKeySource: CredentialSource | undefined = apiKeyFromEnv
    ? 'environment'
    : apiKeyFromFnox
      ? 'fnox'
      : saved.apiKey
        ? 'config'
        : undefined;

  const accessTokenFromEnv = readEnvSecret(['CCTQ_ACCESS_TOKEN', 'CCTQ_ACCESS_KEY']);
  const accessTokenFromFnox = accessTokenFromEnv ? null : await readFnoxSecret('CCTQ_ACCESS_TOKEN') ?? await readFnoxSecret('CCTQ_ACCESS_KEY');
  const accessToken = accessTokenFromEnv ?? accessTokenFromFnox ?? saved.accessToken;
  const accessTokenSource: CredentialSource | undefined = accessTokenFromEnv
    ? 'environment'
    : accessTokenFromFnox
      ? 'fnox'
      : saved.accessToken
        ? 'config'
        : undefined;

  return {
    baseUrl: saved.baseUrl || DEFAULT_BASE_URL,
    ...(apiKey ? { apiKey } : {}),
    ...(accessToken ? { accessToken } : {}),
    ...(saved.userId ? { userId: saved.userId } : {}),
    ...(apiKeySource ? { apiKeySource } : {}),
    ...(accessTokenSource ? { accessTokenSource } : {}),
  };
};

const FETCH_TIMEOUT_MS = 12_000;
const MAX_BODY_BYTES = 1_000_000;
const STATUS_CACHE_MS = 10 * 60_000;
const ERROR_MAX = 2_000;

type JsonRecord = Record<string, unknown>;

type StatusConfig = {
  quota_per_unit?: unknown;
  quota_display_type?: unknown;
  usd_exchange_rate?: unknown;
  custom_currency_symbol?: unknown;
  custom_currency_exchange_rate?: unknown;
  display_in_currency?: unknown;
};

type BalanceNumbers = {
  available: number;
  used: number | null;
};

type TokenResult =
  | { ok: true; balance: BalanceNumbers }
  | { ok: false; error: string };

const isRecord = (value: unknown): value is JsonRecord => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const isPrivateHost = (hostname: string): boolean => (
  hostname === 'localhost'
  || hostname.endsWith('.localhost')
  || hostname.endsWith('.local')
  || /^127(?:\.\d{1,3}){3}$/u.test(hostname)
  || /^10(?:\.\d{1,3}){3}$/u.test(hostname)
  || /^192\.168(?:\.\d{1,3}){2}$/u.test(hostname)
  || /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/u.test(hostname)
  || hostname === '::1'
  || hostname === '[::1]'
);

export const normalizeBaseUrl = (input: unknown): string | null => {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > 2048) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) return null;
  let basePath = url.pathname.replace(/\/+$/u, '');
  if (basePath.endsWith('/v1')) basePath = basePath.slice(0, -3);
  basePath = basePath.replace(/\/+$/u, '');
  return `${url.origin}${basePath}`;
};

const numberValue = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};

const positiveFinite = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value) && value > 0
);

const clampPercent = (value: number): number => Math.min(100, Math.max(0, value));

const errorText = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, ERROR_MAX);
};

const failure = (error: string): QuotaUsageData => ({
  ok: false,
  configured: true,
  error: error.slice(0, ERROR_MAX),
  usage: null,
});

const formatNumber = (value: number): string => new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
}).format(value);

const formatCurrency = (value: number, symbol: string): string => {
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  if (absolute !== 0 && absolute < 0.005) {
    const amount = absolute < 1e-12
      ? absolute.toExponential(2)
      : new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 3, maximumFractionDigits: 12 }).format(absolute);
    return `${sign}${symbol}${amount}`;
  }
  const amount = new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(absolute);
  return `${sign}${symbol}${amount}`;
};

const rawQuotaLabel = (quota: number): string => `${formatNumber(quota)} quota`;

const formatQuota = (quota: number, status: StatusConfig | null): string => {
  if (!status) return rawQuotaLabel(quota);
  let type = status.quota_display_type;
  if (typeof type !== 'string' || !type.trim()) {
    if (typeof status.display_in_currency !== 'boolean') return rawQuotaLabel(quota);
    type = status.display_in_currency ? 'USD' : 'TOKENS';
  }
  const displayType = type.trim().toUpperCase();
  if (displayType === 'TOKENS') return `${formatNumber(quota)} tokens`;
  if (displayType !== 'USD' && displayType !== 'CNY' && displayType !== 'CUSTOM') return rawQuotaLabel(quota);
  const perUnit = status.quota_per_unit;
  if (!positiveFinite(perUnit)) return rawQuotaLabel(quota);
  if (displayType === 'USD') {
    const amount = quota / perUnit;
    return formatCurrency(amount, '$');
  }
  if (displayType === 'CNY') {
    const rate = positiveFinite(status.usd_exchange_rate) ? status.usd_exchange_rate : 1;
    return formatCurrency((quota / perUnit) * rate, '¥');
  }
  const symbol = typeof status.custom_currency_symbol === 'string' ? status.custom_currency_symbol.trim() : '';
  if (!symbol || symbol.length > 12 || /[<>]/u.test(symbol) || /[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(symbol)) {
    return rawQuotaLabel(quota);
  }
  if (!positiveFinite(status.custom_currency_exchange_rate)) return rawQuotaLabel(quota);
  return formatCurrency((quota / perUnit) * status.custom_currency_exchange_rate, symbol);
};

const envelopeOk = (root: JsonRecord): boolean => {
  if (root.success === false) return false;
  if (root.success === true) return true;
  if (root.code === true) return true;
  if (root.code === false) return false;
  if (typeof root.code === 'number') return root.code === 0 || root.code === 200;
  return root.data !== undefined;
};

const readEnvelope = (text: string): { ok: true; data: unknown } | { ok: false; error: string } => {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { ok: false, error: '返回的不是 JSON' };
  }
  if (!isRecord(root)) return { ok: false, error: '响应格式无效' };
  if (!envelopeOk(root)) {
    const message = typeof root.message === 'string' && root.message.trim() ? root.message.trim().slice(0, 200) : '请求被站点拒绝';
    return { ok: false, error: message };
  }
  return { ok: true, data: root.data !== undefined ? root.data : root };
};

const requestJson = async (url: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> => {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) throw new Error('站点响应过大');
  return { status: response.status, text };
};

let statusCache: { baseUrl: string; at: number; config: StatusConfig | null } | null = null;

const readStatus = async (baseUrl: string): Promise<StatusConfig | null> => {
  const now = Date.now();
  if (statusCache && statusCache.baseUrl === baseUrl && now - statusCache.at < STATUS_CACHE_MS) {
    return statusCache.config;
  }
  let config: StatusConfig | null = null;
  try {
    const response = await requestJson(`${baseUrl}/api/status`);
    if (response.status >= 200 && response.status < 300) {
      const parsed = readEnvelope(response.text);
      if (parsed.ok && isRecord(parsed.data)) config = parsed.data;
    }
  } catch {
    config = null;
  }
  statusCache = { baseUrl, at: now, config };
  return config;
};

const fetchTokenUsage = async (baseUrl: string, apiKey: string): Promise<TokenResult> => {
  let response: { status: number; text: string };
  try {
    response = await requestJson(`${baseUrl}/api/usage/token/`, { Authorization: `Bearer ${apiKey}` });
    if (response.status === 404) {
      response = await requestJson(`${baseUrl}/api/usage/token`, { Authorization: `Bearer ${apiKey}` });
    }
  } catch (error) {
    return { ok: false, error: `无法连接 CCTQ：${errorText(error)}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: 'CCTQ API Key 无效或已过期，请在扩展面板检查密钥' };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, error: `CCTQ /api/usage/token/ 返回 HTTP ${response.status}` };
  }
  const parsed = readEnvelope(response.text);
  if (!parsed.ok) return { ok: false, error: `CCTQ 拒绝了查询：${parsed.error}` };
  if (!isRecord(parsed.data)) return { ok: false, error: 'CCTQ 返回的 token usage 格式无效' };
  const userQuota = parsed.data.user_quota;
  if (isRecord(userQuota)) {
    const available = numberValue(userQuota.total_available);
    const used = numberValue(userQuota.total_used);
    if (available !== null) return { ok: true, balance: { available, used } };
  }
  return {
    ok: false,
    error: '当前 API Key 没有返回 user_quota，请在 CCTQ 令牌设置开启“允许查询用户额度”，或在扩展面板填写账号 Access Token 和 New-Api-User',
  };
};

const fetchAccessTokenUsage = async (baseUrl: string, accessToken: string, userId?: string): Promise<TokenResult> => {
  let response: { status: number; text: string };
  try {
    const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
    if (userId) headers['New-Api-User'] = userId;
    response = await requestJson(`${baseUrl}/api/user/self`, headers);
  } catch (error) {
    return { ok: false, error: `无法连接 CCTQ：${errorText(error)}` };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: 'CCTQ Access Token 无效、已过期或缺少 New-Api-User，请在扩展面板检查' };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, error: `CCTQ /api/user/self 返回 HTTP ${response.status}` };
  }
  const parsed = readEnvelope(response.text);
  if (!parsed.ok) return { ok: false, error: `CCTQ 拒绝了账号查询：${parsed.error}` };
  if (!isRecord(parsed.data)) return { ok: false, error: 'CCTQ 返回的账号信息格式无效' };
  const available = numberValue(parsed.data.quota);
  if (available === null) return { ok: false, error: 'CCTQ 账号信息中没有 quota 字段' };
  const used = numberValue(parsed.data.used_quota);
  return { ok: true, balance: { available, used } };
};

const formatDailyPercent = (percent: number | null): string => {
  if (percent === null) return '';
  if (percent <= 0) return ' · 0%';
  if (percent < 0.01) return ' · <0.01%';
  const value = percent >= 10 ? Math.round(percent) : Number(percent.toFixed(2));
  return ` · ${value}%`;
};

const buildResult = (
  balance: BalanceNumbers,
  status: StatusConfig | null,
  dailyUsed: number | null,
): QuotaUsageData => {
  const total = balance.used === null ? null : balance.available + balance.used;
  const usedPercent = balance.used !== null && total !== null && total > 0
    ? clampPercent((balance.used / total) * 100)
    : null;
  const dailyPercent = dailyUsed !== null && total !== null && total > 0
    ? clampPercent((dailyUsed / total) * 100)
    : null;
  const valueLabel = formatQuota(balance.available, status);
  return {
    ok: true,
    configured: true,
    usage: {
      windows: {
        ...(dailyUsed !== null ? {
          daily: {
            usedPercent: dailyPercent,
            windowSeconds: 86_400,
            resetAt: null,
            valueLabel: `今日已用 ${formatQuota(dailyUsed, status)}${formatDailyPercent(dailyPercent)}`,
          },
        } : {}),
        credits_balance: {
          usedPercent,
          windowSeconds: null,
          resetAt: null,
          valueLabel,
        },
      },
    },
  };
};

export type FetchCctqOptions = {
  dataDir?: string;
  now?: Date;
};

export const fetchCctqUsage = async (config: CctqConfig, options: FetchCctqOptions = {}): Promise<QuotaUsageData> => {
  const baseUrl = normalizeBaseUrl(config.baseUrl || DEFAULT_BASE_URL);
  if (!baseUrl) return failure('CCTQ 站点地址无效，请在扩展面板填写 HTTPS 根地址');
  if (!config.apiKey && !config.accessToken) {
    return failure('尚未配置 CCTQ，请打开 CCTQ Usage 扩展面板填写 API Key 或账号 Access Token');
  }

  const statusPromise = readStatus(baseUrl);
  const now = options.now ?? new Date();
  let tokenError: string | null = null;

  if (config.apiKey) {
    const tokenResult = await fetchTokenUsage(baseUrl, config.apiKey);
    if (tokenResult.ok) {
      const dailyUsed = tokenResult.balance.used === null ? null : trackDailyUsed(options.dataDir, tokenResult.balance.used, now);
      return buildResult(tokenResult.balance, await statusPromise, dailyUsed);
    }
    tokenError = tokenResult.error;
    if (!config.accessToken) return failure(tokenResult.error);
  }

  if (config.accessToken) {
    const accessResult = await fetchAccessTokenUsage(baseUrl, config.accessToken, config.userId);
    if (accessResult.ok) {
      const dailyUsed = accessResult.balance.used === null ? null : trackDailyUsed(options.dataDir, accessResult.balance.used, now);
      return buildResult(accessResult.balance, await statusPromise, dailyUsed);
    }
    return failure(accessResult.error);
  }

  return failure(tokenError ?? '尚未配置 CCTQ');
};
