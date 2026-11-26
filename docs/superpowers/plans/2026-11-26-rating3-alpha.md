# 龙蛆分 3.0 alpha 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 做出 2.5.0-alpha.1：单局 Rating（不看 ELO、按本局构成调整、含战局摆动）和龙蛆分 3.0（Rating 减 ELO 预期后卡尔曼汇总），参数用现有数据临时拟合。

**Architecture:** 纯逻辑放 `src/shared/dragon/rating/`，参数在 `rating3.json`，由 `scripts/fit-rating3.ts` 用同一套函数拟合。主进程在入库和玩家卡片时调用，补拉的单局存进新表 `sample_match`。界面在复盘页、对局档案、玩家卡片显示新分数，alpha 期间并排显示旧版龙蛆分。

**Tech Stack:** TypeScript、Vitest、Electron、React、node-sqlite3-wasm。

**Spec:** [docs/superpowers/specs/2026-11-26-rating-3.0-design.md](../specs/2026-11-26-rating-3.0-design.md)

## Global Constraints

- 纯逻辑不依赖 Electron；新 IPC 要改 `ipc.ts`、`main/ipc/index.ts`、`preload/index.ts` 三处。
- 不对现有文件跑 `prettier --write`。
- 界面写「蛆」，不写「区」；标签用短语，不用比喻和口语。
- 改了评分规则提高 `SCORE_VERSION`（5 → 6）。
- μ、σ 用未加权的数据拟合；摧毁、保存按现有 `tradeMult` 加权。
- 权重：摆动 0.30、摧毁 0.32、伤害 0.10、保存 0.18、有效出兵 0.10；单局 Rating 标准差 0.30，平均 1.00；龙前 20%、蛆后 20%。
- 补拉每人最多 3 局，遇到 `BlockedError` 停止本次补拉；补拉的局不进 `match` 表。
- 版本号 `2.5.0-alpha.1`；推送标签前先问用户。

## Review Focus

- 自定义局 / 没有 ELO 的局：Rating 照算（不看 ELO），龙蛆分跳过这类局。
- 有人掉线（4v5）：胜率模型按在线人数，掉线的人记离开造成的胜率下降，不进全场人均。
- 单位数据缺失或 `StartTime` 为 0：摆动返回 null，Rating 退回没有摆动的四项（权重按比例放大）。
- 非 5v5 的排位（1v1、3v3）：胜率模型和分项照算，人数差按在线人数。
- 本地库里同一局既在 `match` 又在 `sample_match`：只算一次。

---

### Task 1: 参数文件和类型

**Files:**
- Create: `src/shared/dragon/rating/model3.ts`、`src/shared/dragon/rating/rating3.json`（先放探针得到的临时值）

**Interfaces:**
- Produces: `RATING3: Rating3Model`；`type SubKey = 'swing' | 'des' | 'dmg' | 'save' | 'eff'`；`type StyleKey = 'front' | 'air' | 'arty' | 'mixed'`；
  `Rating3Model = { winProb: { edges: number[]; bL: number[]; bN: number }; subs: Record<SubKey, { mu: RoleShare; sigma: RoleShare }>; weights: Record<SubKey, number>; center: number; scale: number; q: number[]; marks: { dragon: number; qu: number }; effDmgMin: number; simple: { names: string[]; coef: number[]; resSd: number }; dragon: { g0: number; g1: number; g2: number; sd: number }; kalman: { P0: number; r: number; rFull: number; shortMin: number }; playerPct: number[]; meta: Record<string, unknown> }`

- [ ] 写类型和 JSON，`npm run typecheck` 通过，提交。

### Task 2: 胜率模型和战局摆动

**Files:**
- Create: `src/shared/dragon/rating/winprob.ts`、`swing.ts`、`swing.test.ts`

**Interfaces:**
- Produces: `winProbA(tMin: number, lossDiffK: number, nDiff: number): number`；
  `computeSwing(mi: MatchInfo, o: { winnerTeam: number | null; leaveAt: Map<string, number>; unitMap?: UnitMap }): SwingResult | null`，
  `SwingResult = { byPlayer: Record<string, number>; curve: { t: number; p: number }[]; events: SwingEvent[]; preEnd: number }`，
  `SwingEvent = { t: number; pid: string; team: number; unitId: number; value: number; before: number; after: number }`

- [ ] 测试：`swing sums to S − 0.5 per team`（两队之和互为相反数，误差 < 1e-9）；`winProbA is monotonic in loss diff`；`returns null without StartTime`；`leaver is charged for the drop`。
- [ ] 实现：损失按本人损失分缩放单位基础价格；阵亡方全额，击杀方按摧毁分占比；剩余部分胜方 2/1/1 份（正摆动 / 占点 / 终局存活兵力），负方平分在线的人。
- [ ] `npm test` 通过，提交。

### Task 3: 分项和 Rating

**Files:**
- Create: `src/shared/dragon/rating/rating.ts`、`rating.test.ts`

