---
name: engineering-taste
description: 改代码前后的取舍判断：先复用、改动最小、先留基线再改、结论标证据等级。给在 OfferU、Iris 等仓库里干活的 Coding Agent 用；硬规则以各仓库 AGENTS.md 为准，本 Skill 只管「怎么选」。细节按需读 references/。
compatibility: 任意 Git 仓库；在 OfferU 与 Iris 中按 references/repo-map.md 对号入座。
---

# Engineering Taste

AGENTS.md 管「必须 / 禁止」，本 Skill 管「几种都合规时选哪种」。两者冲突时听 AGENTS.md 和用户当下的话。

## 每次动手前

1. **先找现成的**：同一职责已有的模块、Skill、工具、测试、文档先读完再决定加不加。能在已有处补一段，就不新建一个。
2. **选最小改动**：按「不改 → 改文案 / 配置 → 扩展已有 → 新增」的顺序往下走，停在第一个能解决问题的台阶。
3. **先留基线**：记下起点 SHA，跑一遍会被影响的测试 / eval，失败的先记清楚是本来就失败。
4. **说清边界**：不碰的分支、不跑的部署、需要人点头的高风险改动，开工前写下来。

## 收尾前

- 同一套测试改后再跑一遍，与基线逐项对比；新增失败必须修或回退。
- 结论标证据等级（沿用 Dreaming 的 `[VERIFIED]` / `[INFERENCE]` / `[HYPOTHESIS]`，没跑的写 `NOT_RUN` 和原因），不编数字。
- 只看 diff 自审一遍：能不能更短？有没有顺手改了无关的东西？

## 按需读

| 场景 | 读 |
| --- | --- |
| 拿不准该新增模块 / Skill 还是并进已有的 | [references/smallest-change.md](references/smallest-change.md) |
| 写测试、跑 eval、报告结果 | [references/evidence.md](references/evidence.md) |
| 提交前自审 | [references/review-checklist.md](references/review-checklist.md) |
| 在 OfferU 或 Iris 里找对应的命令、门禁和确认机制 | [references/repo-map.md](references/repo-map.md) |
