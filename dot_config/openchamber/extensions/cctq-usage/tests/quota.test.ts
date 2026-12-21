import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchCctqUsage, resolveCctqConfig } from '../service/quota.ts';

const servers: http.Server[] = [];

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
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe('CCTQ usage', () => {
  test('reads user_quota and converts CNY with status settings', async () => {
    const origin = await startServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/status') {
        res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 1 } }));
        return;
      }
      if (req.url === '/api/usage/token/') {
        expect(req.headers.authorization).toBe('Bearer sk-test');
        res.end(JSON.stringify({
          code: true,
          data: {
            unlimited_quota: true,
            total_available: 0,
            user_quota: { total_available: 17798470, total_used: 60199076 },
          },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const result = await fetchCctqUsage({ baseUrl: origin, apiKey: 'sk-test' });
    expect(result.ok).toBe(true);
    const window = result.usage?.windows.credits_balance;
    expect(window?.valueLabel).toBe('¥35.60');
    expect(window?.usedPercent).toBeCloseTo(77.18, 1);
  });

  test('falls back to /api/user/self when the token has no user_quota', async () => {
    const origin = await startServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/status') {
        res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 1 } }));
        return;
      }
      if (req.url === '/api/usage/token/') {
        res.end(JSON.stringify({ code: true, data: { unlimited_quota: true, total_available: 0 } }));
        return;
      }
      if (req.url === '/api/user/self') {
        expect(req.headers.authorization).toBe('Bearer access-test');
        expect(req.headers['new-api-user']).toBe('42');
        res.end(JSON.stringify({ success: true, data: { quota: 1000000, used_quota: 500000 } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const result = await fetchCctqUsage({
      baseUrl: origin,
      apiKey: 'sk-test',
      accessToken: 'access-test',
      userId: '42',
    });
    expect(result.ok).toBe(true);
    const window = result.usage?.windows.credits_balance;
    expect(window?.valueLabel).toBe('¥2.00');
    expect(window?.usedPercent).toBeCloseTo(33.33, 1);
  });

  test('reports missing configuration without calling the site', async () => {
    const result = await fetchCctqUsage({ baseUrl: 'https://www.cctq.ai' });
    expect(result).toMatchObject({ ok: false, configured: true });
    expect(result.error).toContain('CCTQ Usage');
  });

  test('prefers CCTQ_API_KEY from the environment over the panel config', async () => {
    const previous = process.env.CCTQ_API_KEY;
    process.env.CCTQ_API_KEY = 'env-key';
    try {
      const resolved = await resolveCctqConfig({ baseUrl: 'https://www.cctq.ai', apiKey: 'saved-key' });
      expect(resolved.apiKey).toBe('env-key');
      expect(resolved.apiKeySource).toBe('environment');
    } finally {
      if (previous === undefined) delete process.env.CCTQ_API_KEY;
      else process.env.CCTQ_API_KEY = previous;
    }
  });

  test('tracks today usage from local snapshots without a reset label', async () => {
    let used = 60_199_076;
    const origin = await startServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/status') {
        res.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000, quota_display_type: 'CNY', usd_exchange_rate: 1 } }));
        return;
      }
      if (req.url === '/api/usage/token/') {
        res.end(JSON.stringify({ code: true, data: { user_quota: { total_available: 17_798_470, total_used: used } } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    const dir = mkdtempSync(join(tmpdir(), 'cctq-daily-'));
    try {
      const first = await fetchCctqUsage({ baseUrl: origin, apiKey: 'sk-test' }, { dataDir: dir, now: new Date(2026, 11, 20, 10, 0) });
      expect(first.usage?.windows.daily.valueLabel).toBe('今日已用 ¥0.00 · 0%');
      expect(first.usage?.windows.daily.usedPercent).toBe(0);
      expect(first.usage?.windows.daily.resetAt).toBeNull();

      used += 5_000_000;
      const second = await fetchCctqUsage({ baseUrl: origin, apiKey: 'sk-test' }, { dataDir: dir, now: new Date(2026, 11, 20, 11, 0) });
      expect(second.usage?.windows.daily.valueLabel).toBe('今日已用 ¥10.00 · 6.02%');
      expect(second.usage?.windows.daily.usedPercent).toBeCloseTo(6.024, 2);

      const nextDay = await fetchCctqUsage({ baseUrl: origin, apiKey: 'sk-test' }, { dataDir: dir, now: new Date(2026, 11, 21, 9, 0) });
      expect(nextDay.usage?.windows.daily.valueLabel).toBe('今日已用 ¥0.00 · 0%');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
