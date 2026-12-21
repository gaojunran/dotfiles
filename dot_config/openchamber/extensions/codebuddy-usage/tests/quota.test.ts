import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearCodebuddyCache, fetchCodebuddyUsage, resolveCodebuddyConfig } from '../service/quota.ts';

const servers: http.Server[] = [];
const previousBase = process.env.TOKEN_WOA_BASE_URL;

const startServer = (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> => new Promise((resolve, reject) => {
  const server = http.createServer(handler);
  servers.push(server);
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      reject(new Error('no address'));
      return;
    }
    resolve(`http://127.0.0.1:${address.port}`);
  });
});

afterEach(async () => {
  clearCodebuddyCache();
  if (previousBase === undefined) delete process.env.TOKEN_WOA_BASE_URL;
  else process.env.TOKEN_WOA_BASE_URL = previousBase;
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe('CodeBuddy usage', () => {
  test('shows used, total and percentage in one monthly row', async () => {
    const origin = await startServer((req, res) => {
      expect(req.headers.authorization).toBe('Bearer tai-test');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/quota/total') {
        res.end(JSON.stringify({ code: 0, message: 'ok', data: { username: 'tester', quota: '5000' } }));
        return;
      }
      if (req.url === '/api/v1/usage/total') {
        res.end(JSON.stringify({ code: 0, message: 'ok', data: { username: 'tester', cost: '2548.5396' } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    process.env.TOKEN_WOA_BASE_URL = origin;

    const result = await fetchCodebuddyUsage({ taiToken: 'tai-test' });
    expect(result.ok).toBe(true);
    expect(result.usage?.windows.credits_balance).toBeUndefined();
    expect(result.usage?.windows.monthly.valueLabel).toBe('已用 ¥2,548.54 / ¥5,000.00 · 51%');
    expect(result.usage?.windows.monthly.usedPercent).toBeCloseTo(50.97, 1);
  });

  test('treats quota "-" as a special state instead of zero', async () => {
    const origin = await startServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/quota/total') {
        res.end(JSON.stringify({ code: 0, message: 'ok', data: { quota: '-' } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, message: 'ok', data: { cost: '12.3' } }));
    });
    process.env.TOKEN_WOA_BASE_URL = origin;

    const result = await fetchCodebuddyUsage({ taiToken: 'tai-test' });
    expect(result.ok).toBe(true);
    expect(result.usage?.windows.credits_balance).toBeUndefined();
    expect(result.usage?.windows.monthly.valueLabel).toBe('已用 ¥12.30 / 总额 —');
    expect(result.usage?.windows.monthly.usedPercent).toBeNull();
  });

  test('reports a refused token', async () => {
    const origin = await startServer((req, res) => {
      res.statusCode = 401;
      res.end(JSON.stringify({ code: 401, message: 'unauthorized' }));
    });
    process.env.TOKEN_WOA_BASE_URL = origin;

    const result = await fetchCodebuddyUsage({ taiToken: 'bad-token' });
    expect(result).toMatchObject({ ok: false, configured: true });
    expect(result.error).toContain('TAI_TOKEN');
  });

  test('prefers TAI_TOKEN from the environment over the panel config', async () => {
    const previous = process.env.TAI_TOKEN;
    process.env.TAI_TOKEN = 'env-token';
    try {
      const resolved = await resolveCodebuddyConfig({ taiToken: 'saved-token' });
      expect(resolved.taiToken).toBe('env-token');
      expect(resolved.taiTokenSource).toBe('environment');
    } finally {
      if (previous === undefined) delete process.env.TAI_TOKEN;
      else process.env.TAI_TOKEN = previous;
    }
  });

  test('tracks today usage from local snapshots without a reset label', async () => {
    let cost = 2548.5396;
    const origin = await startServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/v1/quota/total') {
        res.end(JSON.stringify({ code: 0, message: 'ok', data: { quota: '5000' } }));
        return;
      }
      if (req.url === '/api/v1/usage/total') {
        res.end(JSON.stringify({ code: 0, message: 'ok', data: { cost: String(cost) } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    process.env.TOKEN_WOA_BASE_URL = origin;
    const dir = mkdtempSync(join(tmpdir(), 'codebuddy-daily-'));
    try {
      const first = await fetchCodebuddyUsage({ taiToken: 'tai-test' }, { dataDir: dir, now: new Date(2026, 11, 20, 10, 0) });
      expect(first.usage?.windows.daily.valueLabel).toBe('今日已用 ¥0.00 · 0%');
      expect(first.usage?.windows.daily.usedPercent).toBe(0);
      expect(first.usage?.windows.daily.resetAt).toBeNull();

      clearCodebuddyCache();
      cost = 2550;
      const second = await fetchCodebuddyUsage({ taiToken: 'tai-test' }, { dataDir: dir, now: new Date(2026, 11, 20, 11, 0) });
      expect(second.usage?.windows.daily.valueLabel).toBe('今日已用 ¥1.46 · 0.03%');
      expect(second.usage?.windows.daily.usedPercent).toBeCloseTo(0.0292, 3);

      clearCodebuddyCache();
      const nextDay = await fetchCodebuddyUsage({ taiToken: 'tai-test' }, { dataDir: dir, now: new Date(2026, 11, 21, 9, 0) });
      expect(nextDay.usage?.windows.daily.valueLabel).toBe('今日已用 ¥0.00 · 0%');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
