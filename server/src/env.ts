import { randomBytes } from 'node:crypto';

function str(key: string, fallback: string): string {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
}
/** 必填项：没填就拒绝启动，不给弱口令兜底 */
function required(key: string, hint: string): string {
  const v = process.env[key]?.trim();
  if (!v) throw new Error(`[env] 缺少 ${key}：${hint}`);
  return v;
}
function int(key: string, fallback: number): number {
  const v = Number(process.env[key]);
  return Number.isFinite(v) ? v : fallback;
}

export const env = {
  PORT: int('PORT', 8787),
  HOST: str('HOST', '0.0.0.0'),

  /* ---------------- PostgreSQL ---------------- */
  PGHOST: str('PGHOST', '127.0.0.1'),
  PGPORT: int('PGPORT', 5432),
  PGDATABASE: str('PGDATABASE', 'general_db'),
  /**
   * 自己的 schema。共用的库里往 public 塞表会撞名，所以全部隔离在这一层。
   * 背景见 docs/requirements.md
   */
  PGSCHEMA: str('PGSCHEMA', 'desk_alarm'),
  PGUSER: str('PGUSER', 'desk_alarm'),
  PGPASSWORD: required('PGPASSWORD', '在 .env 里填数据库口令，生成：openssl rand -base64 24'),
  PG_POOL_MAX: int('PG_POOL_MAX', 10),

  /**
   * 会话空闲窗口，默认 30 天。resolveSession 里做滑动续期：
   * 剩余不足一半就把到期时间推满，活跃用户不用反复登录，闲置则自然过期。
   */
  SESSION_TTL_MS: int('SESSION_TTL_MS', 30 * 24 * 60 * 60 * 1000),

  /** 会话绝对上限，默认 90 天。到点强制重新输一次密码，避免长期持有同一把钥匙 */
  SESSION_MAX_MS: int('SESSION_MAX_MS', 90 * 24 * 60 * 60 * 1000),

  /*
   * 以下调度参数是代码耦合的固定值（docker-compose.yml 里写死同样的数），
   * 保留 env 读取只为 scripts/smoke.mjs 把节奏调快；生产不要改。
   */
  /** 调度器扫描间隔 */
  TICK_MS: int('TICK_MS', 1000),

  /**
   * 投递轮转间隔。比 TICK 慢，让同一批投递集中发生
   */
  ROTATE_MS: int('ROTATE_MS', 400),

  /** 超过这个时间还没确认的触发，客户端下次上线作为「漏掉的提醒」补发 */
  MISSED_AFTER_MS: int('MISSED_AFTER_MS', 60_000),

  /**
   * 投递重试。超限就放弃，留给设备上线时的 missed 补发，避免坏 token 无限重试
   */
  DELIVERY_RETRY_MS: int('DELIVERY_RETRY_MS', 120_000),
  DELIVERY_MAX_ATTEMPTS: int('DELIVERY_MAX_ATTEMPTS', 5),

  LOG_LEVEL: str('LOG_LEVEL', 'info'),

  /** 额外的 CORS 源，逗号分隔。桌面端自带的那些在 cors.ts 里写死 */
  CORS_ORIGINS: str('CORS_ORIGINS', ''),
};

export const token = (bytes = 32) => randomBytes(bytes).toString('base64url');
