# 提前进入视野（startLead）设计稿

> 状态：评审后定稿。产品视角 + 用户视角分析已汇总，独立评审的 P0 已全部吸收；本文是开发依据。

## 一句话定位

让需要提前准备的事，从设定起**安静地出现在今日页底部的索引条带里**；到点仍按原来的强弱规则提醒。**不产生第二个提醒时钟，不发开工通知。**

## 1. 数据模型

- 只加一个字段 `startLead`，类型 `StartLead = 'due' | 'd1' | 'd3' | 'd7' | 'now'`：
  - `due`（默认）：只在截止当天进入今日
  - `d1` / `d3` / `d7`：截止前 1 / 3 / 7 天进入今日
  - `now`：从创建时刻起进入今日
- 派生 `startAt`：`due` → `dueAt`；`d1/d3/d7` → `dueAt - N 天`；`now` → `createdAt`。**不落库为第二个时间戳。**
- **服务端调度不读 `startLead` / `startAt`**：`drive.ts` 的 tick、nudge 的 `fireKey`、复催、`archiveAfterDays`、`weekly_plan` 一律只看 `dueAt`。唯一例外是 `later` / `smaller` 重设 `dueAt` 时，把已开工项的 `startLead` 提升为 `now`，用于保持条带成员资格；这不产生 nudge。
- 跟随规则：**除「现在就开始」外，四种取值都随 `dueAt` 移动**；`now` 锚定 `createdAt`，不随截止移动。
- 延期 / 拆小重设 `dueAt` 时：若该条已开工（`startAt <= now`），服务端自动把 `startLead` 提升为 `now`，保持「不撤销关注」。
- `dueAt = null` 时：`d1/d3/d7` 视为 `now`（没有终点可倒推）。
- 克隆：`startLead` 重置为 `due`（与克隆清截止一致）。
- 不加「推进方式」字段：它不改变调度、分组、动作、统计；结构由 `p.steps.length` 派生。
- 阶段节点 = 多条独立推进项 + 同一 `project` 标签。无继承、无父级完成、步骤不自带截止时间。
- 静音时段只影响 `dueAt` 到点的投递；`startAt` 不产生任何 nudge，条带在静音时段照常显示。

## 2. 今日视图

- 主列表**仍严格按 `dueAt` 过滤**：逾期 + 今天到期，规则不变。
- 底部一条**紧凑索引条带**，不叫第三分组：
  - 标题「在推进（N）· 今天不提醒」，中性灰，上方一条分隔线；不进侧栏角标、不用红/绿、不参与临近度动画。
  - **成员资格（唯一谓词）**：`未完成 && startAt <= now && (dueAt === null || dueAt > 今天 23:59)`。`dueAt <= 今天` 的条目只进主列表，不进条带。
  - 最多 3 条，按 `dueAt` 升序；超出显示「还有 N 条，去计划按日期查看」。
  - 行内容：`到期 11/30 09:00（还有 7 天）` 或 `距开工 3 天`（仅 `startAt > now` 的计划页提示）；标题；只读步骤进度；动作沿用 `完成 / 延期 / 拆小`。
  - 条带**专用渲染器**：不套 `warmthOf` / `rowHtml` / `entryHtml`，进度条中性化。
  - 跨零点只在既有重绘周期做成员判定，不触发暖度动画。
  - 首次出现给一条可关闭的 inline 说明，看过一次不再显示。
- **去重**：`todayBridge` / `todayTail` / `counts.week` 必须排除已在条带中的条目并重算 N，否则角标、条带数、桥接数三处对不上。
- 侧栏角标只算今天需处理的事项；保留「计划」导航项（不再单列「全部待办」）。
- 副标题恢复「今天到期或已逾期，按截止时间从近到远」。
- 底部链接恢复「后面 7 天还有 N 件」。

## 3. 计划视图

- 项目卡恢复「下一个 <日期>」+「该标签下 N 条，完成 M 条」；**删除**「进行中 / 未开始」状态和「开工 → 完成」区间。
- 不画阶段时间线（甘特化）。同标签条目只读列出，标题「论文 · 3 条独立条目」，不出现任何进度聚合暗示。
- 每条独立项有自己的截止时间，互不影响；没有「项目完成」状态。
- 计划页条目时间旁可显示 `距开工 N 天`（与 §5 格式一致），不发明新词。
- 桌面计划角标沿用 `counts.todo`，移动端沿用 `c.week`（两者语义不同：全部未完成 / 未来 7 天），在代码注释中写明，不强行统一。

