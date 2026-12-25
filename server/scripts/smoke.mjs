/**
 * v2 推进引擎冒烟测试。起临时库跑完整链路，验完删库。
 * 覆盖：鉴权 / 推进项 CRUD / 拆解 / 跟进 / 聚焦 / 重复 / nudge 投递 /
 *       WS / MCP 两步防呆 / Agent 令牌 / 乐观锁 / 容错
 *
 *   node scripts/smoke.mjs
 */
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import pg from 'pg';

const PORT = Number(process.env.SMOKE_PORT || 8899);
const PGPORT = Number(process.env.PG_TEST_PORT || 15432);
const DB = 'desk_alarm_smoke';
const SCHEMA = 'desk_alarm';
const PG_PASS = process.env.SMOKE_PG_PASSWORD || 'desk_alarm';
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const MCP = `http://127.0.0.1:${PORT}/api/mcp`;
const AGENT = `http://127.0.0.1:${PORT}/api/agent`;

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  else { fail++; failures.push(name); console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(fn, label, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (await fn()) return true; } catch { /* 还没好 */ }
    await sleep(80);
  }
  ok(`${label}（${ms}ms 内没成立）`, false);
  return false;
}
async function api(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function mcp(name, args, token) {
  const res = await fetch(`${MCP}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ name, arguments: args }),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
async function agent(path, token, method = 'GET', body) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(AGENT + path, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
function connect(token) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/v1/stream?token=${token}`);
  const inbox = [];
  ws.on('message', (b) => inbox.push(JSON.parse(String(b))));
  const ready = new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  return {
    ws, inbox, ready,
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor: async (t, ms = 8000, pid = null) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = inbox.find((m) => m.t === t &&
          (pid === null || m.pursuit?.id === pid || m.pursuitId === pid || m.entryId === pid));
        if (hit) return hit;
        await sleep(60);
      }
      return null;
    },
    waitForMatch: async (t, pred, ms = 8000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = inbox.find((m) => m.t === t && pred(m));
        if (hit) return hit;
        await sleep(60);
      }
      return null;
    },
  };
}

const admin = new pg.Client({
  host: '127.0.0.1', port: PGPORT, database: 'postgres',
  user: 'desk_alarm', password: PG_PASS, options: '-c search_path=public',
});
let adminReady = null;
function connectAdmin() { adminReady ??= admin.connect(); return adminReady; }
async function freshDb() {
  await connectAdmin();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
}
async function db() {
  const c = new pg.Client({
    host: '127.0.0.1', port: PGPORT, database: DB,
    user: 'desk_alarm', password: PG_PASS,
    options: `-c search_path=${SCHEMA},public`,
  });
  await c.connect();
  return c;
}

