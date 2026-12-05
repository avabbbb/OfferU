# statemachine-* Skill 归档（2026-12-06）

这 8 份笔记写于 2026-11-09 的隐式状态机盘点，坐标全部指向已删除的 Python 后端（tag `python-backend-final`）。只作考古，不覆盖现行代码与测试。

现行不变式在可执行测试里：

- 撤销 / 改动：`backend-ts/test/invariants.property.test.ts`（change / undo model）
- 岗位状态推进：同上（job status invariants）
- Agent Run 生命周期：`backend-ts/test/agent-run-model.test.ts`
