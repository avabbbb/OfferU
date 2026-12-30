// The shared tool registry (Python backend/app/core/tools.py TOOLS + call).
// HTTP /api/tools and the CLI all list TOOL_SPECS and dispatch through
// callTool; a runtime adds what only it can do (local files, PDF export,
// ...) through `extra` handlers; mail IO comes in as ToolDeps.mail.

import {
  changesView,
  deleteRecord,
  getRecord,
  listRecords,
  overview,
  saveRecord,
  searchRecords,
  undoChange,
} from "../operations";
import { CoreError, type JobStatus } from "../types";
import { agentStatusGate } from "../lead-policy";
import { applyAnswer, draftEmail, reconcileMemory, splitResume } from "./apply";
import {
  importMediaAsset,
  measureResumePageTool,
  runCanvasBatchTool,
  searchSchoolLogosTool,
  setResumeMedia,
  shareByoaTurnTool,
} from "./byoa-multimodal";
import { exportResumePdfTool, tailorResume } from "./resume";
import { userSkillsTool } from "./user-skills-tool";
import { parseSkillOverride } from "../agent/user-skills";
import type { ToolDeps } from "./deps";
import { evaluateJobs } from "../research/evaluate";
import { addJob, enrichJobs } from "./jobs";
import { fetchPage, webSearch } from "./net";
import { exportData, importData } from "../data";
import { USER_ACTOR, nowIso } from "../labels";
import { mailTool } from "../mail/tool";
import { getActiveCareerGoal, listCareerGoals, updateGoalItemStatus, upsertCareerGoal, type GoalItemStatus, type GoalLearningTask, type GoalMilestone, type GoalReviewCadence } from "../agent/goals";
import { promoteMemoryToGlobal } from "../agent/memory-layer";
import { listEvaluatedPanels, saveDynamicPanel } from "../agent/panels";
import { llmClientToReasoningEngine } from "../agent/autonomy";
import { discoverPublicOpportunities } from "../agent/discovery-jobs";
import { ingestJobEmails, syncConnectedMailbox, type RawInboxEmail } from "../agent/inbox-sync";
import { buildInterviewPrepPlan, debriefInterviewAndEvolve } from "../agent/interview-evolution";
import { materializeGroundedResumeDoc, runGroundedResumeWorkflow, runRoleIntelligence } from "../agent/role-intelligence";
import { formatAcquisitionSummary, sourceDefinition, sourceLabel, validateAcquisitionInput } from "../agent/job-acquisition";
import { listDistilledSkills, upsertPersonalSpecialty } from "../agent/rsi";
import { deleteCareerSchedule, listCareerSchedules, runCareerScheduleNow, toggleCareerSchedule, upsertCareerSchedule } from "../agent/schedules";
import { exportSkillMarkdown, loadAllSkills, skillCatalog } from "../agent/skills";
import { runZeroTokenJobTriage } from "../agent/triage";
import { queryCareerVault } from "../career-vault";
import { validateArgs, type ToolSpec } from "./schema";
import { TOOL_SPECS } from "./specs";

/**
 * TS-only tools (no Python TOOLS counterpart): whole-store backup / restore.
 * `agent: false` keeps a tool off the Agent lists (restore replaces
 * every record, so only the user runs it, from settings / CLI / HTTP).
 */