**Interfaces:**
- Consumes: Task 2 `computeSwing`；`tradeMult`、`rolesFromUnits`（现有）。
- Produces: `styleOf(r: RoleShare): StyleKey`（空军 ≥ 40%、炮兵 ≥ 25%、正面 ≥ 65%，依次判断）；
  `rawSubs(mi, o: { winnerTeam; inactive: Set<string>; leaveAt; unitMap? }): { raw: Record<string, RawSubs>; swing: SwingResult | null }`；
  `rateFromRaw(x: RawSubs, roles: RoleShare): { rating: number; pct: number; z: Partial<Record<SubKey, number>> }`；
  `markOfRating(r: number): Mark`；
  `RawSubs = { swing: number | null; des: number; dmg: number | null; save: number; eff: number | null; effRate: number | null }`

- [ ] 测试：`average-ish player rates near 1.00`（x 等于 μ 时 Rating = 1 + scale·(0 − center)）；`missing swing renormalises weights`；`styleOf picks air before arty before front`；`marks follow thresholds`。
- [ ] 实现并通过测试，提交。

### Task 4: 简版和龙蛆分 3.0

**Files:**
- Create: `src/shared/dragon/rating/simple.ts`、`dragon3.ts`、`dragon3.test.ts`；Modify: `src/shared/dragon/index.ts`（导出）、`src/shared/dragon/score.ts`（`DragonRow`、`DragonScore` 加可选字段）

**Interfaces:**
- Produces: `simpleX(entry: MatchEntry, stbid: string, roles: RoleShare): number[] | null`（顺序同 `RATING3.simple.names`）；
  `computeDragon3(input: { stbid; matches: MatchEntry[]; full: Record<string, MatchInfo>; categoryPreferences?; highlightUnits? }): DragonScore | { error: 'noRated'; stbid: string }`，
  在 `DragonScore` 上加 `v3?: { avgRating: number; fullCount: number; byStyle: Partial<Record<StyleKey, { n: number; avg: number }>>; legacy: { value: number; tier: string } }`，`DragonRow` 加 `rating?: number; full?: boolean; style?: StyleKey`。
- [ ] 测试：`full match beats simple when available`（同一局有完整数据时 `full: true`）；`expected rating rises with gap`；`no rated matches → error`；`legacy value equals computeDragonScore value`。
- [ ] 实现：每局 d = (Rating − (g0 + g1·gapN + g2·(E − 0.5))) / sd；卡尔曼按完整 / 简版用不同的 R；值 = `to10(pctOf(m, playerPct))`，档位用现有 `tierOf`。
- [ ] 通过测试，提交。

### Task 5: 拟合脚本

**Files:**
- Create: `scripts/fit-rating3.ts`

- [ ] 读 `BA_DATA_DIRS`（逗号分隔）里的 `m-*.json`、`pm-*.json`、`ap-*.json`；拟合胜率模型（逻辑回归，每局每分钟一行）、有效出兵门槛（全体平均有效率最接近 70%）、各分项 μ/σ（按兵种占比的岭回归和方差回归）、center/scale/q/marks、简版回归、龙蛆分 g 和 sd、卡尔曼 P0/r（一步预测似然，网格搜索）、玩家百分位表。
- [ ] `npx vite-node -c vitest.config.ts scripts/fit-rating3.ts --write` 写回 `rating3.json`，打印各风格平均 Rating，提交。

### Task 6: 入库和复盘数据

**Files:**
- Modify: `src/shared/dragon/score.ts`（`analyzeMatch` 给每人加 `rating`、`ratingPct`、`ratingMark`、`ratingZ`、`style`，返回 `swing`）、`src/shared/match/report.ts`（报告带出这些字段和 `winProb`）、`src/main/services/db.ts`（`match_player.rating` 列、`sample_match` 表）、`src/main/services/matchImport.ts`（存 rating，`SCORE_VERSION = '6'`）、`src/main/ipc/index.ts`（档案查询带 rating）

- [ ] `npm test`（含对拍测试）通过，提交。

### Task 7: 玩家卡片和补拉

**Files:**
- Modify: `src/main/services/players.ts`（`loadDragon` 改用 `computeDragon3`，从 `match.raw` 和 `sample_match.raw` 取完整数据；新增 `loadSamples(card)`）、`src/main/services/query.ts`（第三轮）、`src/main/services/config.ts` 和 `src/shared/ipc.ts`（`sampleFullMatches: true`）

- [ ] 补拉：取卡片最近 3 局里两张表都没有的 fid，逐个 `client.matchById`，存 `sample_match`；`BlockedError` 时本轮停止；拉到后重算龙蛆分。
- [ ] `npm run typecheck` 通过，提交。

### Task 8: 界面

**Files:**
- Create: `src/renderer/src/features/report/WinProb.tsx`
- Modify: `ReportPage.tsx`（Rating、分项、风格、胜率曲线）、`Archive.tsx`（本人 Rating）、`PlayerRow.tsx`、`PlayerDetail.tsx`（龙蛆分 3.0、平均 Rating、完整数据局数、各风格、旧版）、`Settings.tsx`（补拉开关）

- [ ] `npm run typecheck`、`npm run smoke` 通过，提交。

### Task 9: 文档和打包

- [ ] 更新 `使用说明.md`、`CLAUDE.md`（三套东西）、`docs/README.md`（新文件）；`package.json` 版本 `2.5.0-alpha.1`；`npm run typecheck && npm test && npm run smoke`；`npm run dist` 本地打包；提交。推送和打标签先问用户。
