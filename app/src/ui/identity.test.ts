import { describe, expect, it } from 'vitest';
import { avatar, avatarTone } from './identity';

describe('账号头像', () => {
  it('固定账号色，改名只改变首字', () => {
    expect(avatarTone('u_1')).toBe('clay');
    expect(avatar('u_1', 'ren')).toContain('>R</span>');
    expect(avatar('u_1', '陈一')).toBe(avatar('u_1', 'ren').replace('>R<', '>陈<'));
    expect(new Set(['u_1', 'u_2', 'u_3', 'u_4'].map(avatarTone)).size).toBe(4);
  });

  it('本地默认暖橙，首字安全显示', () => {
    expect(avatarTone()).toBe('apricot');
    expect(avatar(undefined, ' ')).toContain('>?</span>');
    expect(avatar('id', '  𠮷野')).toContain('>𠮷</span>');
    expect(avatar('id', '<test>')).toContain('>&lt;</span>');
  });
});
