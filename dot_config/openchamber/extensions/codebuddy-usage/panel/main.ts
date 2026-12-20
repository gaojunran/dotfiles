import { connectHost } from '@openchamber/sdk';
import { applyHostReady, mountBanner, mountButton, mountTextField } from '@openchamber/sdk/ui';

const host = connectHost();
const root = document.querySelector<HTMLElement>('#root');
if (!root) throw new Error('Missing #root');

type PublicConfig = {
  hasTaiToken: boolean;
  taiTokenSource?: string | null;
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
  if (key === 'credits_balance') return '剩余';
  if (key === 'monthly') return '本月用量';
  return key;
};

const describeResult = (result: QuotaResult): string => {
  if (!result.ok) return result.error ?? '查询失败';
  const windows = Object.entries(result.usage?.windows ?? {});
  if (windows.length === 0) return '查询成功，但 token.woa.com 没有返回额度数据';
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
  title.textContent = 'CodeBuddy Usage';
  const intro = document.createElement('p');
  intro.className = 'muted';
  intro.textContent = '配置 token.woa.com 的 TAI_TOKEN 后，Settings → Usage 会出现 CodeBuddy 额度卡片。Token 只保存在本机 OpenChamber 的扩展数据目录。';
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

  let taiToken = '';
  let hasTaiToken = false;

  const tokenField = mountTextField(form, {
    label: 'TAI_TOKEN',
    value: '',
    password: true,
    mono: true,
    placeholder: 'token.woa.com 个人令牌',
    helper: '用于 https://openapi.token.woa.com 的 /api/v1/quota/total 和 /api/v1/usage/total',
    onChange: (value) => { taiToken = value; },
  });

  const actions = document.createElement('div');
  actions.className = 'actions';
  form.append(actions);

  const saveButton = mountButton(actions, {
    label: '保存并测试',
    onClick: () => { void saveAndTest(); },
  });

  const applyConfig = (config: PublicConfig) => {
    hasTaiToken = config.hasTaiToken;
    taiToken = '';
    tokenField.update({
      value: '',
      placeholder: hasTaiToken ? '已配置，留空保持不变' : 'token.woa.com 个人令牌',
    });
    banner.update({
      tone: hasTaiToken ? 'info' : 'warning',
      title: hasTaiToken ? '已配置 CodeBuddy' : '尚未配置 CodeBuddy',
      body: hasTaiToken
        ? `凭据来源：${sourceLabel(config.taiTokenSource) || '本地面板'}。点击“保存并测试”可以验证当前 Token 并刷新额度。`
        : '未从环境变量、fnox 或面板配置中找到 TAI_TOKEN；请填写 token.woa.com 的 TAI_TOKEN，然后点击“保存并测试”。',
    });
  };

  const saveAndTest = async () => {
    saveButton.update({ loading: true });
    try {
      const body: Record<string, string> = {};
      if (taiToken.trim()) body.taiToken = taiToken.trim();
      const saved = readResponse<PublicConfig>(await host.serviceRequest({
        method: 'PUT',
        path: '/config',
        body: JSON.stringify(body),
      }));
      applyConfig(saved);
      banner.update({ tone: 'info', title: '已保存', body: '正在测试 token.woa.com 查询…' });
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
