import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_BASE_URL, fetchCctqUsage, normalizeBaseUrl, resolveCctqConfig, type CctqConfig, type QuotaUsageData, type ResolvedCctqConfig } from './quota.ts';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !serviceToken) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR
  ?? path.join(os.homedir(), '.config', 'openchamber', 'guest-data', 'cctq-usage');
const configFile = path.join(dataDir, 'config.json');
const MAX_REQUEST_BYTES = 32_000;
const MAX_SECRET_LENGTH = 4096;

const defaultConfig = (): CctqConfig => ({ baseUrl: DEFAULT_BASE_URL });

let resolvedConfigCache: { at: number; config: ResolvedCctqConfig } | null = null;

const resolvedConfig = async (force = false): Promise<ResolvedCctqConfig> => {
  if (!force && resolvedConfigCache && Date.now() - resolvedConfigCache.at < 60_000) {
    return resolvedConfigCache.config;
  }
  const config = await resolveCctqConfig(readConfig());
  resolvedConfigCache = { at: Date.now(), config };
  return config;
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const readConfig = (): CctqConfig => {
  let raw: string;
  try {
    raw = fs.readFileSync(configFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultConfig();
    console.warn('[cctq-usage] could not read config.json');
    return defaultConfig();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return defaultConfig();
    const baseUrl = normalizeBaseUrl(parsed.baseUrl) ?? DEFAULT_BASE_URL;
    const apiKey = typeof parsed.apiKey === 'string' && parsed.apiKey.trim() ? parsed.apiKey.trim() : undefined;
    const accessToken = typeof parsed.accessToken === 'string' && parsed.accessToken.trim() ? parsed.accessToken.trim() : undefined;
    const userId = typeof parsed.userId === 'string' && /^[1-9]\d*$/u.test(parsed.userId.trim()) ? parsed.userId.trim() : undefined;
    return { baseUrl, ...(apiKey ? { apiKey } : {}), ...(accessToken ? { accessToken } : {}), ...(userId ? { userId } : {}) };
  } catch {
    console.warn('[cctq-usage] config.json is not valid JSON');
    return defaultConfig();
  }
};

const writeConfig = (config: CctqConfig): void => {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const temporary = path.join(dataDir, `.config-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, configFile);
    fs.chmodSync(configFile, 0o600);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // temporary file was renamed or never created
    }
  }
};

const publicConfig = (config: ResolvedCctqConfig) => ({
  baseUrl: config.baseUrl,
  hasApiKey: Boolean(config.apiKey),
  hasAccessToken: Boolean(config.accessToken),
  apiKeySource: config.apiKeySource ?? null,
  accessTokenSource: config.accessTokenSource ?? null,
  userId: config.userId ?? '',
});

const cleanSecret = (value: unknown, current?: string): { ok: true; value?: string } | { ok: false; error: string } => {
  if (value === undefined || value === '') return { ok: true, value: current };
  if (value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, error: '密钥格式无效' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: current };
  if (trimmed.length > MAX_SECRET_LENGTH) return { ok: false, error: '密钥过长' };
  if (/[\u0000-\u001f\u007f\s]/u.test(trimmed)) return { ok: false, error: '密钥不能包含空白或控制字符' };
  return { ok: true, value: trimmed };
};

const updateConfig = (body: unknown): { ok: true; config: CctqConfig } | { ok: false; error: string } => {
  if (!isRecord(body)) return { ok: false, error: '请求格式无效' };
  const current = readConfig();

  let baseUrl = current.baseUrl;
  if (body.baseUrl !== undefined) {
    if (typeof body.baseUrl !== 'string') return { ok: false, error: '站点地址格式无效' };
    const normalized = normalizeBaseUrl(body.baseUrl || DEFAULT_BASE_URL);
    if (!normalized) return { ok: false, error: '请填写有效的 HTTPS 站点根地址，例如 https://www.cctq.ai' };
    baseUrl = normalized;
  }

  const apiKey = cleanSecret(body.apiKey, current.apiKey);
  if (!apiKey.ok) return { ok: false, error: apiKey.error };
  const accessToken = cleanSecret(body.accessToken, current.accessToken);
  if (!accessToken.ok) return { ok: false, error: accessToken.error };

  let userId = current.userId;
  if (body.userId !== undefined) {
    if (typeof body.userId !== 'string') return { ok: false, error: '用户 ID 必须是正整数' };
    const trimmed = body.userId.trim();
    if (!trimmed) userId = undefined;
    else if (!/^[1-9]\d*$/u.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
      return { ok: false, error: '用户 ID 必须是正整数' };
    } else userId = trimmed;
  }

  return {
    ok: true,
    config: {
      baseUrl,
      ...(apiKey.value ? { apiKey: apiKey.value } : {}),
      ...(accessToken.value ? { accessToken: accessToken.value } : {}),
      ...(userId ? { userId } : {}),
    },
  };
};

const readBody = (req: http.IncomingMessage): Promise<string | undefined> => new Promise((resolve) => {
  let size = 0;
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      chunks.length = 0;
      req.destroy();
      resolve(undefined);
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(size > MAX_REQUEST_BYTES ? undefined : Buffer.concat(chunks).toString('utf8')));
  req.on('error', () => resolve(undefined));
});

const send = (res: http.ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const parseQuotaRequest = (body: unknown): boolean => {
  if (!isRecord(body) || body.v !== 1 || body.method !== 'usage.read') return false;
  if (typeof body.requestId !== 'string' || !body.requestId || typeof body.provider !== 'string' || !body.provider) return false;
  return isRecord(body.input) && isRecord(body.input.credentials);
};

const quotaAnswer = (result: QuotaUsageData): { ok: true; data: QuotaUsageData } => ({ ok: true, data: result });

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${serviceToken}`) {
    send(res, 401, { error: 'unauthorized' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/health') {
    send(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/config') {
    void resolvedConfig()
      .then((config) => send(res, 200, publicConfig(config)))
      .catch(() => send(res, 200, publicConfig(readConfig())));
    return;
  }

  if ((req.method === 'PUT' || req.method === 'POST') && url.pathname === '/config') {
    void readBody(req).then((raw) => {
      if (raw === undefined) {
        send(res, 413, { error: '请求过大' });
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        send(res, 400, { error: '请求格式无效' });
        return;
      }
      const updated = updateConfig(body);
      if (!updated.ok) {
        send(res, 400, { error: updated.error });
        return;
      }
      writeConfig(updated.config);
      resolvedConfigCache = null;
      void resolvedConfig(true)
        .then((config) => send(res, 200, publicConfig(config)))
        .catch(() => send(res, 200, publicConfig(updated.config)));
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/test') {
    void resolvedConfig()
      .then((config) => fetchCctqUsage(config, { dataDir }))
      .then((result) => send(res, 200, result))
      .catch(() => send(res, 200, { ok: false, configured: true, error: '查询 CCTQ 失败，请稍后重试', usage: null }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/quota') {
    void readBody(req).then(async (raw) => {
      if (raw === undefined) {
        send(res, 413, { error: '请求过大' });
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        send(res, 400, { error: 'not JSON' });
        return;
      }
      if (!parseQuotaRequest(body)) {
        send(res, 400, { error: 'not a usage call this service understands' });
        return;
      }
      try {
        send(res, 200, quotaAnswer(await fetchCctqUsage(await resolvedConfig(), { dataDir })));
      } catch {
        send(res, 200, { ok: false, error: { message: '查询 CCTQ 失败，请稍后重试' } });
      }
    });
    return;
  }

  send(res, 404, { error: 'not-found' });
});

server.listen(port, '127.0.0.1');