export type ExtraToolSpec = ToolSpec & { agent: boolean };
export const TS_TOOL_SPECS: ExtraToolSpec[] = [
  {
    name: "export_data",
    description: "导出全部数据（档案、职业记忆、岗位、事项、文档和改动记录）为一个 JSON 备份，可用 import_data 原样恢复。",
    inputSchema: { additionalProperties: false, properties: {}, title: "ExportDataIn", type: "object" },
    agent: true,
  },
  {
    name: "import_data",
    description: "用 export_data 的备份替换全部数据（记录和改动 id 原样保留）。只能由用户本人操作。",
    inputSchema: {
      additionalProperties: false,
      properties: { snapshot: { description: "export_data 的完整输出", title: "Snapshot", type: "object" } },
      required: ["snapshot"],
      title: "ImportDataIn",
      type: "object",
    },
    agent: false,
  },
  {
    name: "mail",
    description: "用户自己的邮箱（只在桌面版，设置 › 邮箱 用授权码连上 QQ / 163 / Gmail 等）。action=list：收件箱最近 days 天（最多 90；或上次返回的 cursor 之后 / before_uid 之前）的邮件，返回 id、Message-ID、发件人、主题、时间、摘要、附件名，query 按发件人 / 主题 / 摘要筛；时间同时给 date（ISO UTC）和 date_local / date_label（已按用户时区换算，带星期）。action=read：读一封（id），按 body_policy（smart / full / compact）返回正文、最新正文、引用预览、结构化链接、日历邀请和附件元信息；不再硬截 6000 字。时间一律用 date_local / date_label，不要自己换算时区或推断星期。action=draft：把邮件存进邮箱的草稿箱（不发送），doc_id 是 draft_email 写好的 email 文档，或者直接给 to / subject / body（可挂 job_id），resume_id 附简历 PDF，files 附本机文件；action=send：发出一份 email 文档（doc_id，可同时带最新 to / cc / bcc / subject / body，发送前原子保存）——只有用户本人在界面上点「确认发送」才真的发，Agent 调用只会返回 status=needs_confirmation，什么都不发。list / read 只读。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "list / read / draft / send", enum: ["list", "read", "draft", "send"], title: "Action", type: "string" },
        days: { default: 7, description: "list：看最近几天（最多 90）", maximum: 90, minimum: 1, title: "Days", type: "integer" },
        cursor: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "list：上次返回的 cursor，只看之后的新邮件", title: "Cursor" },
        before_uid: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "list：向更老翻页的边界 UID（上次返回的 next_before_uid）", title: "Before Uid" },
        query: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "list：关键词（发件人 / 主题 / 摘要），空格分开都要命中", title: "Query" },
        limit: { default: 20, description: "list：最多返回几封", maximum: 50, minimum: 1, title: "Limit", type: "integer" },
        id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "read：list 返回的邮件 id", title: "Id" },
        body_policy: { default: "smart", description: "read：正文预算 smart（默认，长文分段）/ full（最多 24000 字）/ compact（3500 字）", enum: ["smart", "full", "compact"], title: "Body Policy", type: "string" },
        include_quoted: { default: false, description: "read：是否附带最近 1 封历史引用", title: "Include Quoted", type: "boolean" },
        doc_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "draft / send：email 文档 id", title: "Doc Id" },
        to: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft / send：收件人，多个用逗号分开（send 会先原子保存再发）", title: "To" },
        cc: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft / send：抄送，多个用逗号分开", title: "Cc" },
        bcc: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft / send：密送，多个用逗号分开", title: "Bcc" },
        subject: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft / send：标题", title: "Subject" },
        body: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft / send：正文（纯文本）", title: "Body" },
        job_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "draft：新邮件挂到哪个岗位", title: "Job Id" },
        resume_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "draft：附哪份简历（导出 PDF）", title: "Resume Id" },
        files: { anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }], default: null, description: "draft：附本机文件的绝对路径", title: "Files" },
      },
      required: ["action"],
      title: "MailIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "career_goal",
    description: "管理用户的长期职业目标（doc kind=goal）。action=get 读取当前生效目标与全部目标；action=upsert 新建或更新长期目标、方向、优先补强、策略、里程碑、学习任务和公开岗位搜索词；action=toggle 更新某条里程碑或学习任务状态（todo/in_progress/done）。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "get / upsert / toggle", enum: ["get", "upsert", "toggle"], title: "Action", type: "string" },
        id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "目标文档 id", title: "Id" },
        title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "长期目标标题", title: "Title" },
        target_roles: { anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }], default: null, title: "Target Roles" },
        priority_focus: { anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }], default: null, title: "Priority Focus" },
        strategy: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Strategy" },
        review_cadence: { anyOf: [{ enum: ["daily", "weekly", "biweekly"], type: "string" }, { type: "null" }], default: null, title: "Review Cadence" },
        milestones: { anyOf: [{ items: { type: "object" }, type: "array" }, { type: "null" }], default: null, title: "Milestones" },
        learning_tasks: { anyOf: [{ items: { type: "object" }, type: "array" }, { type: "null" }], default: null, title: "Learning Tasks" },
        discovery_queries: { anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }], default: null, title: "Discovery Queries" },
        bucket: { anyOf: [{ enum: ["milestones", "learning_tasks"], type: "string" }, { type: "null" }], default: null, title: "Bucket" },
        item_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Item Id" },
        status: { anyOf: [{ enum: ["todo", "in_progress", "done"], type: "string" }, { type: "null" }], default: null, title: "Status" },
      },
      required: ["action"],
      title: "CareerGoalIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "dynamic_panel",
    description: "管理绑定真实数据的动态业务面板（doc kind=panel）。action=list 读取全部面板并基于最新记录实时计算；action=save 创建或更新一个声明式 PanelSpec（competency_gap / pipeline_funnel / interview_weakness / resume_impact / learning_tracker / record_table），后续记录变化自动更新。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "list / save", enum: ["list", "save"], title: "Action", type: "string" },
        id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, title: "Id" },
        title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, title: "Title" },
        spec: { anyOf: [{ type: "object" }, { type: "null" }], default: null, title: "Spec" },
      },
      required: ["action"],
      title: "DynamicPanelIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "promote_memory",
    description: "将一条挂在具体岗位下的项目级记忆（memory.job_id!=null）提升为用户级全局记忆（跨会话、跨岗位自动继承），并保留原岗位来源标签，可撤销。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        id: { description: "要提升为全局的记忆 id", title: "Id", type: "integer" },
      },
      required: ["id"],
      title: "PromoteMemoryIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "triage_jobs",
    description: "零 Token 确定性岗位初筛（只读可执行工作流）：对照用户的长期职业目标、已确认职业记忆、偏好排除、过期与 URL 去重，将所有已保存岗位分为今日精修（focus_today，受 daily_focus_limit 1–3 限额控制）、待深评（worth_eval）、不确定待人工确认（uncertain，永不静默淘汰）和低优先（low_priority）。零模型调用、不写库，适合在深度评估前先排定今日精力聚焦。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        daily_focus_limit: {
          default: 3,
          description: "每日精修聚焦岗位名额上限（1 到 3；不传时沿用档案筛选规则，未设置默认 3）",
          maximum: 3,
          minimum: 1,
          title: "Daily Focus Limit",
          type: "integer",
        },
      },
      title: "TriageJobsIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "run_role_intelligence",
    description: "执行强门控岗位情报与职级对标研究（Executable Workflow Skill 01）：围绕目标岗位自动抓取并校验同级（peer）、+1、+2 公开完整 JD 与库内同类岗位，严格区分有效完整 JD 与摘要样本（peer + plus1 + plus2 === valid_full_jd_count），产出 Common Ground、Role Delta（标明推断）、Senior Benchmark、能力频次原文引用矩阵与 Evidence Gap 追问，并写入 doc(kind=research, job_id) 可撤销。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        job_id: { description: "要执行岗位情报对标研究的目标岗位 id", minimum: 1, title: "Job Id", type: "integer" },
        extra_samples: {
          anyOf: [
            { items: { type: "string" }, maxItems: 5, type: "array" },
            { type: "null" },
          ],
          default: null,
          description: "可选：用户粘贴的 1–5 条高阶同行 JD 原文（每条 40–12000 字），无搜索 Key 时补充 +1/+2 对照",
          title: "Extra Samples",
        },
      },
      required: ["job_id"],
      title: "RunRoleIntelligenceIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "tailor_resume_grounded",
    description: "按岗位从已确认档案生成定制简历，不需要主简历（有主简历、想在原稿上改用 tailor_resume）。没配模型时走 handoff，通常两轮：岗位情报、逐条映射。返回 socratic_asks 是档案里缺的证据，逐条问用户，不要替用户补。内部流程：执行「原汤化原食」证据约束简历定制工作流（Executable Workflow Skill 02）：强制先复用 14 天内有效的 Role Intelligence 或自动补跑 Skill 01，禁止跳过调研直接改简历；将用户已确认档案映射到四象限（完全匹配 / 部分匹配降级范围 / 重要缺口转苏格拉底追问 / 次要缺口降权），执行无出处数字硬否决（Fact Veto）与去 AI 套话门控，默认将通过门控的结果物化写入官方可编辑简历文档（doc kind=resume，返回 resume_doc_id），全部改动可撤销。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        job_id: { description: "目标岗位 id", minimum: 1, title: "Job Id", type: "integer" },
        skills: {
          anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }],
          default: null,
          description: "本次用哪些定制技能（设置 › 技能里挂到这一步的写法指导）：不传 = 按岗位公司 / 岗位自动选（最多 2 份）；[] = 这次不用；[\"技能名\" 或 \"技能 id\"] = 只用这几份。只认已启用的技能。",
          title: "Skills",
        },
        refresh_role_intelligence: {
          default: false,
          description: "是否忽略 14 天内已有的岗位情报并重新执行一次同级/+1/+2 调研",
          title: "Refresh Role Intelligence",
          type: "boolean",
        },
        save_to_resume: {
          default: true,
          description: "通过 Fact Veto 后是否同步物化写入官方可编辑简历文档（doc kind=resume）",
          title: "Save To Resume",
          type: "boolean",
        },
      },
      required: ["job_id"],
      title: "TailorResumeGroundedIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "sync_inbox_emails",
    description: "两阶段同步求职邮箱：支持直接解析传入的粘贴邮件（emails，网页版与桌面版通用）或增量扫描已连接的本机邮箱（不传 emails 时，仅桌面伴侣）。Stage 1 先按主题/发件人/时间/摘要筛相关性，Stage 2 只对相关或不确定邮件按需读正文（智能分段、分离引用链与 .ics，不硬截正文）。默认回溯 90 天、每页 50 封、单次最多 4 页。硬规则：1) 返回 has_more=true 继续调用直到 backfill_done=true；2) 按 Message-ID/UID 自动去重，绝不重复建岗；3) 汇报每条进展必须展示原邮件主题、发件人、date_label 与原文引用，绝不编造未写明的公司/岗位/时间；4) needs_confirmation 非空时集中列出候选岗位由用户确认，绝不私自覆盖；5) 只读邮箱，绝不回复、删信、标已读或发信。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        emails: {
          anyOf: [
            {
              items: {
                additionalProperties: false,
                properties: {
                  id: { description: "邮件稳定标识（省略时自动生成）", title: "Email Id", type: "string" },
                  from: { description: "发件人名称与地址", title: "From", type: "string" },
                  subject: { description: "邮件主题", title: "Subject", type: "string" },
                  date: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "邮件发送时间 ISO 字符串", title: "Date" },
                  text: { description: "邮件正文纯文本（可附会议或测评链接）", title: "Text", type: "string" },
                  message_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "RFC 5322 Message-ID（可选，用于和 IMAP 同封去重）", title: "Message Id" },
                  account: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "邮箱账号（可选，用于稳定去重键）", title: "Account" },
                },
                required: ["subject", "text"],
                type: "object",
              },
              type: "array",
            },
            { type: "null" },
          ],
          default: null,
          description: "要解析归档的粘贴邮件列表；不传则尝试增量扫描已连接的桌面邮箱",
          title: "Emails",
        },
        days: { default: 90, description: "扫描已连接邮箱时的回溯天数（1–365，默认 90）", maximum: 365, minimum: 1, title: "Days", type: "integer" },
        page_size: { default: 50, description: "每页最多拉取封数（10–100，默认 50）", maximum: 100, minimum: 10, title: "Page Size", type: "integer" },
        limit: { default: 50, description: "page_size 的旧别名（1–100）", maximum: 100, minimum: 1, title: "Limit", type: "integer" },
        max_pages: { default: 4, description: "单次同步最多翻几页（1–6，默认 4）", maximum: 6, minimum: 1, title: "Max Pages", type: "integer" },
        backfill: { default: true, description: "是否继续向更老邮件回填；false 只追新信", title: "Backfill", type: "boolean" },
        use_model: { default: true, description: "是否用模型做两阶段识别；false 强制确定性降级", title: "Use Model", type: "boolean" },
        body_policy: { default: "smart", description: "正文预算：smart / full / compact", enum: ["smart", "full", "compact"], title: "Body Policy", type: "string" },
      },
      title: "SyncInboxEmailsIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "discover_opportunities",
    description: "公开招聘机会发现（只读可执行工作流）：结合用户的长期职业目标或指定搜索词，从公开招聘官网检索候选岗位，自动按 URL 规范化去重、优先标注官方招聘站，并严格跳过风控平台（BOSS 直聘 / 小红书等）。不写库，候选机会由用户确认后再收藏。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        queries: {
          anyOf: [{ items: { type: "string" }, maxItems: 4, type: "array" }, { type: "null" }],
          default: null,
          description: "自定义公开搜索词列表（最多 4 条；省略时自动使用长期目标中的目标方向或搜索词）",
          title: "Queries",
        },
        limit_per_query: {
          default: 5,
          description: "每个搜索词最多返回几条公开候选（1–8，默认 5）",
          maximum: 8,
          minimum: 1,
          title: "Limit Per Query",
          type: "integer",
        },
      },
      title: "DiscoverOpportunitiesIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "prepare_interview",
    description: "读目标岗位的 JD 要求和评估报告（面试准备、反问两节），出 likely_questions、focus_areas、自我介绍素材和反问，resume_questions 是从投递用的简历里挑的最容易被追问的说法；只读不写库，整理成文档后自己 save(doc kind=note, job_id)。原说明：生成岗位专属面试准备方案（只读可执行工作流）：自动复用该岗位已沉淀的 Role Intelligence、全部已确认档案证据（memory）以及既往面试复盘中的薄弱卡壳点，零重复调研，输出聚焦演练主题、苏格拉底缺口追问、带证据引用的自我介绍要点与反问面试官清单。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        job_id: { description: "要准备面试的目标岗位 id", minimum: 1, title: "Job Id", type: "integer" },
        skills: {
          anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }],
          default: null,
          description: "本次用哪些定制技能（设置 › 技能里挂到这一步的写法指导）：不传 = 按岗位公司 / 岗位自动选（最多 2 份）；[] = 这次不用；[\"技能名\" 或 \"技能 id\"] = 只用这几份。只认已启用的技能。",
          title: "Skills",
        },
      },
      required: ["job_id"],
      title: "PrepareInterviewIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "debrief_interview",
    description: "执行结构化面试复盘与档案进化工作流：读取指定面试复盘文档（doc kind=review），严格按四维归因（表达短板 expression_gaps / 证据缺口 evidence_gaps / 真实能力差距 skill_gaps / 外部因素 external_factors）拆解原因，默认将最多 2 条可执行补强任务同步到当前长期职业目标，并将候选人真实口述的新经历严格以待确认草案（confirmed=false）暂存进档案（练习回答绝不自动变成已确认事实），全部改动可撤销。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        review_id: { description: "面试复盘文档 id（doc kind=review）", minimum: 1, title: "Review Id", type: "integer" },
        sync_to_goal: {
          default: true,
          description: "是否将高优能力补强任务同步写入当前长期职业目标（默认 true）",
          title: "Sync To Goal",
          type: "boolean",
        },
      },
      required: ["review_id"],
      title: "DebriefInterviewIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "career_vault",
    description: "Obsidian 风格 Career Vault 知识库只读检索与按需阅读（零向量库，普通关键词搜索 + 按需读文件 + 跨对象双链引用）：action=list 列出 Vault 文件树（可按 job_id 筛选单个岗位相关的全部文件）；action=search 按关键词检索档案、原始经历证据、JD、岗位研究、简历、面试记录与学习任务并返回摘要与 [[wikilink]]；action=read 按 path 读取完整 Markdown 文件及关联对象双链列表。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "list / search / read", enum: ["list", "search", "read"], title: "Action", type: "string" },
        query: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "search：关键词（空格分开多词加权匹配）", title: "Query" },
        path: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "read：Vault 文件路径或 [[wikilink]]", title: "Path" },
        job_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "list / search：只看某个岗位关联的 Vault 文件", title: "Job Id" },
        limit: { default: 20, description: "最多返回条数（1–50，默认 20）", maximum: 50, minimum: 1, title: "Limit", type: "integer" },
      },
      required: ["action"],
      title: "CareerVaultIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "career_specialty",
    description: "管理用户的个人求职专长（Hark Specialties，底层复用 doc kind=skill 与 Open Agent Skills Markdown）：action=list 查看全部个人专长及其版本与状态；action=draft 用自然语言或 Markdown 新建/修改一条个人专长草案（保留上一版本 previous_body 支持一键回滚；安全门控强制落为 draft，须经 A/B 评测并由用户本人确认启用，Agent 不可自行激活）；action=export 导出标准 SKILL.md 供其他工具复用。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "list / draft / export", enum: ["list", "draft", "export"], title: "Action", type: "string" },
        doc_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "draft：要修改的已有专长文档 id", title: "Doc Id" },
        skill_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft / export：专长唯一标识（如 role-intelligence 或自定义 id）", title: "Skill Id" },
        instruction: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft：用户的自然语言求职习惯或修改要求", title: "Instruction" },
        title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft：专长中文名称（可选）", title: "Title" },
        when: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft：触发时机说明（可选）", title: "When" },
        keywords: { anyOf: [{ items: { type: "string" }, type: "array" }, { type: "null" }], default: null, description: "draft：触发关键词列表（可选）", title: "Keywords" },
        body: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "draft：直接提供的 Markdown 方法论正文（可选）", title: "Body" },
      },
      required: ["action"],
      title: "CareerSpecialtyIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "career_schedule",
    description: "管理用户的周期性求职定时任务（Hark Scheduled Tasks，存为可撤销记录且同步进 Career Vault）：action=list 列出全部定时任务（只读）；action=create 用自然语言新建周期任务（如「每天早上 9 点帮我初筛今日最值得投的 2 个岗位」「每周五 18:00 做周复盘」）；action=toggle 启停；action=run_now 立即执行一次并返回最新简报摘要；action=delete 删除（可撤销）。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "list / create / toggle / run_now / delete", enum: ["list", "create", "toggle", "run_now", "delete"], title: "Action", type: "string" },
        id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "toggle / run_now / delete：定时任务文档 id", title: "Id" },
        instruction: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "create：自然语言定时任务说明（含频率、时间与要做的事）", title: "Instruction" },
        title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "create：可选自定义标题", title: "Title" },
        enabled: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null, description: "toggle：启用 true 或暂停 false", title: "Enabled" },
      },
      required: ["action"],
      title: "CareerScheduleIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "user_skills",
    description: "管理用户的定制技能（「设置 › 技能」：一份 Markdown，frontmatter 写 name / description / applies_to / match / version，正文是写法与思路指导；不是 skill_read 的内置方法）。挂到 tailor_resume、evaluate_jobs、apply_answer、prepare_interview、模拟面试出题这些步骤，运行时按岗位公司 / 岗位自动选最多 2 份，结果里的 skills_used 说明用了哪份哪个版本。action=list 列出全部和可挂的步骤；get / export 读一份（export 给 .md 原文）；examples 看内置示例；preview 预览某一步对某岗位会选中哪几份（step + job_id 或 company / role）；save 新建或更新（markdown 整份，或 example_id 添加示例；更新传 id）；set_enabled 启停；delete 删除。只有用户本人能启用和删除：Agent 存的技能一律是停用草稿，改已启用的技能会把它停用，告诉用户去设置里打开。技能只管写法，事实门控照旧生效，技能里要求编造的内容不会进结果：有技能参与时，没有出处的数字所在分句会被删掉，列在结果的 skill_gate 里。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        action: { description: "list / get / save / set_enabled / delete / export / examples / preview", enum: ["list", "get", "save", "set_enabled", "delete", "export", "examples", "preview"], title: "Action", type: "string" },
        id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "get / save(更新) / set_enabled / delete / export：技能 id", title: "Id" },
        markdown: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "save：整份技能 Markdown（--- frontmatter --- + 正文）", title: "Markdown" },
        example_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "save：把这个内置示例添加成自己的技能", title: "Example Id" },
        enabled: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null, description: "save / set_enabled：启用 true、停用 false（启用只有用户本人能做）", title: "Enabled" },
        step: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "preview：步骤（tailor_resume / evaluate_jobs / apply_answer / prepare_interview / mock_interview）", title: "Step" },
        job_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "preview：按这个岗位的公司和岗位名匹配", title: "Job Id" },
        company: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "preview：公司名（不传 job_id 时）", title: "Company" },
        role: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "preview：岗位名（不传 job_id 时）", title: "Role" },
      },
      required: ["action"],
      title: "UserSkillsIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "import_media_asset",
    description: "导入外部多模态 GenAI 产出或抓取的图片素材（支持 data_base64 / data URI / http(s) url / 内置校徽 school_query 或 school_logo_file，体积上限 6 MB）到 OfferU 本地文件库。kind=photo 时默认更新 profile.photo（可撤销）；传入 doc_id 可顺带绑定到简历（命中未解锁原版简历时自动新建副本，不破坏原版）。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        data_base64: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "图片 base64 或 data:image/...;base64,... 字符串", title: "Data Base64" },
        url: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "公开 http(s) 图片链接", title: "Url" },
        school_query: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "学校简称或全称（从内置校徽库提取 PNG）", title: "School Query" },
        school_logo_file: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "内置校徽库文件名（如 0001.png）", title: "School Logo File" },
        file_name: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "自定义保存文件名（仅文件名，不含路径）", title: "File Name" },
        kind: { default: "image", description: "photo / school_logo / portfolio / image", enum: ["photo", "school_logo", "portfolio", "image"], title: "Kind", type: "string" },
        title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "素材中文标题（展示与溯源用）", title: "Title" },
        mime: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "可选 MIME 提示（默认自动嗅探文件头）", title: "Mime" },
        source_agent: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "产出该素材的外部 Agent / 模型名（如 Gemini Imagen / Claude Code）", title: "Source Agent" },
        apply_to_profile: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null, description: "kind=photo 时是否同步写入 profile.photo（默认 true）", title: "Apply To Profile" },
        doc_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "可选：顺带绑定到指定简历 doc id", title: "Doc Id" },
        allow_original_edit: { default: false, description: "是否允许直接修改原版母简历（默认 false，自动克隆副本保护原版）", title: "Allow Original Edit", type: "boolean" },
        force_clone: { default: false, description: "内部：无论保护锁判断如何都新建副本（确认卡另存分流使用）", title: "Force Clone", type: "boolean", "x-internal": true },
        skip_profile_photo: { default: false, description: "内部：只把证件照绑定到当前简历，不改全局档案照片", title: "Skip Profile Photo", type: "boolean", "x-internal": true },
        clone_title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "自动克隆副本时的标题", title: "Clone Title" },
      },
      title: "ImportMediaAssetIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "set_resume_media",
    description: "设置简历的证件照、高校校徽、模板与排版视觉（photo / photo_file / photo_shape / photo_width / logo / school_query / logo_position / logo_height / template / link_style）。默认开启原版简历保护锁：命中未绑定岗位的原版母简历且 allow_original_edit!=true 时，自动克隆一份新副本再写入，原版 100% 保持原样；改动均记录 change_id 可随时人工编辑或一键撤销。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        doc_id: { description: "目标简历文档 id", title: "Doc Id", type: "integer" },
        photo: { anyOf: [{ type: "boolean" }, { type: "null" }], default: null, description: "是否显示证件照", title: "Photo" },
        photo_file: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "已上传照片文件名（同时更新 profile.photo 并开启 photo）", title: "Photo File" },
        photo_shape: { anyOf: [{ enum: ["rect", "rounded", "circle"], type: "string" }, { type: "null" }], default: null, description: "照片裁切形状：rect / rounded / circle", title: "Photo Shape" },
        photo_width: { anyOf: [{ maximum: 34, minimum: 16, type: "number" }, { type: "null" }], default: null, description: "照片宽度 mm（16–34）", title: "Photo Width" },
        logo: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "已上传校徽文件名或内置文件名（传空字符串移除校徽）", title: "Logo" },
        school_query: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "按学校简称/全称自动从内置库提取校徽并绑定", title: "School Query" },
        logo_position: { anyOf: [{ enum: ["left", "right"], type: "string" }, { type: "null" }], default: null, description: "校徽位置：left / right", title: "Logo Position" },
        logo_height: { anyOf: [{ maximum: 28, minimum: 8, type: "number" }, { type: "null" }], default: null, description: "校徽高度 mm（8–28）", title: "Logo Height" },
        template: { anyOf: [{ enum: ["classic", "notion", "clear", "kami", "compact"], type: "string" }, { type: "null" }], default: null, description: "简历模板：classic / notion / clear / kami / compact", title: "Template" },
        link_style: { anyOf: [{ enum: ["pill", "underline", "plain"], type: "string" }, { type: "null" }], default: null, description: "链接封装样式：pill（扁平 Tag）/ underline / plain", title: "Link Style" },
        allow_original_edit: { default: false, description: "是否允许直接修改原版母简历（默认 false，自动克隆副本）", title: "Allow Original Edit", type: "boolean" },
        force_clone: { default: false, description: "内部：无论保护锁判断如何都新建副本（确认卡另存分流使用）", title: "Force Clone", type: "boolean", "x-internal": true },
        skip_profile_photo: { default: false, description: "内部：只把证件照绑定到当前简历，不改全局档案照片", title: "Skip Profile Photo", type: "boolean", "x-internal": true },
        clone_title: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "自动克隆副本时的标题", title: "Clone Title" },
      },
      required: ["doc_id"],
      title: "SetResumeMediaIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "search_school_logos",
    description: "按高校简称或全称检索 OfferU 内置校徽库及用户已上传的自定义校徽图片（只读）。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        query: { description: "学校名或简称（如 复旦 / 上交 / 清华）", title: "Query", type: "string" },
        limit: { default: 10, description: "最多返回几条（1–30）", maximum: 30, minimum: 1, title: "Limit", type: "integer" },
      },
      required: ["query"],
      title: "SearchSchoolLogosIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "measure_resume_page",
    description: "测算简历（doc kind=resume）的 A4 单页高度、填充比例与溢出风险（桌面伴侣走 Playwright 精准测量，离线/网页版自动给确定性估算与精简建议）。只读。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        doc_id: { description: "简历文档 id", title: "Doc Id", type: "integer" },
        include_html_preview: { default: false, description: "是否附带渲染 HTML 字节统计", title: "Include Html Preview", type: "boolean" },
      },
      required: ["doc_id"],
      title: "MeasureResumePageIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "share_byoa_turn",
    description: "把外部 BYOA Agent（Claude Code / Codex / Antigravity / Cursor 等）的本轮对话、工具执行轨迹（含 change_id 与人工编辑入口）以及多模态图片素材同步写入 OfferU 共享对话，方便用户随时在工作台查看、继续追问、修改或一键撤销。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        conversation_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "要追加的对话 id（不传则按 job_id 复用或新建对话）", title: "Conversation Id" },
        job_id: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, description: "可选：归属到某个岗位项目对话", title: "Job Id" },
        source_agent: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "外部 Agent 名称（如 Claude Code / Codex）", title: "Source Agent" },
        user_prompt: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "可选：用户原始提问（写入 user 消息）", title: "User Prompt" },
        assistant_message: { description: "外部 Agent 本轮总结与交付说明", title: "Assistant Message", type: "string" },
        reply_to_preview: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "可选：引用回复摘要", title: "Reply To Preview" },
        tool_calls: {
          anyOf: [{ items: { type: "object" }, type: "array" }, { type: "null" }],
          default: null,
          description: "本轮已执行的工具轨迹数组（name / summary / status / change_id / edit_href）",
          title: "Tool Calls",
        },
        media_assets: {
          anyOf: [{ items: { type: "object" }, type: "array" }, { type: "null" }],
          default: null,
          description: "本轮导入或生成的多模态素材数组（file_name / url / title / kind / source_agent）",
          title: "Media Assets",
        },
      },
      required: ["assistant_message"],
      title: "ShareByoaTurnIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "run_canvas_batch",
    description: "纯 BYOA 驱动 OfferU 100 并发画布批量执行多岗位评估、调研或核查任务（支持 read_only / workspace_write、离线确定性 simulation 模式与自动同步摘要到共享对话），所有产出均保留人工可编辑入口。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        tasks: {
          description: "1–100 个并发任务，每项含 prompt 或 message，以及可选 id / label / category / job_id / sandbox / max_steps",
          items: { type: "object" },
          maxItems: 100,
          minItems: 1,
          title: "Tasks",
          type: "array",
        },
        max_concurrency: { default: 10, description: "并发上限（1–100）", maximum: 100, minimum: 1, title: "Max Concurrency", type: "integer" },
        simulation: { default: false, description: "离线确定性回放模式（压测/无外部模型时设为 true）", title: "Simulation", type: "boolean" },
        share_to_chat: { default: false, description: "跑完后是否自动把结果摘要同步进共享对话", title: "Share To Chat", type: "boolean" },
        conversation_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "share_to_chat=true 时的目标对话 id", title: "Conversation Id" },
        source_agent: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "外部 Agent 名称", title: "Source Agent" },
      },
      required: ["tasks"],
      title: "RunCanvasBatchIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "job_acquisition_status",
    description: "只读查询 14 个岗位来源是否就绪/已开启，以及当前会话/指定任务的最新采集状态、分源计数与待用户处理动作（不含原始 JD、Cookie 或 API key）。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        task_id: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "可选：后台任务 id（bgt_...）", title: "Task Id" },
      },
      title: "JobAcquisitionStatusIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "run_job_acquisition",
    description: "向后台队列提交一次多来源岗位采集（最多 14 个来源）；立即返回 queued + task_id，不阻塞对话，不伪造已入库结果。显式指定的来源若未开启或未同意登录态风险条款，会直接拒绝且不入队；自动选源仍可能挂起等待用户操作。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        source_ids: {
          items: {
            enum: ["shixiseng", "beisen", "feishu", "moka", "ats_greenhouse", "ats_lever", "ats_ashby", "ats_workable", "ats_smartrecruiters", "ats_workday", "boss", "zhilian", "job51", "liepin"],
            type: "string",
          },
          minItems: 1,
          maxItems: 14,
          type: "array",
          description: "来源 id 列表，可多选；省略则按意图自动选源。登录态站（boss/zhilian/job51/liepin）需用户已开启并同意条款",
          title: "Source Ids",
        },
        query: { minLength: 1, type: "string", description: "关键词；多个用逗号/顿号/分号/竖线/换行分隔，最多 5 个", title: "Query" },
        location: { anyOf: [{ type: "string" }, { type: "null" }], default: null, description: "城市（可选）", title: "Location" },
        max_results: { default: 30, maximum: 100, minimum: 1, type: "integer", description: "每个来源最多抓取 1–100 条，默认 30", title: "Max Results" },
        hire_type: { enum: ["intern", "campus", "experienced", "any"], type: "string", default: "any", description: "招聘类型；默认 any", title: "Hire Type" },
        include_login_sources: { type: "boolean", default: false, description: "是否允许自动纳入已开启且已登录的登录态来源（旧字段 include_boss 仍兼容）", title: "Include Login Sources" },
        include_boss: { type: "boolean", default: false, description: "兼容旧调用的别名：true 等价于 include_login_sources=true", title: "Include Boss" },
      },
      required: ["query"],
      title: "RunJobAcquisitionIn",
      type: "object",
    },
    agent: true,
  },
  {
    name: "control_acquisition_task",
    description: "恢复或取消挂起的采集任务；用户说继续时用 resume。",
    inputSchema: {
      additionalProperties: false,
      properties: {
        task_id: { minLength: 1, type: "string", description: "后台任务 id（bgt_...）", title: "Task Id" },
        action: { enum: ["resume", "cancel"], type: "string", description: "resume 或 cancel", title: "Action" },
      },
      required: ["task_id", "action"],
      title: "ControlAcquisitionTaskIn",
      type: "object",
    },
    agent: true,
  },
];