## 4. 编辑器（现有编辑器 + 一个字段，不是新页面）

- 字段紧跟「截止时间」之后，标签「提前出现在今日」，提示「不产生额外提醒；到期仍按原规则提醒」。
- 选项：`只在截止当天`（默认）/ `提前 1 天` / `提前 3 天` / `提前 1 周` / `现在就开始`。
- 附加说明：「除『现在就开始』外都随截止时间移动；『现在就开始』固定在创建时刻。」
- 别名统一：仍叫「截止时间」，不叫「完成期限」；项目字段保留「只用于计划页汇总，不额外提醒」。
- 不复述「推进方式」；阶段结构由步骤清单和同标签条目表达，不在详情里制造父子幻觉。

## 5. 文案契约（消除二义性）

全端唯一格式串：

| 场景 | 格式 |
|---|---|
| 到点 / 逾期 | `逾期 N 天` / `今天 HH:mm` / `明天 HH:mm` |
| 条带 / 计划条目 | `到期 <日期> <HH:mm>（还有 N 天）` |
| 未到开工日 | `距开工 N 天` |

禁止裸写「还剩 N 天」「准备期」「进行中」「未开始」。

术语表：

| 词 | 定义 |
|---|---|
| 未开工 | `startAt > now` |
| 已开工 | `startAt <= now` 且未完成 |
| 已完成 | `status === 'done'` |
| 「在推进」 | 今日页底部索引条带的名字，不是状态字段 |

历史 `partial` 记录仍按 `reminder-model.md` 显示「推了一点（未完成）」，作为 carve-out 不受上述状态词约束。

保存回执：`已保存「X」· 截止 <日期时间> · 已加入今日「在推进」，今天不提醒。[查看这条]`。「今天不提醒」仅在 `dueAt > 今天 23:59` 时输出；链接打开该条详情，不无脑跳计划页。移动端无链接 toast 降级。

## 6. 移动端

- 不新增第 6 个 tab；今日页同样使用索引条带。
- 行内至少保留一个主操作「完成」；一行最多「一个时间 + 一个状态 + 标题 + 进度条」，其余进详情。
- 快速记 Sheet 加独立 toggle「+ 现在开始推进」（不复用 `data-append` 文本追加机制），随 `api.create` 传 `startLead:'now'`。
- toast 写明「已加入今日『在推进』，今天不提醒」，并条件化。
- 新字段并入现有「提醒类型与截止」组，不新开页面。

## 7. 实现影响（P0-4）

- `server/src/schema.pg.sql`：加 `start_lead text NOT NULL DEFAULT 'due'`，附幂等 `ALTER TABLE pursuits ADD COLUMN IF NOT EXISTS start_lead text`。
- `shared/types.ts`：`StartLead` 类型、`Pursuit.startLead`、`CreatePursuitRequest` / `UpdatePursuitRequest` 可选字段、`ServerMessage` 无需新增（整条 Pursuit 广播即可跨端同步）。
- `server/src/repo/pursuits.ts`：`PursuitRow` 加列、`mapPursuit` 映射、`create` / `update` / `clone` 带上；变更走 `version` 乐观锁，与 `dueAt` 同批保存。
- `server/src/mcp/tools.ts` + `agent-api`：`create_pursuit` 与更新/批处理支持 `startLead`，默认 `due`，不因文本推断。
- `app/src/api.ts`：新增唯一派生函数 `advanceStrip(list, now): { shown, more }`；`countsOf.today` 与 `groupForView(today)` 不动（`align-check.mjs` 有正则盯着）。
- `app/src/ui/main.ts` / `mobile.ts`：条带专用渲染；`flash()` 扩展为可带 `pursuitId` 打开详情。
- 服务端调度不读新字段（延期/拆小时的关注提升除外），静音与到点规则不变。

## 8. 验证

- 客户端：`npm test`、`npx tsc --noEmit`、`npx vite build`、`node scripts/contrast.mjs`
- 服务端：`npm run smoke`、`npm run e2e`、`npm run repeat`
- 一致性：`node scripts/align-check.mjs`
- 用例：条带条目不重复出现在桥接卡；`now` 锚定创建时刻；延期后仍留在条带；克隆重置 `due`；MCP 创建默认 `due`；静音时段条带照常显示。
- 截图走查：今日空 / 非空、计划、编辑器、移动端，确认无二义性文案。
