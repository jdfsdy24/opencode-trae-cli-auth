// Magpie translates labels itself. Instructions, toasts and errors are single
// strings: a remote server's locale may not match the person at the browser.
export function text(en, zh, env = process.env) {
  const lang = env.TRAECLI_LANG?.trim().toLowerCase();
  if (lang === 'zh' || lang === 'en') return lang === 'zh' ? zh : en;
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
  return /^zh\b|^zh_/i.test(locale) ? `${zh}\n${en}` : `${en}\n${zh}`;
}

export const signInLabels = {
  enterprise: { en: 'Sign in with TRAE CLI (enterprise SSO)', zh: 'TRAE CLI 企业登录（单点登录 SSO）', 'zh-TW': 'TRAE CLI 企業登入（單一登入 SSO）' },
  personal: { en: 'Sign in with TRAE CLI (personal account, phone or email)', zh: 'TRAE CLI 个人登录（手机号或邮箱）', 'zh-TW': 'TRAE CLI 個人登入（手機號碼或電子信箱）' },
};

export function instructions(kind, method) {
  if (method === 'auto') return text('Sign in in the browser on this computer, then return here.', '请在这台电脑的浏览器中完成登录，然后返回这里。');
  return kind === 'enterprise'
    ? text('Open the link, sign in with your Doubao enterprise account, then paste the authorization code here.', '打开链接，用豆包企业账号登录，再将网页上的授权码粘贴到这里。')
    : text('Open the link, sign in with your personal TRAE account (phone or email), then paste the authorization code here.', '打开链接，用手机号或邮箱登录 TRAE 个人账号，再将网页上的授权码粘贴到这里。');
}

export function installing(mb = 0) {
  const size = Number.isSafeInteger(mb) && mb > 0 ? ` (${mb} MB)` : '';
  return text(`Installing TRAE CLI in the background${size}. The first download is several hundred MB. Wait, then retry sign-in.`,
    `正在后台安装 TRAE CLI${size}。首次需下载数百 MB，请稍候再点登录，无需重新安装插件。`);
}

// Only messages constructed by the plugin may cross the host boundary.
export class PluginError extends Error {}
export const issue = (en, zh) => new PluginError(text(en, zh));
export const expired = () => Object.assign(issue('Your TRAE CLI sign-in expired. Sign in again.', 'TRAE CLI 登录已失效，请重新登录。'), { expired: true });
export const installFailed = () => issue('TRAE CLI installation failed. Check network access, disk space and write permissions, then retry sign-in.', 'TRAE CLI 安装失败。请检查网络、磁盘空间和写入权限，再点登录重试。');
export const loginFailed = () => issue('TRAE CLI sign-in failed or timed out. Start sign-in again.', 'TRAE CLI 登录失败或超时，请重新登录。');
export const bridgeFailed = () => issue('The TRAE CLI tool bridge is unavailable. Start a new chat.', 'TRAE CLI 工具连接不可用，请新建对话。');
export function publicError(err, fallback) {
  if (err instanceof PluginError) return err;
  if (fallback) return fallback();
  // Classify locally; never include a request URL, stack, stderr or an ACP payload.
  const msg = [err?.message, err?.data?.message].filter(s => typeof s === 'string').join(' ');
  if (/sign[ -]?in|login|not signed|登录|authenticat|unauthorized|expired token/i.test(msg)) return expired();
  if (/timed? out|timeout|did not answer|超时/i.test(msg)) return issue('TRAE CLI timed out. Retry the request.', 'TRAE CLI 响应超时，请重试。');
  if (/quota|rate limit|429|额度|限流/i.test(msg)) return issue('Check your TRAE quota or retry later.', '请检查 TRAE 剩余额度或稍后重试。');
  if (/content (filter|safety|policy)|内容安全/i.test(msg)) return issue('TRAE blocked the request under its content policy.', 'TRAE 的内容安全策略拦截了本次请求。');
  return issue('TRAE CLI request failed. Retry or start a new chat.', 'TRAE CLI 请求失败，请重试或新建对话。');
}