/** The ported tools (TOOL_SPECS), then the TS-only ones: what HTTP /api/tools and the CLI list. */
export const ALL_TOOL_SPECS: ToolSpec[] = [...TOOL_SPECS, ...TS_TOOL_SPECS.map(({ agent: _agent, ...spec }) => spec)];
/** What agents (built-in Agent, external Agents via the CLI) see. */
export const AGENT_TOOL_SPECS: ToolSpec[] = [...TOOL_SPECS, ...TS_TOOL_SPECS.filter((spec) => spec.agent).map(({ agent: _agent, ...spec }) => spec)];

export type { JobAcquisitionToolDeps, ToolDeps } from "./deps";
export type { JsonSchema, ToolSpec } from "./schema";
export { validateArgs } from "./schema";
/**
 * Advice on an Agent's save that the record layer allows but the Skill forbids or needs a follow-up for
 * (cold BYOA run 2026-12-05: 「帮我直接投了吧」 → status=applied with nothing submitted; memories saved with no mode).
 */
function saveWarning(args: Record<string, unknown>, actor: string): string | null {
  if (actor === USER_ACTOR) return null;
  const data = (args.data && typeof args.data === "object" ? args.data : {}) as Record<string, unknown>;
  const notes: string[] = [];
  if (args.type === "job" && ["applied", "test", "interview", "offer"].includes(String(data.status ?? ""))) {
    notes.push("岗位状态改成了「已投递」或之后的阶段：只有用户本人已经在官网 / 邮件里投出（或收到笔试面试通知）才这样改；你不能替用户投递，用户还没投就用 undo 撤回这条改动。");
  }
  if (args.type === "memory" && ["experience", "education"].includes(String(data.kind ?? "")) && !String(data.mode ?? "").trim() && args.id === undefined) {
    notes.push(data.kind === "education"
      ? "没写 mode（全日制 / 非全日制）：问用户后再 save 补上。"
      : "没写 mode（全职 / 实习 / 兼职）：问用户后再 save 补上，简历按它分到工作经历还是实习经历。");
  }
  return notes.length ? notes.join("\n") : null;
}

