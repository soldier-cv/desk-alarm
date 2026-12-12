/**
 * 中文时段词 → 24 小时制的统一换算规则。
 *
 * 独立、无依赖，供 api.ts 的主解析器与 widgets.ts 的时间选择器共用，
 * 避免两套实现规则不一致（历史上「中午3点」「早上12点」两版结果不同）。
 *
 * 规则：
 * - 下午/晚上/傍晚/黄昏/中午：1~11 加 12；12 保持（下午12点=中午12点）；晚上12点归 0。
 * - 凌晨/夜里/上午/早上/早晨/清晨：12 点归 0；其余原值（夜里三点=03:00，不加 12）。
 * - 已是 13~23 的点数保持原值（用户直接说 24 小时制）；无时段词原值（「九点」=09:00）。
 *
 * 注：「今晚/明晚/今早/明早」在 parseInput 入口已归一成「今天晚上」等，这里无需再收。
 */
export function applyPeriod(part: string, hour: number): number {
  if (hour >= 13 && hour <= 23) return hour;
  const even = ['晚上', '晚间', '夜晚', '傍晚', '黄昏'].includes(part);
  const afternoon = part === '下午' || part === '午后';
  const noon = part === '中午' || part === '正午';
  const early = ['凌晨', '夜里', '上午', '早上', '早晨', '清晨'].includes(part);
  if (even) {
    if (hour === 12) return 0;
    if (hour >= 1 && hour <= 11) return hour + 12;
    return hour;
  }
  if (afternoon || noon) {
    if (hour >= 1 && hour <= 11) return hour + 12;
    return hour;
  }
  if (early && hour === 12) return 0;
  return hour;
}
