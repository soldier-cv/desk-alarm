import { loadConfig, normalizeBaseUrl } from '../api';
import { isLocal } from '../local/runtime';

// 快速记窗口会跨主窗口重载继续存在；用数据归属比对，不在事件里携带凭据。
export function captureOwner(): string {
  if (isLocal()) return 'local';
  const { baseUrl, user, token } = loadConfig();
  const server = normalizeBaseUrl(baseUrl);
  return server && user?.id && token ? JSON.stringify([server, user.id]) : '';
}