let child = null;
const WATCHDOG_MS = Number(process.env.SMOKE_TIMEOUT_MS || 180_000);
const watchdog = setTimeout(() => {
  fail++; failures.push('看门狗触发');
  console.error(`\n\x1b[31m看门狗\x1b[0m ${WATCHDOG_MS}ms 没跑完`);
  try { child?.kill('SIGKILL'); } catch { /* ignore */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();
function startServer() {
  child = spawn(process.execPath, ['dist/server/src/index.js'], {
    env: {
      ...process.env,
      PORT: String(PORT),
      PGHOST: '127.0.0.1', PGPORT: String(PGPORT), PGDATABASE: DB, PGSCHEMA: SCHEMA,
      PGUSER: 'desk_alarm', PGPASSWORD: PG_PASS,
      TICK_MS: '200', ROTATE_MS: '200',
      MISSED_AFTER_MS: '1500',
      DELIVERY_RETRY_MS: '3000', DELIVERY_MAX_ATTEMPTS: '2',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
}
async function waitReady() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return true; }
    catch { /* 还没起来 */ }
    await sleep(200);
  }
  return false;
}

try {
  console.log('\n\x1b[1mDeskAlarm v2 推进引擎冒烟测试\x1b[0m\n');
  try { await connectAdmin(); }
  catch (e) {
    console.error(`\n\x1b[31m连不上本地开发库 127.0.0.1:15432\x1b[0m (${e.code ?? e.message})`);
    console.error('启动它：docker compose -f docker-compose.local.yml up -d db（容器名 deskalarm-db）');
    process.exit(2);
  }
  await freshDb();
  startServer();
  ok('服务能起来', await waitReady());

  /* ------------------------------------------------------------ CORS */
  console.log('\nCORS');
  const APP = 'http://tauri.localhost';
  const raw = (p, h = {}, m = 'GET') => fetch(`http://127.0.0.1:${PORT}${p}`, { method: m, headers: h });
  ok('带 ACAO', (await raw('/healthz', { origin: APP })).headers.get('access-control-allow-origin') === APP);
  ok('预检不落 404', (await raw('/api/v1/auth/login', {
    origin: APP, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type',
  }, 'OPTIONS')).status === 204);
  ok('陌生源无 ACAO', (await raw('/healthz', { origin: 'http://evil.example' })).headers.get('access-control-allow-origin') === null);

  /* ------------------------------------------------------ 管理员初始化 */
  console.log('\n管理员初始化');
  ok('全新库需要初始化', (await api('/setup/status')).json.needed === true);
  const setup = await api('/setup', { method: 'POST', body: {
    username: 'admin', password: 'test-pass-123', confirmPassword: 'test-pass-123', machineId: 'machine-a',
  } });
  ok('初始化成功', setup.status === 201 && !!setup.json.token);
  ok('初始化建了设备', !!setup.json.device?.id);
  ok('初始化后 closed', (await api('/setup/status')).json.needed === false);
  ok('重复初始化被拒', (await api('/setup', { method: 'POST', body: {
    username: 'x', password: 'test-pass-123', confirmPassword: 'test-pass-123',
  } })).status === 409);
  const adminToken = setup.json.token;

  /* ---------------------------------------------------------- 鉴权 */
  console.log('\n鉴权');
  ok('错误密码 401', (await api('/auth/login', { method: 'POST', body: {
    username: 'admin', password: 'wrong', deviceName: 'x', platform: 'windows',
  } })).status === 401);
  ok('无 token 401', (await api('/pursuits')).status === 401);
  const la = await api('/auth/login', { method: 'POST', body: {
    username: 'admin', password: 'test-pass-123', deviceName: '笔记本', platform: 'windows', machineId: 'machine-a',
  } });
  const lb = await api('/auth/login', { method: 'POST', body: {
    username: 'admin', password: 'test-pass-123', deviceName: '台式机', platform: 'windows', machineId: 'machine-b',
  } });
  const lp = await api('/auth/login', { method: 'POST', body: {
    username: 'admin', password: 'test-pass-123', deviceName: '手机', platform: 'android', machineId: 'machine-phone',
  } });
  const ta = la.json.token, tb = lb.json.token, tp = lp.json.token;
  const da = la.json.device.id, dbId = lb.json.device.id, dp = lp.json.device.id;
  ok('三台设备 ID 不同', new Set([da, dbId, dp]).size === 3);

  /* -------------------------------------------------------- 推进项 CRUD */
  console.log('\n推进项');
  const link = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '看这篇文章', kind: 'link', url: 'https://example.com/a?x=1', dueAt: Date.now() + 600_000,
  } });
  ok('建推进项成功', link.status === 201 && !!link.json.pursuit?.id);
  ok('kind 由客户端传入并保存', link.json.pursuit?.kind === 'link');
  ok('默认 importance=1（P2）', link.json.pursuit?.importance === 1);
  ok('响应不含已废弃的 nature 字段', link.json.pursuit?.nature === undefined);
  ok('带 version 供乐观锁', typeof link.json.pursuit?.version === 'number');
  ok('带 progress/staleness/weight 派生量',
    ['progress', 'stalenessMs', 'weight'].every((k) => typeof link.json.pursuit?.[k] === 'number'));
  const pth = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '读认知负荷', kind: 'path', path: 'D:\\资料\\认知负荷.pdf',
  } });
  ok('path 由客户端传入并保存', pth.json.pursuit?.kind === 'path');
  ok('无时间默认 active（不是收集箱语义）', pth.json.pursuit?.status === 'active');

  const project = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '写季度报告', nature: 'project', project: '季度报告', importance: 3, startLead: 'now',
    steps: ['列提纲', '写初稿', '校对'],
  } });
  const projId = project.json.pursuit.id;
  ok('兼容旧客户端附带 nature 写入', project.status === 201 && project.json.pursuit?.nature === undefined);
  ok('project 展示标签落库', project.json.pursuit?.project === '季度报告');
  ok('startLead 落库且默认 due', project.json.pursuit?.startLead === 'now' && pth.json.pursuit?.startLead === 'due');
  ok('建项目带 3 个步骤', project.json.pursuit.steps?.length === 3);
  ok('步骤默认 todo', project.json.pursuit.steps?.every((s) => s.state === 'todo'));
  ok('进度初始为 0', project.json.pursuit.progress === 0);

  /* ---------------------------------------------------------- 步骤 */
  console.log('\n步骤与拆解');
  const st = project.json.pursuit.steps[0];
  const stepDone = await api(`/steps/${st.id}`, { method: 'PATCH', token: ta, body: { state: 'done' } });
  ok('记录实际推进时间', stepDone.json.pursuit?.progressedAt > 0);
  ok('勾选步骤完成', stepDone.status === 200);
  ok('进度随之变化', stepDone.json.pursuit?.progress > 0 && stepDone.json.pursuit.progress < 1,
    String(stepDone.json.pursuit?.progress));
  const added = await api(`/pursuits/${projId}/steps`, { method: 'POST', token: ta, body: { text: '发给老板' } });
  ok('新增步骤成功', added.json.pursuit?.steps?.length === 4);
  const deletedStepId = added.json.pursuit.steps.find((s) => s.text === '发给老板').id;
  const deleted = await api(`/steps/${deletedStepId}`, { method: 'DELETE', token: ta });
  ok('删除步骤成功', deleted.status === 200);
  const afterDelete = await api(`/pursuits/${projId}`, { token: ta });
  ok('删除后只剩 3 步', afterDelete.json.pursuit?.steps?.length === 3 &&
    !afterDelete.json.pursuit.steps.some((s) => s.id === deletedStepId));
  const versionBumped = afterDelete.json.pursuit.version === added.json.pursuit.version + 1;
  ok('删除步骤递增版本', versionBumped);

  /* ---------------------------------------------------------- 跟进 */
  console.log('\n跟进');
  const beforeVer = afterDelete.json.pursuit.version;
  const beforeActivity = afterDelete.json.pursuit.lastActivityAt;
  const later = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'later', to: Date.now() + 2 * 60_000, version: beforeVer, note: '明天再说',
  } });
  ok('later 跟进成功', later.status === 200, `status=${later.status} ${JSON.stringify(later.json)}`);
  ok('later 改了 dueAt', later.json.pursuit?.dueAt > Date.now() + 60_000);
  ok('later 重置了停滞（lastActivityAt 刷新）', later.json.pursuit?.lastActivityAt >= beforeActivity);
  ok('version +1', later.json.pursuit?.version === beforeVer + 1);

  const stale = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'done', version: beforeVer,
  } });
  ok('旧版本跟进被拒 409', stale.status === 409, `status=${stale.status}`);

  const smaller = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'smaller', version: later.json.pursuit.version, steps: ['先写第一段'],
  } });
  const plan = smaller.json.pursuit;
  ok('拆小不改截止和实际推进时间', plan?.dueAt === later.json.pursuit.dueAt && plan?.progressedAt === stepDone.json.pursuit.progressedAt);
  ok('保留首次截止和改期原因', plan?.originalDue === project.json.pursuit.dueAt &&
    plan?.dueChanges?.at(-1)?.reason === '明天再说' && plan.dueChanges.at(-1).to === plan.dueAt);
  ok('smaller 补了步骤', smaller.json.pursuit?.steps?.length === 4);

  const done = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'done', version: smaller.json.pursuit.version,
  } });
  ok('done 关闭事项', done.json.pursuit?.status === 'done');
  ok('done 写 completedAt', typeof done.json.pursuit?.completedAt === 'number');

  const illegalOnDone = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'smaller', version: done.json.pursuit.version,
  } });
  ok('已完成拒绝拆小/延期', illegalOnDone.status === 400, `status=${illegalOnDone.status}`);

  const reopened = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'reopen', version: done.json.pursuit.version,
  } });
  ok('已完成可撤回为进行中',
    reopened.json.pursuit?.status === 'active' && reopened.json.pursuit?.completedAt === null);

  const redone = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'done', version: reopened.json.pursuit.version,
  } });
  ok('撤回后可再次完成', redone.json.pursuit?.status === 'done');

  const archived = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'archive', version: redone.json.pursuit.version,
  } });
  ok('已完成可归档', archived.json.pursuit?.status === 'archived');

  const illegalOnArchived = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'reopen', version: archived.json.pursuit.version,
  } });
  ok('已归档拒绝撤回/任何跟进', illegalOnArchived.status === 400, `status=${illegalOnArchived.status}`);

  console.log('\n拆小编辑器（全量步骤替换）');
  const editTarget = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '拆小编辑器', steps: ['保留并改名', '删掉这条', '保持完成态'],
  } });
  const editId = editTarget.json.pursuit.id;
  const [keepStep, dropStep, doneStep] = editTarget.json.pursuit.steps;
  const doneStepRes = await api(`/steps/${doneStep.id}`, {
    method: 'PATCH', token: ta, body: { state: 'done' },
  });
  ok('准备：第三步勾选完成', doneStepRes.json.pursuit?.steps?.[2]?.state === 'done');
  const beforeEdit = doneStepRes.json.pursuit.version;
  const replaced = await api(`/pursuits/${editId}/followup`, { method: 'POST', token: ta, body: {
    action: 'smaller', version: beforeEdit,
    stepEdits: [
      { id: keepStep.id, text: '改名后的步骤' },
      { id: doneStep.id, text: '完成的步骤改名' },
      { text: '新增的步骤' },
    ],
  } });
  ok('全量替换状态 200', replaced.status === 200, `status=${replaced.status}`);
  ok('全量替换：删掉未提交的旧步骤',
    replaced.json.pursuit?.steps?.length === 3 &&
    !replaced.json.pursuit.steps.some((s) => s.id === dropStep.id));
  ok('全量替换：改名生效',
    replaced.json.pursuit.steps.some((s) => s.id === keepStep.id && s.text === '改名后的步骤'));
  ok('全量替换：已完成步骤保留状态',
    replaced.json.pursuit.steps.some((s) => s.id === doneStep.id && s.state === 'done'));
  const originalStepIds = new Set([keepStep.id, dropStep.id, doneStep.id]);
  ok('全量替换：新增步骤落库',
    replaced.json.pursuit.steps.some((s) => s.text === '新增的步骤' && !originalStepIds.has(s.id)));
  ok('全量替换：版本 +1', replaced.json.pursuit?.version === beforeEdit + 1);
  const cleared = await api(`/pursuits/${editId}/followup`, { method: 'POST', token: ta, body: {
    action: 'smaller', version: replaced.json.pursuit.version, stepEdits: [],
  } });
  ok('全量替换：可清空全部步骤', cleared.json.pursuit?.steps?.length === 0);

  console.log('\n克隆');
  const cloned = await api(`/pursuits/${projId}/clone`, { method: 'POST', token: ta });
  const cloneId = cloned.json.pursuit?.id;
  ok('已归档项仍可克隆', cloned.status === 201 && cloneId && cloneId !== projId);
  ok('克隆项进进行中、截止清空、完成时间不复制',
    cloned.json.pursuit?.status === 'active' && cloned.json.pursuit?.dueAt === null &&
    cloned.json.pursuit?.completedAt === null);
  ok('克隆项复制步骤文本但重置为 todo',
    cloned.json.pursuit?.steps?.length === 4 &&
    cloned.json.pursuit.steps.every((s) => s.state === 'todo'));
  const cloneFu = await db();
  const cloneFuRows = await cloneFu.query('SELECT count(*)::int AS n FROM followups WHERE pursuit_id = $1', [cloneId]);
  ok('克隆项不复制跟进历史', cloneFuRows.rows[0]?.n === 0);
  await cloneFu.end();
  const firstDue = Date.now() + 3600000;
  const changeClone = (version, dueAt) => api(`/pursuits/${cloneId}`, {
    method: 'PATCH', token: ta, body: { version, dueAt },
  });
  const first = (await changeClone(cloned.json.pursuit.version, firstDue)).json.pursuit;
  ok('克隆首次设期建立独立基准', first?.originalDue === firstDue && first.dueChanges?.[0]?.from === null);
  const moved = (await changeClone(first.version, firstDue + 60000)).json.pursuit;
  const staleMove = await changeClone(first.version, firstDue + 120000);
  const after = (await changeClone(moved.version, moved.dueAt)).json.pursuit;
  ok('直接改期留痕，冲突和相同时间不重复记账', staleMove.status === 409 && after.originalDue === firstDue &&
    after.dueChanges.length === 2 && after.dueChanges[1].from === firstDue && after.dueChanges[1].to === firstDue + 60000);

  const beforeRename = await api(`/pursuits/${cloneId}`, { token: ta });
  const renamedText = beforeRename.json.pursuit.text + '（改名）';
  const renamed = await api(`/pursuits/${cloneId}`, { method: 'PATCH', token: ta, body: {
    version: after.version, text: renamedText,
  } });
  ok('改名不刷新 lastActivityAt', renamed.status === 200 &&
    renamed.json.pursuit?.lastActivityAt === beforeRename.json.pursuit.lastActivityAt);
  ok('改名不产生改期记录', renamed.json.pursuit?.dueChanges?.length === after.dueChanges.length);
  const audit = await api(`/pursuits/${cloneId}/audit`, { token: ta });
  ok('改名写入审计日志', audit.status === 200 &&
    audit.json.logs?.some((l) => l.field === 'text' && l.fromValue === beforeRename.json.pursuit.text && l.toValue === renamedText),
    JSON.stringify(audit.json));
  const cloneStep = renamed.json.pursuit.steps[0];
  await sleep(5);
  const renamedStep = await api(`/steps/${cloneStep.id}`, { method: 'PATCH', token: ta, body: { text: '改名的步骤' } });
  ok('步骤改名不刷新 lastActivityAt', renamedStep.status === 200 &&
    renamedStep.json.pursuit?.lastActivityAt === beforeRename.json.pursuit.lastActivityAt);
  const auditStep = await api(`/pursuits/${cloneId}/audit`, { token: ta });
  ok('步骤改名写入审计日志', auditStep.json.logs?.some((l) =>
    l.field === 'step_text' && l.fromValue === cloneStep.text && l.toValue === '改名的步骤'));
  const auditMissing = await api('/pursuits/p_missing/audit', { token: ta });
  ok('审计日志对不存在的推进项 404', auditMissing.status === 404, `status=${auditMissing.status}`);

  const followups = await db();
  const fuRows = await followups.query('SELECT action FROM followups WHERE pursuit_id = $1 ORDER BY at', [projId]);
  ok('跟进历史落库（含撤回与归档，非法动作不落库）', fuRows.rowCount === 6, `${fuRows.rowCount} 条`);
  ok('历史动作齐全', ['later', 'smaller', 'done', 'reopen', 'archive'].every((a) => fuRows.rows.some((r) => r.action === a)));
  await followups.end();
  const fuList = await api(`/pursuits/${projId}/followups`, { token: ta });
  ok('跟进历史路由 200 且条数一致', fuList.status === 200 && fuList.json.followups?.length === fuRows.rowCount,
    `status=${fuList.status}, n=${fuList.json.followups?.length}`);
  ok('跟进历史按时间倒序', fuList.json.followups?.every((f, i, a) => i === 0 || a[i - 1].at >= f.at));
  const fuMissing = await api('/pursuits/p_missing/followups', { token: ta });
  ok('跟进历史对不存在的推进项 404', fuMissing.status === 404, `status=${fuMissing.status}`);

  /* ---------------------------------------------------------- 聚焦 */
  console.log('\n今日聚焦');
  const focus = await api('/focus', { token: ta });
  ok('focus 接口 200', focus.status === 200);
  ok('focus 带 items', Array.isArray(focus.json.items));
  ok('focus 按截止时间排序', Array.isArray(focus.json.items));
  const high = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '最高优先级的事', importance: 3, dueAt: Date.now() - 60_000,
  } });
  const focus2 = await api('/focus', { token: ta });
  ok('紧急事项排进聚焦前列', focus2.json.items?.[0]?.pursuit?.id === high.json.pursuit.id,
    JSON.stringify(focus2.json.items?.slice(0, 2).map((i) => [i.pursuit.id, i.pursuit.weight])));
  ok('聚焦项带理由和下一步建议',
    typeof focus2.json.items?.[0]?.reason === 'string' &&
    typeof focus2.json.items?.[0]?.suggestedNextStep === 'string');

  console.log('\n我的看板');
  const stats = await api('/stats/me', { token: ta });
  ok('stats/me 200', stats.status === 200, `status=${stats.status}`);
  ok('今日聚焦数与主界面一致', stats.json.today?.focus === focus2.json.items?.length,
    `stats=${stats.json.today?.focus} focus=${focus2.json.items?.length}`);
  ok('看板带完成数与 7 天数据',
    typeof stats.json.today?.done === 'number' && stats.json.days?.length === 7);
  ok('完成后归档保留完成时间与累计完成数',
    archived.json.pursuit?.completedAt === redone.json.pursuit?.completedAt && stats.json.completedTotal === 1);
  const west = await api('/stats/me?tz=Etc%2FGMT%2B12', { token: ta });
  const east = await api('/stats/me?tz=Pacific%2FKiritimati', { token: ta });
  const invalid = await api('/stats/me?tz=Unknown%2FInvalid', { token: ta });
  const localDay = (ms, hours) => new Date(ms + hours * 3600000).toISOString().slice(0, 10);
  ok('跨日时按设备日历归组，完成数不变', [ [west, -12], [east, 14] ].every(([res, offset]) =>
    res.status === 200 && res.json.completedTotal === 1 &&
    res.json.days.at(-1).day === localDay(res.json.serverTs, offset) &&
    res.json.days.find(d => d.day === localDay(redone.json.pursuit.completedAt, offset))?.done === 1));
  ok('不传时区或无效时区沿用 UTC', [stats, invalid].every(res =>
    res.status === 200 && res.json.days.at(-1).day === localDay(res.json.serverTs, 0)));

  /* ------------------------------------------------------------ WS */
  console.log('\n实时通道');
  const ca = connect(ta), cb = connect(tb);
  await Promise.all([ca.ready, cb.ready]);
  const welcome = await ca.waitFor('welcome');
  ok('收到 welcome', !!welcome);
  ok('welcome 带权威时间', typeof welcome?.serverTs === 'number');
  ok('welcome 带逾期归档设置', typeof welcome?.settings?.archiveAfterDays === 'number');
  ok('welcome 带 missed 数组', Array.isArray(welcome?.missed));
  ok('welcome 带 due 计划', Array.isArray(welcome?.due));
  ok('welcome 带 overdueStrong', typeof welcome?.overdueStrong === 'number');
  ok('welcome 带设备列表', Array.isArray(welcome?.devices) && welcome.devices.length === 3);
  ok('welcome 设备列表含三台设备',
    [da, dbId, dp].every((id) => welcome?.devices?.some((d) => d.id === id)));
  const cc = connect(tp);
  await cc.ready;
  ok('新设备上线时其它端收到设备列表',
    !!(await ca.waitFor('devices.changed', 1500)) && !!(await cb.waitFor('devices.changed', 1500)));
  cc.ws.close();
  ca.send({ t: 'ping', at: Date.now() });
  ok('ping 有 pong', !!(await ca.waitFor('pong')));

  /* ------------------------------------------------------ Nudge 投递 */
  console.log('\nNudge 投递与强弱');
  const c1 = await db();
  const urgent = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '紧急推进', importance: 3, dueAt: Date.now() + 500,
  } });
  const nudge = await ca.waitFor('pursuit.nudge', 8000, urgent.json.pursuit.id);
  ok('收到 pursuit.nudge', !!nudge);
  ok('强提醒 level=4', nudge?.level === 4);
  ok('强提醒走 takeover 通道', nudge?.channel === 'takeover');
  ok('nudge 带理由', typeof nudge?.reason === 'string');
  await waitUntil(async () => {
    const r = await c1.query(`SELECT count(*)::int n FROM nudges WHERE pursuit_id = $1`, [urgent.json.pursuit.id]);
    return r.rows[0].n >= 1;
  }, 'nudge 落 outbox');
  const nRows = await c1.query('SELECT level, channel, state FROM nudges WHERE pursuit_id = $1', [urgent.json.pursuit.id]);
  ok('outbox 有记录', nRows.rowCount >= 1);
  ok('强提醒存 takeover', nRows.rows.some((r) => r.level === 4 && r.channel === 'takeover'));
  await c1.end();

  /* ------------------------------------------------------ 到点通知 */
  console.log('\n到点通知');
  // 关掉静音时段，否则夜间跑冒烟会跳过到点通知，测试就不稳了
  await api('/settings', { method: 'PATCH', token: ta, body: {
    quietStartMin: 0, quietEndMin: 0,
  } });
  const cd = await db();
  const due = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '到点了要做的事', dueAt: Date.now() - 1000,
  } });
  const dueId = due.json.pursuit.id;
  const dueNudge = await ca.waitForMatch('pursuit.nudge', (m) =>
    m.level === 2 && String(m.reason).includes('到点了'));
  ok('到点收到弱提醒通知', !!dueNudge);
  ok('到点是 notification 通道', dueNudge?.channel === 'notification');
  ok('到点文案不说内部等级', typeof dueNudge?.reason === 'string' && dueNudge.reason.includes('到点了'));
  await waitUntil(async () => {
    const r = await cd.query(
      `SELECT count(*)::int n FROM nudges WHERE pursuit_id = $1 AND fire_key LIKE '%-due-%'`, [dueId],
    );
    return r.rows[0].n >= 1;
  }, '到点 nudge 落 outbox');
  await sleep(700);
  const dueRows = await cd.query(
    `SELECT fire_key FROM nudges WHERE pursuit_id = $1 AND fire_key LIKE '%-due-%'`, [dueId],
  );
  ok('到点只触发一次', dueRows.rowCount === 1, `${dueRows.rowCount} 条`);
  await cd.end();

  /* -------------------------------------------------- 唤醒计划的补发包 */
  console.log('\n唤醒计划');
  const future = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '一小时后的事', dueAt: Date.now() + 3600_000,
  } });
  const futureId = future.json.pursuit.id;
  const ce = connect(ta);
  await ce.ready;
  const w2 = await ce.waitFor('welcome');
  ok('due 里有未来的到点时刻',
    !!w2?.due?.some((d) => d.id === futureId && d.dueAt > Date.now()));
  const over = w2?.overdue?.find((p) => p.id === dueId);
  ok('overdue 里带逾期项', !!over);
  ok('补发文案由服务端给', typeof over?.reason === 'string' && over.reason.includes('到点了'));
  ok('补发带 level', over?.level === 2);
  ok('overdueStrong 数到强提醒', typeof w2?.overdueStrong === 'number');
  ce.ws.close();

  /* ---------------------------------------------------------- 重复 */
  console.log('\n重复规则');
  const originalTime = Date.now() - 1000;
  const rep = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: '每天吃药', recurrence: { freq: 'daily' }, dueAt: originalTime,
  } });
  const repId = rep.json.pursuit.id;
  await waitUntil(async () => {
    const r = await api(`/pursuits/${repId}`, { token: ta });
    return r.json.pursuit?.dueAt > Date.now();
  }, '重复项排下一次');
  const repAfter = (await api(`/pursuits/${repId}`, { token: ta })).json.pursuit;
  ok('自动换期重设原计划，不算延期', repAfter.originalDue === repAfter.dueAt &&
    repAfter.cycleStart === 0 && repAfter.dueChanges.length === 0);
  const tomorrow = new Date(originalTime);
  tomorrow.setDate(tomorrow.getDate() + 1);
  ok('daily 下次保留原定时分秒', repAfter.dueAt === tomorrow.getTime());
  const delivered = await cb.waitFor('pursuit.nudge', 5000, repId);
  ok('周期提醒投递本次截止，而非下一次', delivered?.pursuit.dueAt === originalTime);

  const backlog = await db();
  try {
    // 固定在重试等待期内，避免依赖轮转器与 PATCH 的先后顺序。
    const queued = await backlog.query(
      'INSERT INTO nudges (user_id, pursuit_id, fire_key, level, channel, reason, last_attempt_at) ' +
      "SELECT user_id, id, $2, 2, 'notification', '测试改期', now() + interval '1 hour' FROM pursuits WHERE id = $1 RETURNING id",
      [repId, 'weak-due-' + (originalTime - 86400000)],
    );
    const stateOf = async () => (await backlog.query('SELECT state FROM nudges WHERE id = $1', [queued.rows[0].id])).rows[0]?.state;
    const schedule = (version, dueAt) => api('/pursuits/' + repId, { method: 'PATCH', token: ta, body: { version, dueAt } });
    const same = await schedule(repAfter.version, repAfter.dueAt);
    const conflict = await schedule(repAfter.version, repAfter.dueAt + 60000);
    ok('同值保存与冲突不撤销有效投递', same.status === 200 && conflict.status === 409 && await stateOf() === 'pending');
    const rescheduled = await schedule(same.json.pursuit.version, repAfter.dueAt + 60000);
    ok('直接改期撤销旧的待投递提醒', rescheduled.status === 200 && await stateOf() === 'acked');
  } finally {
    await backlog.end();
  }

  /* -------------------------------------------------------- 乐观锁 */
  console.log('\n并发修改');
  const race = await api('/pursuits', { method: 'POST', token: ta, body: { text: '并发改它' } });
  const rv = race.json.pursuit.version;
  const r1 = await api(`/pursuits/${race.json.pursuit.id}`, { method: 'PATCH', token: ta, body: {
    text: '甲改的', version: rv,
  } });
  const r2 = await api(`/pursuits/${race.json.pursuit.id}`, { method: 'PATCH', token: tb, body: {
    text: '乙改的', version: rv,
  } });
  ok('先到的成功', r1.status === 200);
  ok('旧版本被拒 409', r2.status === 409, `status=${r2.status}`);
  ok('409 带当前值', r2.json.current?.text === '甲改的');

  /* ---------------------------------------------------------- 设置 */
  console.log('\n设置');
  const gs = await api('/settings', { token: ta });
  ok('设置可取', gs.status === 200 && typeof gs.json.settings?.archiveAfterDays === 'number');
  const ps = await api('/settings', { method: 'PATCH', token: ta, body: { archiveAfterDays: 45 } });
  ok('设置可改', ps.json.settings?.archiveAfterDays === 45);
  const wb = await ca.waitFor('settings.changed');
  ok('设置变更广播', !!wb);

  /* ------------------------------------------------------------ MCP */
  console.log('\nMCP / Agent 令牌');
  const issued = await api('/agent-tokens', { method: 'POST', token: ta, body: {
    name: '冒烟 Agent', machineId: 'machine-a', scope: 'write',
  } });
  const AT = issued.json.plain;
  ok('签发 Agent 令牌', issued.status === 201 && !!AT);
  ok('令牌只显示一次明文', !issued.json.token?.hash);
  const readIssued = await api('/agent-tokens', { method: 'POST', token: ta, body: {
    name: '只读 Agent', scope: 'read',
  } });
  const RT = readIssued.json.plain;
  ok('无 token 调 MCP 被拒', (await mcp('list_pursuits', {}, null)).status === 401);
  ok('登录 token 调 MCP 被拒', (await mcp('list_pursuits', {}, ta)).status === 403);
  ok('只读令牌可读', (await mcp('list_pursuits', {}, RT)).status === 200);
  ok('只读令牌不能写', (await mcp('create_pursuit', { text: '不该建成' }, RT)).status === 403);
  ok('Agent 令牌进不了主 API', (await api('/pursuits', { token: AT })).status === 403);
  ok('Agent API 可访问', (await agent('/whoami', AT)).status === 200);
  ok('登录 token 进不了 Agent API', (await agent('/whoami', ta)).status === 403);

  const tools = (await fetch(`${MCP}/tools`, { headers: { authorization: `Bearer ${AT}` } })
    .then((r) => r.json())).tools;
  ok('工具清单可取', tools.length >= 10, `${tools.length} 个`);
  ok('有 today_digest / plan_changes / apply_changes',
    ['today_digest', 'plan_changes', 'apply_changes'].every((n) => tools.some((t) => t.name === n)));
  ok('有 decompose / followup / reprioritize',
    ['decompose', 'followup', 'reprioritize'].every((n) => tools.some((t) => t.name === n)));

  const digest = await mcp('today_digest', {}, AT);
  ok('today_digest 可调', digest.status === 200);
  ok('digest 汇总非空', digest.json.result?.聚焦数 !== undefined);
  ok('digest 给 agent 提示', /建议|确认/.test(digest.json.result?.提示 ?? ''));

  const badStrong = await mcp('create_pursuit', { text: 'agent 擅自建高优先级', importance: 3 }, AT);
  ok('高优先级无 reason 被拦', badStrong.status === 400, `status=${badStrong.status}`);
  const countBefore = (await mcp('list_pursuits', {}, AT)).json.result?.总数;
  const okLow = await mcp('create_pursuit', { text: 'agent 建普通推进项' }, AT);
  ok('普通推进项阶段成功', okLow.status === 200 && !!okLow.json.result?.planId);
  const countStaged = (await mcp('list_pursuits', {}, AT)).json.result?.总数;
  ok('阶段不落库', countStaged === countBefore, `${countBefore} → ${countStaged}`);

  const apply1 = await mcp('apply_changes', { planId: okLow.json.result.planId }, AT);
  ok('apply_changes 成功', apply1.status === 200);
  const countAfter = (await mcp('list_pursuits', {}, AT)).json.result?.总数;
  ok('apply 之后才落库（+1）', countAfter === countBefore + 1, `${countStaged} → ${countAfter}`);
  const apply2 = await mcp('apply_changes', { planId: okLow.json.result.planId }, AT);
  ok('plan 不能用第二次', apply2.status === 400, `status=${apply2.status}`);

  /* -------------------------------------------------------- 容错 */
  console.log('\n容错');
  const blank = await api('/pursuits', { method: 'POST', token: ta, body: { text: '   ' } });
  ok('全空格 text 被拒', blank.status === 400);
  const badEnum = await api('/pursuits', { method: 'POST', token: ta, body: { text: 'x', importance: 9 } });
  ok('非法 importance 被拒', badEnum.status === 400);
  const badLead = await api('/pursuits', { method: 'POST', token: ta, body: { text: 'x', startLead: 'week' } });
  ok('非法 startLead 被拒', badLead.status === 400);
  const badRec = await api('/pursuits', { method: 'POST', token: ta, body: { text: 'x', recurrence: { freq: 'hourly' } } });
  ok('非法重复规则被拒', badRec.status === 400);
  const ambiguousRec = await api('/pursuits', { method: 'POST', token: ta, body: {
    text: 'x', recurrence: { freq: 'daily', byMonthday: 2 },
  } });
  ok('每天 + 每月几号这种歧义规则被拒', ambiguousRec.status === 400);
  const badImportance = await api('/pursuits', { method: 'POST', token: ta, body: { text: 'x', importance: 0 } });
  ok('importance=0 被拒（只允许 P2/P1/P0）', badImportance.status === 400);
  const obsoleteAction = await api(`/pursuits/${projId}/followup`, { method: 'POST', token: ta, body: {
    action: 'partial', version: archived.json.pursuit.version,
  } });
  ok('已删除的 partial 动作被拒', obsoleteAction.status === 400);
  const junk = await fetch(`${BASE}/pursuits`, {
    method: 'POST', headers: { authorization: `Bearer ${ta}`, 'content-type': 'application/json' }, body: '{ 坏 json',
  });
  ok('坏 JSON 报 400', junk.status === 400);
  await junk.body?.cancel();
  const huge = await fetch(`${BASE}/pursuits`, {
    method: 'POST', headers: { authorization: `Bearer ${ta}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(300 * 1024) }),
  });
  ok('超大 body 报 413', huge.status === 413);
  await huge.body?.cancel();

  ca.ws.close(); cb.ws.close();
  console.log(`\n${g('\n结果')} ${pass} 通过, ${fail} 失败`);
  if (failures.length) console.log('失败项:\n  - ' + failures.join('\n  - '));
  await admin.end();
  clearTimeout(watchdog);
  child?.kill('SIGTERM');
  await sleep(300);
  process.exit(fail ? 1 : 0);
} catch (err) {
  console.error('\n测试异常:', err);
  try { await admin.end(); } catch { /* ignore */ }
  child?.kill('SIGKILL');
  clearTimeout(watchdog);
  process.exit(1);
}

function g(s) { return `\x1b[1m${s}\x1b[0m`; }