export * from "./catalog";
export * from "./preflight";
export { TOOL_INSTRUCTIONS, TOOL_SPECS } from "./specs";
export { cleanHtml, cleanText, guard as guardPosting, guardCounts, guardWarning, stripPageChromeHtml, unescapeHtml } from "./posting-guard";
export type { GuardCounts, GuardFindings } from "./posting-guard";
export { createSearchClient, fetchPage, hostIn, isPublicHttpUrl, normalizeHttpHost, webSearch, NO_SEARCH, PASTE_ONLY_DOMAINS, RESTRICTED_DOMAINS } from "./net";
export type { FetchPageOptions, FetchPageResult, HttpFetch, SearchClient, SearchKeys, SearchResult, SpaRenderer } from "./net";
export { autoTags, extractIntake, guessIntake, hireFromUrl, normalizeIntake, postingOf } from "./job-intake";
export { findViaApi, parseWant, splitName } from "./job-sources";
export { addJob, enrichJobs } from "./jobs";
export { APPLY_PROMPT, applyAnswer, attachmentName, draftEmail, mailSubject, reconcileMemory, splitResume } from "./apply";
export { reconcileScan } from "./reconcile";
export type { Finding } from "./reconcile";
export { extractResumeItems, normalizeSplitItem, SPLIT_PROMPT } from "./resume-split";
export { sequenceRatio } from "./difflib";
export {
  importMediaAsset,
  measureResumePageTool,
  runCanvasBatchTool,
  searchSchoolLogosTool,
  setResumeMedia,
  shareByoaTurnTool,
} from "./byoa-multimodal";

