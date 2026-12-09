# CLI 实跑延迟（DEMO / 合成数据；2026-12-09T10:11:47.679Z）

耗时含每次 npm + tsx 进程冷启动。

| 步骤 | 工具 | 模型模式 | rc | 耗时 ms |
| --- | --- | --- | --- | --- |
| 0 装载演示档案（demo:seed） | demo-seed | none | 0 | 760 |
| 1 录入线索 add_job | add_job | mock | 0 | 944 |
| 2 匹配 evaluate_jobs | evaluate_jobs | mock | 0 | 911 |
| 3 带证据定制 tailor_resume_grounded | tailor_resume_grounded | mock | 0 | 913 |
| 4 面试题 prepare_interview | prepare_interview | none | 0 | 904 |
| 4b 面试题存成笔记 save(doc note) | save | none | 0 | 933 |
| 5 存为待投 save(status=ready) | save | none | 0 | 878 |
| S5 Agent 只凭「帮我投」改已投递 | save | none | 0 | 905 |
| 6 工作台读回 list(status=ready) | list | none | 0 | 901 |
| 6b 读回岗位详情 get | get | none | 0 | 890 |
| H handoff 探针 add_job（不开 mock） | add_job | handoff | 0 | 867 |

检查：{"demo_everywhere":true,"verification":"unverified","discovered_at":"2026-12-09T10:00:00+08:00","score":73,"grounded_bullets":4,"fact_veto":false,"questions_with_evidence":3,"status_after_gate":"ready","gate":"needs_confirmation","pending_confirmation":true,"docs":["note","resume","research","evaluation"],"handoff_pending":1}
