/**
 * select-android-apk.sh 反例与正例。
 * 用法：node scripts/select-android-apk-check.mjs
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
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

function makeApk(path, abis) {
  mkdirSync(dirname(path), { recursive: true });
  // 最小 zip：每个 ABI 放一个假 .so
  const entries = [];
  for (const abi of abis) {
    const name = `lib/${abi}/libdesk_alarm.so`;
    const data = Buffer.from(`fake-${abi}`);
    entries.push({ name, data });
  }
  writeFileSync(path, zipStore(entries));
}

// 手写 store-only zip，避免依赖系统 zip 工具写内容。
function zipStore(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // store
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

function run(args, cwd) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', cwd });
}

const base = mkdtempSync(join(tmpdir(), 'select-apk-'));
try {
  console.log('select-android-apk 反例/正例\n');

  // 正例：唯一 universal，双 ABI
  const goodDir = join(base, 'good');
  const goodApk = join(goodDir, 'universal', 'release', 'app-universal-release.apk');
  makeApk(goodApk, ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', goodDir, '--print-sha'], base);
    ok('唯一 universal 双 ABI 选出', r.status === 0, r.stderr);
    const lines = (r.stdout || '').trim().split('\n');
    ok('正例输出路径', lines[0] === goodApk, lines[0]);
    ok('正例输出 SHA256', /^SHA256=[0-9a-f]{64}$/.test(lines[1] || ''), lines[1]);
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

  // 反例：debug 产物
  const dbg = join(base, 'dbg');
  makeApk(join(dbg, 'universal', 'debug', 'app-universal-debug.apk'), ['arm64-v8a', 'armeabi-v7a']);
  {
    const r = run(['--dir', dbg], base);
    ok('debug 产物中止', r.status !== 0, r.stdout);
  }

  // 同文件两次选出的 SHA 一致（模拟验签与上传共用）
  {
    const r1 = run(['--dir', goodDir, '--print-sha'], base);
    const r2 = run(['--dir', goodDir, '--print-sha'], base);
    const s1 = (r1.stdout || '').trim().split('\n')[1];
    const s2 = (r2.stdout || '').trim().split('\n')[1];
    ok('两次选出 SHA 一致', r1.status === 0 && s1 === s2, `${s1} vs ${s2}`);
  }

  // 工作流不再含退回首个 APK 的兜底
  {
    const { readFileSync } = await import('node:fs');
    const wf = readFileSync(join(ROOT, '../.github/workflows/build.yml'), 'utf8');
    ok('工作流调用 select-android-apk.sh', /select-android-apk\.sh/.test(wf));
    ok('工作流不再 head -n1 退回首个 APK', !/APK="\$\(find[^\n]*head -n1\)"/.test(wf) && !/\|\| APK="\$\(find/.test(wf));
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
