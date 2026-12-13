import { z } from 'zod';
import { validated, type State } from './model';

const format = 'deskalarm.local';
const version = 1;
const envelope = z.object({ format: z.string(), version: z.int().positive(), exportedAt: z.iso.datetime({ offset: true }) });

export function encodeBackup(snapshot: State) {
  const { revision: _, ...state } = validated(snapshot);
  return JSON.stringify({ format, version, exportedAt: new Date().toISOString(), state });
}

function readV1(state: unknown) {
  const data = z.looseObject({}).parse(state);
  return validated({ ...data, revision: 0 });
}

export function decodeBackup(raw: string) {
  let file: unknown;
  try {
    file = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('无法解析 JSON，请检查备份文件是否完整');
  }
  const data = z.looseObject({ format: z.string() }).parse(file);
  if (data.format === 'deskalarm.local.v1' && !('version' in data)) {
    return { version: 1, state: readV1(data.state) };
  }
  if (data.format !== format) throw new Error('不支持此备份格式');
  switch (data.version) {
    case 1:
      envelope.parse(data);
      return { version: 1, state: readV1(data.state) };
    default:
      throw new Error('不支持此备份版本，请检查文件或更新应用');
  }
}
