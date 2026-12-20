import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBanner, mountButton, mountTextField } from '@openchamber/sdk/ui';

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing #root');

type PublicConfig = {
  baseUrl: string;
  hasApiKey: boolean;
  hasAccessToken: boolean;
  apiKeySource?: string | null;
  accessTokenSource?: string | null;
  userId: string;
};

const sourceLabel = (source: string | null | undefined): string => {
  if (source === 'environment') return '环境变量';
  if (source === 'fnox') return 'fnox';
  if (source === 'config') return '面板配置';
  return '';
};

type QuotaWindow = {
  usedPercent: number | null;
  valueLabel?: string | null;
};

type QuotaResult = {
  ok: boolean;
  configured: boolean;
  error?: string;
  usage: { windows: Record<string, QuotaWindow> } | null;
};

const windowLabel = (key: string): string => {
  if (key === 'credits_balance') return '余额';
  if (key === 'monthly') return '本月用量';
  return key;
};

const describeResult = (result: QuotaResult): string => {
  if (!result.ok) return result.error ?? '查询失败';
  const windows = Object.entries(result.usage?.windows ?? {});
  if (windows.length === 0) return '查询成功，但站点没有返回额度数据';
  return windows.map(([key, window]) => {
    const parts = [window.valueLabel ?? ''];
    if (window.usedPercent !== null && Number.isFinite(window.usedPercent)) {
      parts.push(`已用 ${window.usedPercent.toFixed(1)}%`);
    }
    const value = parts.filter(Boolean).join('，');
    return `${windowLabel(key)}：${value || '—'}`;
  }).join(' · ');
};

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('服务返回了无法解析的响应');
  }
};

const responseError = (status: number, body: string): Error => {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    const message = typeof parsed.error === 'string' ? parsed.error : typeof parsed.message === 'string' ? parsed.message : '';
    if (message) return new Error(message);
  } catch {
    // fall through to the HTTP status
  }
  return new Error(`服务返回 HTTP ${status}`);
};

const readResponse = <T>(response: { status: number; body: string }): T => {
  if (response.status !== 200) throw responseError(response.status, response.body);
  return parseJson(response.body) as T;
};

let mounted = false;

host.onReady((context) => {
  applyHostReady(context, document.documentElement);
  if (mounted) return;
  mounted = true;

  const page = document.createElement('main');
  page.className = 'page';
  root.append(page);

  const header = document.createElement('header');
  const title = document.createElement('h1');
  title.textContent = 'CCTQ Usage';
  const intro = document.createElement('p');
  intro.className = 'muted';
  intro.textContent = '配置 CCTQ（New API）余额后，Settings → Usage 会出现 CCTQ 额度卡片。密钥只保存在本机 OpenChamber 的扩展数据目录。';
  header.append(title, intro);
  page.append(header);

  const banner = mountBanner(page, {
    tone: 'info',
    title: '尚未读取配置',
    body: '正在读取本地配置…',
  });

  const form = document.createElement('section');
  form.className = 'card stack';
  page.append(form);

  let baseUrl = 'https://www.cctq.ai';
  let apiKey = '';
  let accessToken = '';
  let userId = '';
  let hasApiKey = false;
  let hasAccessToken = false;

  const baseUrlField = mountTextField(form, {
    label: '站点地址',
    value: baseUrl,
    placeholder: 'https://www.cctq.ai',
    helper: 'New API 站点根地址；可以填写 https://www.cctq.ai 或带 /v1 的地址',
    onChange: (value) => { baseUrl = value; },
  });

  const apiKeyField = mountTextField(form, {
    label: 'API Key',
    value: '',
    password: true,
    mono: true,
    placeholder: 'sk-...',
    helper: '用于 /api/usage/token/；需在 CCTQ 令牌设置里开启“允许查询用户额度”',
    onChange: (value) => { apiKey = value; },
  });

  const accessTokenField = mountTextField(form, {
    label: '账号 Access Token（可选）',
    value: '',
    password: true,
    mono: true,
    placeholder: '账号令牌，留空则只使用 API Key',
    helper: '当 API Key 没有返回 user_quota 时使用，配合 New-Api-User 调用 /api/user/self',
    onChange: (value) => { accessToken = value; },
  });

  const userIdField = mountTextField(form, {
    label: 'New-Api-User（可选）',
    value: '',
    placeholder: '数字账号 ID',
    helper: '使用 Access Token 时通常需要填写',
    onChange: (value) => { userId = value; },
  });

  const actions = document.createElement('div');
  actions.className = 'actions';
  form.append(actions);

  const saveButton = mountButton(actions, {
    label: '保存并测试',
    onClick: () => { void saveAndTest(); },
  });

  const updatePlaceholders = () => {
    baseUrlField.update({ value: baseUrl });
    apiKeyField.update({ value: '', placeholder: hasApiKey ? '已保存，留空保持不变' : 'sk-...' });
    accessTokenField.update({ value: '', placeholder: hasAccessToken ? '已保存，留空保持不变' : '账号令牌，留空则只使用 API Key' });
    userIdField.update({ value: userId });
  };

  const applyConfig = (config: PublicConfig) => {
    baseUrl = config.baseUrl;
    userId = config.userId;
    hasApiKey = config.hasApiKey;
    hasAccessToken = config.hasAccessToken;
    apiKey = '';
    accessToken = '';
    updatePlaceholders();
    const sources = [...new Set([
      config.hasApiKey ? sourceLabel(config.apiKeySource) : '',
      config.hasAccessToken ? sourceLabel(config.accessTokenSource) : '',
    ].filter(Boolean))];
    banner.update({
      tone: hasApiKey || hasAccessToken ? 'info' : 'warning',
      title: hasApiKey || hasAccessToken ? '已配置 CCTQ' : '尚未配置 CCTQ',
      body: hasApiKey || hasAccessToken
        ? `凭据来源：${sources.join('、') || '本地面板'}。点击“保存并测试”可以验证当前配置并刷新余额。`
        : '未从环境变量、fnox 或面板配置中找到 CCTQ_API_KEY；请填写 API Key 或账号 Access Token，然后点击“保存并测试”。',
    });
  };

  const saveAndTest = async () => {
    saveButton.update({ loading: true });
    try {
      const body: Record<string, string> = { baseUrl, userId };
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      if (accessToken.trim()) body.accessToken = accessToken.trim();
      const saved = readResponse<PublicConfig>(await host.serviceRequest({
        method: 'PUT',
        path: '/config',
        body: JSON.stringify(body),
      }));
      applyConfig(saved);
      banner.update({ tone: 'info', title: '已保存', body: '正在测试 CCTQ 查询…' });
      const result = readResponse<QuotaResult>(await host.serviceRequest({
        method: 'POST',
        path: '/test',
      }));
      banner.update({
        tone: result.ok ? 'success' : 'error',
        title: result.ok ? '连接成功' : '查询失败',
        body: describeResult(result),
      });
    } catch (error) {
      banner.update({
        tone: 'error',
        title: '操作失败',
        body: error instanceof Error ? error.message : String(error),
      });
    } finally {
      saveButton.update({ loading: false });
    }
  };

  void host.serviceRequest({ method: 'GET', path: '/config' })
    .then((response) => applyConfig(readResponse<PublicConfig>(response)))
    .catch((error: unknown) => {
      banner.update({
        tone: 'error',
        title: '无法读取配置',
        body: error instanceof Error ? error.message : String(error),
      });
    });
});