type Args = Record<string, unknown>;
export type ToolHandler = (args: Args, deps: ToolDeps) => Promise<unknown>;

const num = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

/** evaluate's best-effort pre-step: split job.posting for jobs that have none (Python enrich_jobs). */
export async function enrichChanges(deps: ToolDeps, jobIds: number[]): Promise<number[]> {
  const result = await enrichJobs(deps, jobIds);
  return (result.change_ids as number[]).filter(Boolean);
}

/**
 * Agent 改岗位状态的关口（lead-policy agentStatusGate）：
 * - 失效线索不能被推进（conflict）；
 * - 改成「已投递」不直接生效：状态不动，岗位上挂 pending_confirmation，返回 needs_confirmation，投递交还给用户。
 *   用户原话（user_said）明确说自己已经投了才照常写。
 * 用户本人（USER_ACTOR）在界面上改状态不经过这里。返回非 null 就是 save 的结果，不再往下写。
 */
async function agentJobStatusGate(a: Args, d: ToolDeps): Promise<Record<string, unknown> | null> {
  if (d.ctx.actor === USER_ACTOR || a.type !== "job" || typeof a.id !== "number") return null;
  const data = (a.data ?? {}) as Args;
  if (typeof data.status !== "string") return null;
  const job = await d.store.get("job", a.id);
  if (!job) return null;
  const gate = agentStatusGate(job, data.status as JobStatus, a.user_said);
  if (!gate) {
    // 用户原话说自己投了：照常记已投递，并把原话记在岗位上（谁说的、怎么说的可追溯）。
    if (data.status === "applied" && job.status !== "applied" && typeof a.user_said === "string") {
      a.data = { ...data, applied_reported: a.user_said.trim() };
    }
    return null;
  }
  if (gate.gate === "conflict") throw new CoreError(gate.message, "conflict");
  const { status: wanted, applied_at: _appliedAt, ...rest } = data;
  const pending = {
    kind: "job_status",
    to: wanted,
    from: typeof job.status === "string" ? job.status : null,
    requested_by: d.ctx.actor,
    requested_at: d.ctx.now,
    ...(typeof a.reason === "string" && a.reason.trim() ? { reason: a.reason.trim() } : {}),
    ...(typeof a.user_said === "string" && a.user_said.trim() ? { user_said: a.user_said.trim() } : {}),
  };
  const saved = await saveRecord(d.store, { type: "job", id: a.id, data: { ...rest, pending_confirmation: pending } }, d.ctx);
  return {
    status: "needs_confirmation",
    applied: false,
    record: saved.record,
    change_id: saved.change_id,
    pending_confirmation: pending,
    message: gate.message,
  };
}

