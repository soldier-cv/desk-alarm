/** v2 临时验证：跨用户隔离 + 设备随用户走 + 看板接口。跑完清掉测试用户 */
const BASE = process.env.BASE ?? 'http://127.0.0.1:8091';
const USER = 'admin';
const PASS = process.env.ADMIN_PASSWORD ?? 'admin123456';

async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const ok = (n, c, x = '') => {
  if (!c) process.exitCode = 1;
  console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${c || !x ? '' : ' ' + x}`);
};
const login = (username, password, machineId) => call('/auth/login', {
  method: 'POST',
  body: { username, password, deviceName: 'iso-check', platform: 'windows', machineId },
});

const setupState = await call('/setup/status');
if (setupState.json.needed) {
  const s = await call('/setup', { method: 'POST', body: {
    username: USER, password: PASS, confirmPassword: PASS,
  } });
  ok('初始化管理员', s.status === 201, s.status);
}
const admin = await login(USER, PASS, 'iso-admin');
ok('管理员登录', admin.status === 200 && !!admin.json.token, admin.json.error ?? '');

const suffix = Date.now();
const aliceName = `iso-alice-${suffix}`;
const created = await call('/admin/users', {
  method: 'POST', token: admin.json.token,
  body: { username: aliceName, password: 'alice-pass-123', confirmPassword: 'alice-pass-123' },
});
ok('管理员创建用户', created.status === 201, JSON.stringify(created.json).slice(0, 120));
const aliceId = created.json.user?.id;

const alice = await login(aliceName, 'alice-pass-123', `iso-machine-${suffix}`);
ok('新用户登录', alice.status === 200 && !!alice.json.token, alice.json.error ?? alice.status);

const text = `隔离测试-${suffix}`;
const mine = await call('/pursuits', {
  method: 'POST', token: alice.json.token, body: { text },
});
ok('Alice 建推进项', mine.status === 201, JSON.stringify(mine.json).slice(0, 100));

const adminList = await call('/pursuits', { token: admin.json.token });
ok('管理员看不到 Alice 的推进项',
  !(adminList.json.pursuits ?? []).some((p) => p.text === text));

const aliceList = await call('/pursuits', { token: alice.json.token });
ok('Alice 看得到自己的推进项', (aliceList.json.pursuits ?? []).some((p) => p.text === text));

const cross = await call(`/pursuits/${mine.json.pursuit?.id}`, { token: admin.json.token });
ok('管理员按 id 也读不到 Alice 的推进项', cross.status === 404, `status=${cross.status}`);

const adminDevices = await call('/devices', { token: admin.json.token });
const aliceDevices = await call('/devices', { token: alice.json.token });
ok('设备列表按用户隔离',
  aliceDevices.json.devices?.length === 1 &&
  !(adminDevices.json.devices ?? []).some((d) => d.id === aliceDevices.json.devices?.[0]?.id));

// 设备随用户走：同一 machine-id 切到另一个用户
const bobName = `iso-bob-${suffix}`;
const bobCreated = await call('/admin/users', {
  method: 'POST', token: admin.json.token,
  body: { username: bobName, password: 'bob-pass-123', confirmPassword: 'bob-pass-123' },
});
ok('创建第二个用户', bobCreated.status === 201, bobCreated.json.error);
const bob = await login(bobName, 'bob-pass-123', `iso-machine-${suffix}`);
ok('同机换人登录成功', bob.status === 200, bob.json.error ?? bob.status);
ok('设备 ID 被复用', !!bob.json.device?.id && bob.json.device.id === alice.json.device?.id);
const oldToken = await call('/pursuits', { token: alice.json.token });
ok('旧用户会话在同一设备切换后失效', oldToken.status === 401, `status=${oldToken.status}`);
const bobDevices = await call('/devices', { token: bob.json.token });
ok('设备归属切到新用户', bobDevices.json.devices?.some((d) => d.id === bob.json.device.id));

const overview = await call('/admin/overview', { token: admin.json.token });
ok('看板接口可用', overview.status === 200 && overview.json.pursuits !== undefined &&
  overview.json.engine !== undefined, JSON.stringify(overview.json).slice(0, 160));

const hz = await fetch(`${BASE}/healthz`).then((r) => r.json());
ok('API 直接对外、健康检查可用', hz?.ok === true && hz?.db === true, JSON.stringify(hz));

// 清理
if (aliceId) await call(`/admin/users/${aliceId}`, { method: 'DELETE', token: admin.json.token });
const bobId = bobCreated.json.user?.id;
if (bobId) await call(`/admin/users/${bobId}`, { method: 'DELETE', token: admin.json.token });
console.log('\n完成');
