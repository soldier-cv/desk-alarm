import { describe, expect, it } from 'vitest';
import {
  describeDownloadProgress,
  formatBytes,
  normalizeSource,
  sourceOfUrl,
  type UpdateDownloadProgress,
} from './about';

describe('about update source & progress', () => {
  it('identifies Gitee and GitHub from download URLs', () => {
    expect(sourceOfUrl('https://gitee.com/huaxudong/desk-alarm/releases/download/v2.7.0/a.exe')).toBe('Gitee');
    expect(sourceOfUrl('https://foruda.gitee.com/assets/a.exe')).toBe('Gitee');
    expect(sourceOfUrl('https://github.com/soldier-cv/desk-alarm/releases/download/v2.7.0/a.exe')).toBe('GitHub');
    expect(sourceOfUrl('https://release-assets.githubusercontent.com/a.exe')).toBe('GitHub');
    expect(sourceOfUrl('https://evilgitee.com/a.exe')).toBe('');
    expect(sourceOfUrl('')).toBe('');
  });

  it('normalizes source preferring explicit downloadSource over manifest source', () => {
    expect(normalizeSource('GitHub', 'Gitee', 'https://gitee.com/x')).toBe('GitHub');
    expect(normalizeSource('', 'Gitee', 'https://github.com/soldier-cv/desk-alarm/releases/download/v2.7.0/a.apk')).toBe('GitHub');
    expect(normalizeSource('', 'GitHub（镜像落后）', '')).toBe('GitHub');
    expect(normalizeSource('', 'Gitee', '')).toBe('Gitee');
  });

  it('formats byte sizes cleanly', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(15 * 1024 * 1024 + 512 * 1024)).toBe('15.5 MB');
  });

  it('describes determinate and indeterminate download stages with source', () => {
    const base: UpdateDownloadProgress = {
      stage: 'downloading',
      source: 'Gitee',
      version: '2.7.1',
      downloaded: 5 * 1024 * 1024,
      total: 20 * 1024 * 1024,
      percent: 25,
    };
    expect(describeDownloadProgress(base)).toEqual({
      label: '正在从 Gitee 下载 v2.7.1…',
      metric: '25% · 5.0 MB / 20.0 MB',
      percent: 25,
      indeterminate: false,
    });

    expect(describeDownloadProgress({ ...base, total: null, percent: null, source: 'GitHub' })).toEqual({
      label: '正在从 GitHub 下载 v2.7.1…',
      metric: '已下载 5.0 MB',
      percent: null,
      indeterminate: true,
    });

    expect(describeDownloadProgress({
      ...base,
      stage: 'switching',
      source: 'GitHub',
      message: 'Gitee 下载失败，正在切换到 GitHub…',
    })).toEqual({
      label: 'Gitee 下载失败，正在切换到 GitHub…',
      metric: '',
      percent: null,
      indeterminate: true,
    });

    expect(describeDownloadProgress({
      ...base,
      stage: 'verifying',
      message: '下载完成，正在校验签名…',
    })).toEqual({
      label: '下载完成，正在校验签名…',
      metric: '',
      percent: null,
      indeterminate: true,
    });
  });
});