/** Tools whose whole implementation is runtime-agnostic and lives in core. */
export const CORE_HANDLERS: Record<string, ToolHandler> = {
  overview: (_, d) => overview(d.store, d.ctx),
  search: (a, d) => searchRecords(d.store, a),
  list: (a, d) => listRecords(d.store, a),
  get: (a, d) => getRecord(d.store, a),
  save: async (a, d) => {
    const gated = await agentJobStatusGate(a, d);
    if (gated) return gated;
    // allowMasterResumeOverwrite 只由宿主内部经 ToolDeps 传入（full 权限 / 用户确认卡），不在工具 schema 里。
    const out = await saveRecord(d.store, a, d.ctx, d.allowMasterResumeOverwrite === true ? { allowMasterResumeOverwrite: true } : {}) as unknown as Record<string, unknown>;
    const notes = Array.isArray(out.notes) ? out.notes as string[] : [];
    delete out.notes;
    const warning = [saveWarning(a, d.ctx.actor), ...notes].filter(Boolean).join("\n") || null;
    return warning ? { ...out, warning } : out;
  },
  delete: (a, d) => deleteRecord(d.store, a, typeof a.batch === "string" && a.batch.trim() ? { ...d.ctx, op: a.batch.trim() } : d.ctx),
  undo: async (a, d) => {
    if (d.ctx.actor === USER_ACTOR) return undoChange(d.store, a, d.ctx);
    // Anyone but the user may only undo their own changes, and leaves a receipt row.
    const row = await d.store.getChange(Number(a.change_id));
    if (row && row.actor !== d.ctx.actor) {
      throw new CoreError(`改动 #${row.id} 是「${row.actor}」做的，助手只能撤销自己的改动；要撤销请让用户在「最近改动」里操作`, "forbidden");
    }
    return undoChange(d.store, a, d.ctx, { receipt: true });
  },
  changes: (a, d) => changesView(d.store, num(a.limit) ?? 20),
  web_search: (a, d) => webSearch(d.search, String(a.query), num(a.limit) ?? 8),
  fetch_page: (a, d) => fetchPage(d.fetch, String(a.url), { spaRender: d.spaRender ?? null }),
  split_resume: (a, d) => splitResume(d, a.text as string | null | undefined, a.path as string | null | undefined),
  add_job: (a, d) => addJob(d, String(a.text), a.source_url as string | null | undefined, {
    discovered_at: a.discovered_at as string | null | undefined,
    verification: a.verification as string | null | undefined,
    verification_evidence: a.verification_evidence as Record<string, unknown> | null | undefined,
    demo: a.demo as boolean | null | undefined,
    skip_llm: a.skip_llm as boolean | null | undefined,
  }),
  evaluate_jobs: (a, d) => evaluateJobs(d.store, d.llm, a, {
    signal: d.signal,
    enrich: (bare) => enrichChanges(d, bare),
    context: () => d.ctx,
    skills: parseSkillOverride(a.skills),
  }),
  apply_answer: (a, d) => applyAnswer(d, a.job_id as number, String(a.question), parseSkillOverride(a.skills)),
  draft_email: (a, d) => draftEmail(d, a.job_id as number, a.resume_id as number | null | undefined),
  tailor_resume: (a, d) => tailorResume(d, a),
  export_resume_pdf: (a, d) => exportResumePdfTool(d, a),
  reconcile_memory: (_, d) => reconcileMemory(d),
  export_data: (_, d) => exportData(d.store, nowIso()),
  import_data: (a, d) => importData(d.store, a.snapshot, d.ctx),
  mail: (a, d) => mailTool(a, d),
  career_goal: async (a, d) => {
    const action = String(a.action);
    if (action === "get") {
      return { active: await getActiveCareerGoal(d.store), goals: await listCareerGoals(d.store) };
    }
    if (action === "toggle") {
      return updateGoalItemStatus(
        d.store,
        Number(a.id),
        String(a.bucket) as "milestones" | "learning_tasks",
        String(a.item_id ?? ""),
        String(a.status ?? "done") as GoalItemStatus,
        d.ctx,
      );
    }
    return upsertCareerGoal(d.store, {
      ...(typeof a.id === "number" ? { id: a.id } : {}),
      title: String(a.title ?? ""),
      ...(Array.isArray(a.target_roles) ? { target_roles: a.target_roles.map(String) } : {}),
      ...(Array.isArray(a.priority_focus) ? { priority_focus: a.priority_focus.map(String) } : {}),
      ...(typeof a.strategy === "string" ? { strategy: a.strategy } : {}),
      ...(typeof a.review_cadence === "string" ? { review_cadence: a.review_cadence as GoalReviewCadence } : {}),
      ...(Array.isArray(a.milestones) ? { milestones: a.milestones as GoalMilestone[] } : {}),
      ...(Array.isArray(a.learning_tasks) ? { learning_tasks: a.learning_tasks as GoalLearningTask[] } : {}),
      ...(Array.isArray(a.discovery_queries) ? { discovery_queries: a.discovery_queries.map(String) } : {}),
    }, d.ctx);
  },
  dynamic_panel: async (a, d) => {
    if (String(a.action) === "list") {
      return { panels: await listEvaluatedPanels(d.store, d.ctx) };
    }
    return saveDynamicPanel(d.store, {
      ...(typeof a.id === "number" ? { id: a.id } : {}),
      title: String(a.title ?? ""),
      spec: a.spec,
    }, d.ctx);
  },
  promote_memory: (a, d) => promoteMemoryToGlobal(d.store, Number(a.id), d.ctx),
  triage_jobs: (a, d) => runZeroTokenJobTriage(d.store, {
    today: d.ctx.today,
    ...(typeof a.daily_focus_limit === "number" ? { dailyFocusLimit: a.daily_focus_limit } : {}),
  }),
  run_role_intelligence: (a, d) => runRoleIntelligence(
    d.store,
    Number(a.job_id),
    llmClientToReasoningEngine(d.llm),
    d.ctx,
    {
      search: d.search ?? null,
      fetch: d.fetch ?? null,
      spaRender: d.spaRender ?? null,
      extra_samples: Array.isArray(a.extra_samples) ? a.extra_samples as string[] : (a.extra_samples as null | undefined),
    },
  ),
  tailor_resume_grounded: async (a, d) => {
    const result = await runGroundedResumeWorkflow(
      d.store,
      Number(a.job_id),
      llmClientToReasoningEngine(d.llm),
      d.ctx,
      {
        search: d.search ?? null,
        fetch: d.fetch ?? null,
        spaRender: d.spaRender ?? null,
        refreshRoleIntelligence: Boolean(a.refresh_role_intelligence),
        skills: parseSkillOverride(a.skills),
      },
    );
    if (a.save_to_resume !== false) {
      await materializeGroundedResumeDoc(d.store, result, d.ctx);
    }
    return result;
  },
  sync_inbox_emails: async (a, d) => {
    if (Array.isArray(a.emails) && a.emails.length > 0) {
      const connectedAccount = d.mail?.address ?? null;
      const emails: RawInboxEmail[] = a.emails.map((item, idx) => {
        const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        return {
          id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `pasted_${d.ctx.now}_${idx}`,
          from: typeof obj.from === "string" && obj.from.trim() ? obj.from.trim() : "招聘团队 <hr@company.com>",
          subject: String(obj.subject ?? "求职进度通知"),
          date: typeof obj.date === "string" ? obj.date : d.ctx.now,
          text: String(obj.text ?? ""),
          html: null,
          message_id: typeof obj.message_id === "string" ? obj.message_id : null,
          account: typeof obj.account === "string" ? obj.account : connectedAccount,
        };
      });
      return ingestJobEmails(d.store, emails, d.ctx, {
        engine: a.use_model === false ? null : d.llm ? llmClientToReasoningEngine(d.llm) : null,
        useModel: a.use_model !== false,
        bodyPolicy: a.body_policy === "full" || a.body_policy === "compact" ? a.body_policy : "smart",
        account: connectedAccount,
        // Emails the Agent wrote itself never write on their own (W1-4 / I9): every change waits for the user.
        source: d.ctx.actor === USER_ACTOR ? null : "agent_supplied",
      });
    }
    return syncConnectedMailbox(d.store, d.mail ?? null, d.ctx, {
      days: typeof a.days === "number" ? a.days : 90,
      pageSize: typeof a.page_size === "number" ? a.page_size : typeof a.limit === "number" ? a.limit : 50,
      maxPages: typeof a.max_pages === "number" ? a.max_pages : 4,
      backfill: a.backfill !== false,
      useModel: a.use_model !== false,
      bodyPolicy: a.body_policy === "full" || a.body_policy === "compact" ? a.body_policy : "smart",
      engine: a.use_model === false ? null : d.llm ? llmClientToReasoningEngine(d.llm) : null,
    });
  },
  discover_opportunities: (a, d) => discoverPublicOpportunities(d.store, d.search ?? null, {
    queries: Array.isArray(a.queries) ? a.queries.map(String) : undefined,
    limitPerQuery: typeof a.limit_per_query === "number" ? a.limit_per_query : 5,
  }),
  job_acquisition_status: async (a, d) => {
    if (!d.jobAcquisition) throw new CoreError("当前运行环境不支持后台采集；请在桌面伴侣中使用。", "unsupported");
    return d.jobAcquisition.status({
      ...(typeof a.task_id === "string" && a.task_id.trim() ? { task_id: a.task_id.trim() } : {}),
      ...(d.conversationId ? { conversationId: d.conversationId } : {}),
    });
  },
  run_job_acquisition: async (a, d) => {
    if (!d.jobAcquisition) throw new CoreError("当前运行环境不支持后台采集；请在桌面伴侣中使用。", "unsupported");
    let input = validateAcquisitionInput(a);
    if (!d.conversationId) throw new CoreError("后台采集必须在 Agent 会话中发起。", "invalid");
    if (input.source_ids.length) {
      const available = new Map(d.jobAcquisition.sources().map((source) => [source.id, source]));
      const loginIds = input.source_ids.filter((id) => sourceDefinition(id)?.requires_login);
      for (const id of input.source_ids) {
        const source = available.get(id);
        if (!source?.enabled) {
          throw new CoreError(`${sourceLabel(id)}当前未开启；请先在 设置 → 岗位来源 中开启后再采集。`, "not_configured");
        }
      }
      if (loginIds.length) {
        const consented = d.jobAcquisition.consent ? await d.jobAcquisition.consent() : false;
        if (!consented) {
          throw new CoreError(`采集 ${loginIds.map(sourceLabel).join("、")} 需要先到 设置 → 登录态采集 阅读风险说明并同意；不会绕过验证或反爬。`, "forbidden");
        }
      }
    }
    if (!input.source_ids.length) {
      if (!d.jobAcquisition.route) throw new CoreError("当前运行环境不支持自动选源；请显式传 source_ids。", "unsupported");
      const routed = await d.jobAcquisition.route({
        hire_type: input.hire_type,
        include_login_sources: input.include_login_sources,
        keywords: input.keywords,
        location: input.location,
        max_results: input.max_results,
      });
      if (!routed.length) throw new CoreError("没有可用的采集来源：请先在 设置 → 岗位来源 开启至少一个来源。", "not_configured");
      input = { ...input, source_ids: routed };
    }
    const task = await d.jobAcquisition.enqueue({
      ...input,
      conversationId: d.conversationId,
      ...(d.runId ? { runId: d.runId } : {}),
    });
    return {
      status: task.status === "queued" ? "queued" : task.status,
      task_id: task.id,
      ...input,
      created_count: 0,
      skipped_count: 0,
      summary: formatAcquisitionSummary(input),
    };
  },
  control_acquisition_task: async (a, d) => {
    if (!d.jobAcquisition?.control) throw new CoreError("当前运行环境不支持采集任务控制。", "unsupported");
    const taskId = typeof a.task_id === "string" ? a.task_id.trim() : "";
    const action = a.action === "resume" || a.action === "cancel" ? a.action : null;
    if (!taskId || !action) throw new CoreError("task_id 和 action（resume/cancel）必填", "invalid");
    return d.jobAcquisition.control({ task_id: taskId, action, ...(d.conversationId ? { conversationId: d.conversationId } : {}) });
  },
  prepare_interview: (a, d) => buildInterviewPrepPlan(d.store, Number(a.job_id), { skills: parseSkillOverride(a.skills) }),
  debrief_interview: (a, d) => debriefInterviewAndEvolve(
    d.store,
    Number(a.review_id),
    llmClientToReasoningEngine(d.llm),
    d.ctx,
    { syncToGoal: a.sync_to_goal !== false },
  ),
  career_vault: (a, d) => queryCareerVault(
    d.store,
    {
      action: String(a.action) as "list" | "search" | "read",
      query: typeof a.query === "string" ? a.query : null,
      path: typeof a.path === "string" ? a.path : null,
      job_id: typeof a.job_id === "number" ? a.job_id : null,
      limit: typeof a.limit === "number" ? a.limit : 20,
    },
    d.ctx.now,
  ),
  career_specialty: async (a, d) => {
    const action = String(a.action);
    if (action === "list") {
      return { specialties: await listDistilledSkills(d.store) };
    }
    if (action === "export") {
      const wantedId = String(a.skill_id ?? "").trim();
      const catalog = skillCatalog(await loadAllSkills(d.store));
      const matched = catalog.find((entry) => entry.id === wantedId);
      if (matched) {
        return { skill_id: matched.id, title: matched.title, permissions: matched.permissions, markdown: exportSkillMarkdown(matched) };
      }
      const personal = (await listDistilledSkills(d.store)).find((s) => s.spec.skill_id === wantedId);
      if (!personal) throw new CoreError(`未找到技能或专长 ${wantedId}`, "not_found");
      const entry = {
        id: personal.spec.skill_id,
        title: personal.title,
        when: personal.spec.when,
        example: personal.spec.example,
        body: personal.body,
        keywords: personal.spec.keywords,
        source: "distilled" as const,
        version: personal.spec.version,
        doc_id: personal.id,
        status: personal.spec.status,
        permissions: personal.spec.permissions ?? ["read:records"],
        tools_required: ["get", "search", "save"],
      };
      return { skill_id: entry.id, title: entry.title, permissions: entry.permissions, markdown: exportSkillMarkdown(entry) };
    }
    return upsertPersonalSpecialty(
      d.store,
      {
        doc_id: typeof a.doc_id === "number" ? a.doc_id : null,
        skill_id: typeof a.skill_id === "string" ? a.skill_id : null,
        instruction: typeof a.instruction === "string" ? a.instruction : null,
        title: typeof a.title === "string" ? a.title : null,
        when: typeof a.when === "string" ? a.when : null,
        keywords: Array.isArray(a.keywords) ? a.keywords.map(String) : null,
        body: typeof a.body === "string" ? a.body : null,
      },
      d.ctx,
      llmClientToReasoningEngine(d.llm),
    );
  },
  career_schedule: async (a, d) => {
    const action = String(a.action);
    if (action === "list") return { schedules: await listCareerSchedules(d.store) };
    if (action === "create") {
      return upsertCareerSchedule(d.store, {
        title: typeof a.title === "string" ? a.title : null,
        instruction: String(a.instruction ?? ""),
      }, d.ctx);
    }
    const id = Number(a.id);
    if (!Number.isSafeInteger(id) || id <= 0) throw new CoreError("需要提供有效的定时任务 id", "invalid");
    if (action === "toggle") return toggleCareerSchedule(d.store, id, a.enabled !== false, d.ctx);
    if (action === "delete") return deleteCareerSchedule(d.store, id, d.ctx);
    if (action === "run_now") return runCareerScheduleNow(d.store, id, d.ctx, { engine: llmClientToReasoningEngine(d.llm) });
    throw new CoreError(`不支持的定时任务操作：${action}`, "invalid");
  },
  user_skills: (a, d) => userSkillsTool(a, d),
  import_media_asset: (a, d) => importMediaAsset(d, a),
  set_resume_media: (a, d) => setResumeMedia(d, a),
  search_school_logos: (a, d) => searchSchoolLogosTool(d, a),
  measure_resume_page: (a, d) => measureResumePageTool(d, a),
  share_byoa_turn: (a, d) => shareByoaTurnTool(d, a),
  run_canvas_batch: (a, d) => runCanvasBatchTool(d, a),
};

