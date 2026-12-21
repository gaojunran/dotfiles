import { execFile } from 'node:child_process';
import { trackDailyUsed } from './daily.ts';

export type CodebuddyConfig = {
  taiToken?: string;
};

export type CredentialSource = 'environment' | 'fnox' | 'config';

export type ResolvedCodebuddyConfig = CodebuddyConfig & {
  taiTokenSource?: CredentialSource;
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

export const PROVIDER_ID = 'ext-codebuddy-usage';
export const DEFAULT_BASE_URL = 'https://openapi.token.woa.com';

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

export const resolveCodebuddyConfig = async (saved: CodebuddyConfig): Promise<ResolvedCodebuddyConfig> => {
  const taiTokenFromEnv = process.env.TAI_TOKEN?.trim() || null;
  const taiTokenFromFnox = taiTokenFromEnv ? null : await readFnoxSecret('TAI_TOKEN');
  const taiToken = taiTokenFromEnv ?? taiTokenFromFnox ?? saved.taiToken;
  const taiTokenSource: CredentialSource | undefined = taiTokenFromEnv
    ? 'environment'
    : taiTokenFromFnox
      ? 'fnox'
      : saved.taiToken
        ? 'config'
        : undefined;
  return {
    ...(taiToken ? { taiToken } : {}),
    ...(taiTokenSource ? { taiTokenSource } : {}),
  };
};

const FETCH_TIMEOUT_MS = 12_000;
const MAX_BODY_BYTES = 1_000_000;
const CACHE_TTL_MS = 5 * 60_000;
const STALE_ON_RATE_LIMIT_MS = 30 * 60_000;
const ERROR_MAX = 2_000;

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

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

const numberValue = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};

const clampPercent = (value: number): number => Math.min(100, Math.max(0, value));

const formatCurrency = (value: number): string => {
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  if (absolute !== 0 && absolute < 0.005) {
    const amount = absolute < 1e-12
      ? absolute.toExponential(2)
      : new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 3, maximumFractionDigits: 12 }).format(absolute);
    return `${sign}¥${amount}`;
  }
  const amount = new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(absolute);
  return `${sign}¥${amount}`;
};

const baseUrl = (): string => (process.env.TOKEN_WOA_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/u, '');

class TaiRequestError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: number) {
    super(message);
  }
}

const requestData = async (path: string, token: string): Promise<JsonRecord> => {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) throw new TaiRequestError('token.woa.com 响应过大', response.status);
  if (response.status === 401 || response.status === 403) {
    throw new TaiRequestError('TAI_TOKEN 无效或已过期，请在扩展面板检查 token.woa.com 的 TAI_TOKEN', response.status);
  }
  if (response.status === 429) {
    throw new TaiRequestError('token.woa.com 请求过于频繁（HTTP 429），请稍后重试', response.status);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new TaiRequestError(`token.woa.com 返回 HTTP ${response.status}`, response.status);
  }
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new TaiRequestError('token.woa.com 返回的不是 JSON', response.status);
  }
  if (!isRecord(root)) throw new TaiRequestError('token.woa.com 响应格式无效', response.status);
  if (root.code !== undefined && root.code !== 0) {
    const code = numberValue(root.code);
    const message = typeof root.message === 'string' && root.message.trim() ? root.message.trim().slice(0, 200) : '请求失败';
    throw new TaiRequestError(
      `token.woa.com 返回错误：${message}${code !== null ? `（code ${code}）` : ''}`,
      response.status,
      code ?? undefined,
    );
  }
  if (!isRecord(root.data)) throw new TaiRequestError('token.woa.com 响应缺少 data', response.status);
  return root.data;
};

let cache: { token: string; at: number; result: QuotaUsageData } | null = null;

export const clearCodebuddyCache = (): void => {
  cache = null;
};

const formatDailyPercent = (percent: number | null): string => {
  if (percent === null) return '';
  if (percent <= 0) return ' · 0%';
  if (percent < 0.01) return ' · <0.01%';
  const value = percent >= 10 ? Math.round(percent) : Number(percent.toFixed(2));
  return ` · ${value}%`;
};

const dailyWindow = (dailyUsed: number | null, totalQuota: number | null): Record<string, QuotaWindow> => {
  if (dailyUsed === null) return {};
  const usedPercent = totalQuota !== null && totalQuota > 0
    ? clampPercent((dailyUsed / totalQuota) * 100)
    : null;
  return {
    daily: {
      usedPercent,
      windowSeconds: 86_400,
      resetAt: null,
      valueLabel: `今日已用 ${formatCurrency(dailyUsed)}${formatDailyPercent(usedPercent)}`,
    },
  };
};

const resultFromData = (
  quotaData: JsonRecord,
  usageData: JsonRecord,
  dataDir: string | undefined,
  now: Date,
): QuotaUsageData => {
  const rawQuota = quotaData.quota;
  const rawCost = usageData.cost;
  const cost = numberValue(rawCost);
  if (cost === null) return failure('token.woa.com 的 usage/total 没有有效的 cost');

  if (rawQuota === '-' || rawQuota === '—') {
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
            valueLabel: `已用 ${formatCurrency(cost)} / 总额 —`,
          },
        },
      },
    };
  }

  const quota = numberValue(rawQuota);
  if (quota === null || quota < 0) return failure('token.woa.com 的 quota/total 没有有效的 quota');

  const dailyUsed = trackDailyUsed(dataDir, cost, now);
  const usedPercent = quota > 0 ? clampPercent((cost / quota) * 100) : null;
  const percentLabel = usedPercent === null ? '' : ` · ${Math.round(usedPercent)}%`;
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
          valueLabel: `已用 ${formatCurrency(cost)} / ${formatCurrency(quota)}${percentLabel}`,
        },
      },
    },
  };
};

export type FetchCodebuddyOptions = {
  dataDir?: string;
  now?: Date;
};

export const fetchCodebuddyUsage = async (config: CodebuddyConfig, options: FetchCodebuddyOptions = {}): Promise<QuotaUsageData> => {
  const token = config.taiToken?.trim();
  if (!token) {
    return failure('尚未配置 CodeBuddy，请打开 CodeBuddy Usage 扩展面板填写 token.woa.com 的 TAI_TOKEN');
  }

  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  if (cache && cache.token === token && nowMs - cache.at < CACHE_TTL_MS) {
    return cache.result;
  }

  try {
    const [quotaData, usageData] = await Promise.all([
      requestData('/api/v1/quota/total', token),
      requestData('/api/v1/usage/total', token),
    ]);
    const result = resultFromData(quotaData, usageData, options.dataDir, now);
    if (result.ok) cache = { token, at: nowMs, result };
    return result;
  } catch (error) {
    const requestError = error instanceof TaiRequestError ? error : null;
    if (requestError && cache && cache.token === token && nowMs - cache.at < STALE_ON_RATE_LIMIT_MS) {
      if (requestError.status === 429 || requestError.code === 100006) {
        return cache.result;
      }
    }
    if (requestError) return failure(requestError.message);
    return failure(`无法连接 token.woa.com：${errorText(error)}`);
  }
};
