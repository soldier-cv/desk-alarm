import './identity.css';

const tones = ['apricot', 'honey', 'rose', 'clay'] as const;

export function avatarTone(id?: string) {
  // 固定顺序与算法，避免升级或换设备后已有账号变色。
  let hash = 0;
  for (const c of id ?? '') hash = (Math.imul(hash, 31) + c.codePointAt(0)!) >>> 0;
  return tones[hash % tones.length];
}

export function avatar(id: string | undefined, name: string) {
  const initial = (Array.from(name.trim())[0] ?? '?').toUpperCase()
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<span class="account-avatar" data-tone="${avatarTone(id)}" aria-hidden="true">${initial}</span>`;
}