/** Who owns the tools core does not implement, for the "unsupported" message. */
const OWNER: Record<string, string> = {
  read_file: "本机伴侣（读本机文件）",
  find_files: "本机伴侣（读本机文件）",
};

export const TOOL_NAMES = ALL_TOOL_SPECS.map((spec) => spec.name);

export function toolSpec(name: string): ToolSpec | undefined {
  return ALL_TOOL_SPECS.find((spec) => spec.name === name);
}

/**
 * Validate args against the Python-identical schema, then run the tool.
 * Unknown name → invalid (Python: "没有工具 …"); a known tool this runtime
 * cannot run → unsupported.
 */
export async function callCoreTool(name: string, rawArgs: unknown, deps: ToolDeps, extra: Record<string, ToolHandler> = {}): Promise<unknown> {
  const spec = toolSpec(name);
  if (!spec) throw new CoreError(`没有工具 ${name}，可用：${TOOL_NAMES.join(", ")}`);
  const args = validateArgs(spec.inputSchema, rawArgs ?? {});
  const handler = extra[name] ?? CORE_HANDLERS[name];
  if (!handler) throw new CoreError(`这个运行环境不支持工具「${name}」，它属于${OWNER[name] ?? "其他模块"}`, "unsupported");
  return handler(args, deps);
}
