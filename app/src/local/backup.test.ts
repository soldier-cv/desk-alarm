import { describe, expect, it } from 'vitest';
import { decodeBackup, encodeBackup } from './backup';
import { create, empty, followUp } from './model';
import { tick } from './engine';

const now = new Date(2026, 0, 31, 12).getTime();
function fixture() {
  const s = empty();
  s.revision = 42;
  s.meta.settings.sound = 'none';
  const p = create(s, { text: '中文, "测试"\n下一行', strength: 'strong', dueAt: now,
    recurrence: { freq: 'monthly', byMonthday: 31 }, steps: ['步骤'] }, now);
  tick(s, now);
  followUp(s, p, { action: 'later', version: 1, to: now + 600000 }, now);
  return s;
}

describe('本地 JSON 备份', () => {
  it('v1 保留嵌套规则、关联记录和设置，排除数据库修订号', () => {
    const s = fixture();
    const raw = encodeBackup(s);
    const file = JSON.parse(raw);
    expect(file).toMatchObject({ format: 'deskalarm.local', version: 1, exportedAt: expect.any(String) });
    expect(file.state).not.toHaveProperty('revision');
    expect(decodeBackup('\uFEFF' + raw)).toEqual({ version: 1, state: { ...s, revision: 0 } });
  });
  it('读取测试版备份并忽略源数据库修订号', () => {
    const state = fixture();
    expect(decodeBackup(JSON.stringify({ format: 'deskalarm.local.v1', state })).state).toEqual({ ...state, revision: 0 });
  });
  it('旧备份没有审计日志时补为空数组', () => {
    const state = fixture();
    delete (state as { auditLogs?: unknown }).auditLogs;
    const read = decodeBackup(JSON.stringify({ format: 'deskalarm.local', version: 1, exportedAt: new Date().toISOString(), state }));
    expect(read.state.auditLogs).toEqual([]);
  });
  it('拒绝未知协议、损坏文件和缺失所属事项的步骤', () => {
    const file = JSON.parse(encodeBackup(fixture()));
    expect(() => decodeBackup('{')).toThrow('JSON');
    expect(() => decodeBackup(JSON.stringify({ ...file, version: 2 }))).toThrow('版本');
    expect(() => decodeBackup(JSON.stringify({ ...file, format: 'deskalarm.local.v1' }))).toThrow('格式');
    file.state.pursuits = [];
    expect(() => decodeBackup(JSON.stringify(file))).toThrow('所属事项');
  });
});
