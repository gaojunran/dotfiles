import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { clearCodebuddyCache, fetchCodebuddyUsage, resolveCodebuddyConfig, type CodebuddyConfig, type QuotaUsageData, type ResolvedCodebuddyConfig } from './quota.ts';

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
if (!port || !serviceToken) {
  console.error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  process.exit(1);
}

const dataDir = process.env.OPENCHAMBER_SERVICE_DATA_DIR
  ?? path.join(os.homedir(), '.config', 'openchamber', 'guest-data', 'codebuddy-usage');
const configFile = path.join(dataDir, 'config.json');
const MAX_REQUEST_BYTES = 16_000;
const MAX_SECRET_LENGTH = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

const readConfig = (): CodebuddyConfig => {
  let raw: string;
  try {
    raw = fs.readFileSync(configFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    console.warn('[codebuddy-usage] could not read config.json');
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};
    const taiToken = typeof parsed.taiToken === 'string' && parsed.taiToken.trim() ? parsed.taiToken.trim() : undefined;
    return taiToken ? { taiToken } : {};
  } catch {
    console.warn('[codebuddy-usage] config.json is not valid JSON');
    return {};
  }
};

let resolvedConfigCache: { at: number; config: ResolvedCodebuddyConfig } | null = null;

const resolvedConfig = async (force = false): Promise<ResolvedCodebuddyConfig> => {
  if (!force && resolvedConfigCache && Date.now() - resolvedConfigCache.at < 60_000) {
    return resolvedConfigCache.config;
  }
  const config = await resolveCodebuddyConfig(readConfig());
  resolvedConfigCache = { at: Date.now(), config };
  return config;
};

const writeConfig = (config: CodebuddyConfig): void => {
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

const publicConfig = (config: ResolvedCodebuddyConfig) => ({
  hasTaiToken: Boolean(config.taiToken),
  taiTokenSource: config.taiTokenSource ?? null,
});

const updateConfig = (body: unknown): { ok: true; config: CodebuddyConfig } | { ok: false; error: string } => {
  if (!isRecord(body)) return { ok: false, error: '请求格式无效' };
  const current = readConfig();
  let taiToken = current.taiToken;
  if (body.taiToken !== undefined && body.taiToken !== '') {
    if (body.taiToken === null) {
      taiToken = undefined;
    } else if (typeof body.taiToken !== 'string') {
      return { ok: false, error: 'TAI_TOKEN 格式无效' };
    } else {
      const trimmed = body.taiToken.trim();
      if (trimmed) {
        if (trimmed.length > MAX_SECRET_LENGTH) return { ok: false, error: 'TAI_TOKEN 过长' };
        if (/[\u0000-\u001f\u007f\s]/u.test(trimmed)) return { ok: false, error: 'TAI_TOKEN 不能包含空白或控制字符' };
        taiToken = trimmed;
      }
    }
  }
  return { ok: true, config: taiToken ? { taiToken } : {} };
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
      clearCodebuddyCache();
      resolvedConfigCache = null;
      void resolvedConfig(true)
        .then((config) => send(res, 200, publicConfig(config)))
        .catch(() => send(res, 200, publicConfig(updated.config)));
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/test') {
    void resolvedConfig()
      .then((config) => fetchCodebuddyUsage(config, { dataDir }))
      .then((result) => send(res, 200, result))
      .catch(() => send(res, 200, { ok: false, configured: true, error: '查询 CodeBuddy 额度失败，请稍后重试', usage: null }));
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
        send(res, 200, quotaAnswer(await fetchCodebuddyUsage(await resolvedConfig(), { dataDir })));
      } catch {
        send(res, 200, { ok: false, error: { message: '查询 CodeBuddy 额度失败，请稍后重试' } });
      }
    });
    return;
  }

  send(res, 404, { error: 'not-found' });
});

server.listen(port, '127.0.0.1');
