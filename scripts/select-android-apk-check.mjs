/**
 * select-android-apk.sh 反例与正例。
 * 用法：node scripts/select-android-apk-check.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(ROOT, 'select-android-apk.sh');

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}  ${detail}`); }
};

function makeApk(path, abis, libName = 'libdeskalarm_lib.so') {
  mkdirSync(dirname(path), { recursive: true });
  const entries = [];
  for (const abi of abis) {
    const name = `lib/${abi}/${libName}`;
    const data = Buffer.from(`fake-${abi}-${libName}`);
    entries.push({ name, data });
  }
  writeFileSync(path, zipStore(entries));
}

function zipStore(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, nameBuf, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc32(data), 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralStart = offset;
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, centralBuf, end]);
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:/`);

function resolveBash() {
  if (process.platform !== 'win32') return 'bash';
  for (const cand of [
    process.env.GIT_BASH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ]) {
    if (cand && existsSync(cand)) return cand;
  }
  return 'bash';
}
const BASH = resolveBash();

function run(args, cwd) {
  const toBash = (s) => (process.platform === 'win32' ? s.replace(/\\/g, '/') : s);
  return spawnSync(BASH, [toBash(SCRIPT), ...args.map(toBash)], { encoding: 'utf8', cwd });
}

const base = mkdtempSync(join(tmpdir(), 'select-apk-'));
try {
  console.log('select-android-apk 反例/正例\n');

  // 正例：唯一 universal，双 ABI + 核心 Rust 库 + 真值 SHA-256
  const goodDir = join(base, 'good');
  const goodApk = join(goodDir, 'universal', 'release', 'app-universal-release.apk');
  makeApk(goodApk, ['arm64-v8a', 'armeabi-v7a']);
  const expectedSha = createHash('sha256').update(readFileSync(goodApk)).digest('hex');
  {
    const r = run(['--dir', goodDir, '--require-lib', 'libdeskalarm_lib.so', '--print-sha'], base);
    ok('唯一 universal 双 ABI + 核心库选出', r.status === 0, r.stderr);
    const lines = (r.stdout || '').trim().split(/\r?\n/);
    ok('正例输出路径', normPath(lines[0]).toLowerCase() === normPath(goodApk).toLowerCase(), lines[0]);
    ok('正例输出真实 SHA256 一致', lines[1] === `SHA256=${expectedSha}`, `${lines[1]} vs SHA256=${expectedSha}`);
  }

  // 正例：父目录含 debug（如工作区路径含 debug-ci）不应误杀合法 release 包
  const debugParent = join(base, 'debug-ci', 'outputs');
  const debugParentApk = join(debugParent, 'universal', 'release', 'app-universal-release.apk');
  makeApk(debugParentApk, ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', debugParent, '--require-lib', 'libdeskalarm_lib.so'], base);
    ok('父目录含 debug 不误杀 release 包', r.status === 0, r.stderr);
  }

  // 正例：同目录含 unsigned 产物时自动过滤，只选出已签名 release
  const withUnsigned = join(base, 'mixed-sig');
  makeApk(join(withUnsigned, 'universal', 'release', 'app-universal-release.apk'), ['arm64-v8a', 'armeabi-v7a']);
  makeApk(join(withUnsigned, 'universal', 'release', 'app-universal-release-unsigned.apk'), ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', withUnsigned], base);
    ok('忽略 unsigned 仅选已签名包', r.status === 0 && /app-universal-release\.apk$/i.test((r.stdout || '').trim()), r.stdout || r.stderr);
  }

  // 正例：路径含空格
  const spaceDir = join(base, 'dir with space');
  makeApk(join(spaceDir, 'universal', 'release', 'app-universal-release.apk'), ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', spaceDir], base);
    ok('路径含空格正常选出', r.status === 0, r.stderr);
  }

  // 反例：父目录含 universal，但内部只有 arm64 单架构包（不得绕过）
  const fakeParent = join(base, 'universal', 'outputs');
  makeApk(join(fakeParent, 'arm64', 'release', 'app-arm64-release.apk'), ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', fakeParent], base);
    ok('父目录含 universal 不得绕过单架构限制', r.status !== 0, r.stdout);
  }

  // 反例：仅有 arm64 单架构包，没有 universal 目录
  const onlyArm = join(base, 'only-arm');
  makeApk(join(onlyArm, 'arm64', 'release', 'app-arm64-release.apk'), ['arm64-v8a']);
  {
    const r = run(['--dir', onlyArm], base);
    ok('仅有单架构包时中止', r.status !== 0, r.stdout);
    ok('仅有单架构包时提示禁止退回', /禁止退回/.test(r.stderr || ''), r.stderr);
  }

  // 反例：多个 universal 候选
  const multi = join(base, 'multi');
  makeApk(join(multi, 'universal', 'release', 'a.apk'), ['arm64-v8a', 'armeabi-v7a']);
  makeApk(join(multi, 'universal', 'release', 'b.apk'), ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', multi], base);
    ok('多个候选时中止', r.status !== 0, r.stdout);
    ok('多个候选时点名', /多个候选/.test(r.stderr || ''), r.stderr);
  }

  // 反例：路径是 universal，但包内缺 armeabi-v7a
  const missAbi = join(base, 'miss-abi');
  makeApk(join(missAbi, 'universal', 'release', 'app.apk'), ['arm64-v8a']);
  {
    const r = run(['--dir', missAbi], base);
    ok('漏掉声明 ABI 时中止', r.status !== 0, r.stdout);
    ok('漏 ABI 提示', /armeabi-v7a/.test(r.stderr || ''), r.stderr);
  }

  // 反例：双 ABI 存在第三方 .so，但缺少 Rust 核心库 libdeskalarm_lib.so
  const wrongLib = join(base, 'wrong-lib');
  makeApk(join(wrongLib, 'universal', 'release', 'app.apk'), ['arm64-v8a', 'armeabi-v7a'], 'libc++_shared.so');
  {
    const r = run(['--dir', wrongLib, '--require-lib', 'libdeskalarm_lib.so'], base);
    ok('缺核心 Rust 库 libdeskalarm_lib.so 时中止', r.status !== 0 && /libdeskalarm_lib\.so/.test(r.stderr || ''), r.stderr || r.stdout);
  }

  // 反例：debug 产物（含大写 Debug 目录）
  const dbg = join(base, 'dbg');
  makeApk(join(dbg, 'universal', 'Debug', 'app-universal-Debug.apk'), ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', dbg], base);
    ok('debug 产物（不区分大小写）中止', r.status !== 0, r.stdout);
  }

  // 工作流已接入 CI 且不再含退回首个 APK 的兜底
  {
    const wf = readFileSync(join(ROOT, '../.github/workflows/build.yml'), 'utf8');
    ok('工作流调用 select-android-apk.sh 且核对核心库', /select-android-apk\.sh[^\n]*--require-lib\s+libdeskalarm_lib\.so/.test(wf));
    ok('工作流 checks job 接入 select-android-apk-check.mjs', /select-android-apk-check\.mjs/.test(wf));
    ok('工作流不再 head -n1 退回首个 APK', !/APK="\$\(find[^\n]*head -n1\)"/.test(wf) && !/\|\| APK="\$\(find/.test(wf));
  }
} finally {
  try { rmSync(base, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
