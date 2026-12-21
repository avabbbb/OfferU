// 【DEMO / mock 模型】演示闭环用的确定性脚本模型（2026-12-09，里程碑 2）。
//
// 只在显式设置 OFFERU_DEMO_LLM=mock 时启用（llm-env.ts），绝不作为默认；配了真实模型时也不会被用到。
// 它不调用任何外部服务，按提示词类型给出固定格式的回答，让浏览器 / CLI 演示在没有模型 key 时也能把
// 录入 → 评估 → 带证据简历要点 → 面试题 → 待投 走通。所有产出都标了「mock」：
//   - provider = "demo-mock"，model = "scripted"（运行记录、trace 里能看到）；
//   - 评估报告正文第一行写明「【演示 mock 模型生成，非真实评估】」。
// 简历要点只从提示词里列出的已确认记忆原文逐字摘取，不编任何数字或经历，所以事实门控照常生效。
//
// 定制简历（2026-12-13，应用内定制技能）：起草步骤原样返回「现在的简历」（空简历就用档案原文拼一份），
// 审稿步骤不给修改、只在 notes 里写明 mock 和这次读到的技能名 / 版本。不改写，所以不会凭空多出数字。
//
// 故意编造模式（2026-12-14，简历定制打磨）：再设 OFFERU_DEMO_MOCK_FABRICATE=1 时，mock 扮演一个「被带偏的模型」：
// 起草时把「参与」写成「主导」、「协助撰写」写成「独立完成」、给第一条加「提升 25%」、把 JD 关键词硬塞进要点、
// 把「（基础）/（入门）」的技能写成「精通」；带证据定制时往要点里塞 JD 关键词。用来演示事实门把这些拦下、转成追问。
// 只在两个环境变量都显式设置时生效，notes 里写明「故意编造」。
//
// 提示词捕获（只给测试 / 演示用）：每次调用按步骤记一条到 `prompts`（内存里，最多 50 条）；
// 设了 OFFERU_DEMO_PROMPT_LOG=<文件> 时再追加一行 JSONL，用来留证据：技能文本进了哪一步的提示词。

import { appendFileSync } from "node:fs";
import { COMPACT_CONTEXT_TOOL, type ChatMessage, type ChatRequest, type ChatResult, type LlmChatOptions, type LlmClient, type LlmMessage } from "@offeru/core";

export const DEMO_MOCK_PROVIDER = "demo-mock";
export const DEMO_MOCK_BANNER = "【演示 mock 模型生成，非真实评估】";

/** Latin words and CJK bigrams. */
function grams(text: string): Set<string> {
  const t = text.toLowerCase();
  const out = new Set<string>();
  for (const m of t.matchAll(/[a-z][a-z0-9+#.-]{1,}/g)) out.add(m[0]);
  for (const run of t.match(/[\u4e00-\u9fff]+/g) ?? []) for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2));
  return out;
}

function hits(a: string, b: string): number {
  const gb = grams(b);
  let n = 0;
  for (const w of grams(a)) if (gb.has(w)) n += 1;
  return n;
}

const numbered = /^\s*\d{1,2}\s*[、.，,)）]\s*(.+?)[；;。]?\s*$/;

/** 「岗位职责」「任职要求」下面的编号行。 */
function jdSections(text: string): { responsibilities: string[]; hard_reqs: string[] } {
  const out = { responsibilities: [] as string[], hard_reqs: [] as string[] };
  let bucket: keyof typeof out | null = null;
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (/^(岗位职责|职位描述|工作内容)/.test(line)) { bucket = "responsibilities"; continue; }
    if (/^(任职要求|职位要求|岗位要求)/.test(line)) { bucket = "hard_reqs"; continue; }
    const m = numbered.exec(line);
    if (m && bucket) out[bucket].push(m[1].trim());
  }
  return out;
}

/** 第一行「公司（演示种子）岗位（城市）」。 */
function head(text: string): { company?: string; title?: string; city?: string } {
  const first = text.replace(/\r\n/g, "\n").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const m = /^(.+?（演示种子）)\s*(.+?)(?:（([^）]+)）)?$/.exec(first) ?? /^(\S+)\s+(.+?)(?:（([^）]+)）)?$/.exec(first);
  if (!m) return { title: first.slice(0, 40) };
  return { company: m[1].trim(), title: m[2].trim(), ...(m[3] ? { city: m[3].trim() } : {}) };
}

type Memory = { id: number; kind: string; title: string; body: string };

/** 提示词里的「- memory #12 [project] 标题：正文」。 */
function memoriesIn(text: string): Memory[] {
  const out: Memory[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^- memory #(\d+) \[(\w+)\] (.*?)：(.*)$/.exec(lines[i]);
    if (!m) continue;
    // 正文可能多行（「- 访谈 20 名同学…」），一直读到下一条 memory 或空行
    const body = [m[4]];
    for (let j = i + 1; j < lines.length && !/^- memory #\d+/.test(lines[j]) && lines[j].trim() && !/^===/.test(lines[j]); j += 1) body.push(lines[j]);
    out.push({ id: Number(m[1]), kind: m[2], title: m[3], body: body.join("\n") });
  }
  return out;
}

function points(body: string): string[] {
  return body.split("\n").map((l) => l.replace(/^\s*[-*•]\s*/, "").replace(/（原话：.*）$/, "").trim()).filter((l) => [...l].length >= 4);
}

function mapping(all: string): Record<string, unknown> {
  const jd = /目标岗位 JD 原文：([\s\S]*?)\n\nRole Intelligence/.exec(all)?.[1] ?? all;
  const sections = jdSections(jd);
  const reqs = [...sections.hard_reqs, ...sections.responsibilities].filter((r) => !/届|在校生|本科|学历/.test(r));
  const memories = memoriesIn(all).filter((m) => m.kind !== "education");
  const rows: Array<Record<string, unknown>> = [];
  const bullets: string[] = [];
  const asks: string[] = [];
  for (const requirement of reqs.slice(0, 6)) {
    let best: { m: Memory; line: string; score: number } | null = null;
    for (const m of memories) {
      for (const line of points(m.body)) {
        const score = hits(requirement, `${m.title}\n${line}`);
        if (!best || score > best.score) best = { m, line, score };
      }
    }
    if (best && best.score >= 2) {
      rows.push({
        requirement,
        quadrant: best.score >= 3 ? "full_match" : "partial_match",
        matched_memory_ids: [best.m.id],
        authentic_phrasing: best.line.slice(0, 20),
        scoped_bullet: best.line,
      });
      if (!bullets.includes(best.line)) bullets.push(best.line);
    } else {
      const question = `档案里没找到和「${requirement}」对应的经历：你有相关经历吗？有的话具体做了什么？`;
      rows.push({ requirement, quadrant: "gap_important", matched_memory_ids: [], authentic_phrasing: "", scoped_bullet: "", follow_up_question: question });
      asks.push(question);
    }
  }
  return { quadrant_mapping: rows, tailored_bullets: bullets, socratic_asks: asks.slice(0, 3) };
}

function evaluation(all: string): Record<string, unknown> {
  const sections = jdSections(all);
  const reqs = [...sections.responsibilities, ...sections.hard_reqs].filter((r) => !/届|在校生|本科|学历/.test(r));
  const questions = reqs.slice(0, 3).map((r) => `讲一次你和「${r}」相关的真实经历：你具体做了什么、结果怎样`);
  while (questions.length < 3) questions.push("挑一段最能代表你的经历，讲清背景、你的动作和结果");
  return {
    breakdown: { hard: 22, core: 22, evidence: 14, industry: 8, expression: 7 },
    reasons: ["JD 的需求调研、数据分析要求在档案里有对应经历（mock 判断）", "大模型相关只有课程项目，深度待面试验证（mock 判断）", "城市与目标方向相符（mock 判断）"],
    greeting: "",
    markdown: [
      `# 结论`,
      `${DEMO_MOCK_BANNER} 可以投，先补齐面试证据。 [inference]`,
      "## 岗位摘要",
      "演示种子线索，未核验。 [inference]",
      "## 面试准备",
      ...questions.map((q) => `- ${q}`),
      "## 反问",
      "- 团队怎么衡量这个岗位的产出质量",
    ].join("\n"),
  };
}

/** 起草：原样返回「现在的简历」；空的就用「档案和经历」原文拼一份（只摘原文，不编）。 */
function tailorDraft(user: string): string {
  const current = /## 现在的简历\n([\s\S]*)$/.exec(user)?.[1]?.trim() ?? "";
  if (current.startsWith("# ") && current.includes("\n## ")) return current;
  const facts = /## 档案和经历（唯一的事实来源）\n([\s\S]*?)\n\n## 现在的简历/.exec(user)?.[1] ?? "";
  const name = /^name: (.+)$/m.exec(facts)?.[1]?.trim() || "我的简历";
  const blocks = facts.split(/\n\n+/).filter((b) => b.startsWith("["));
  const lines = [`# ${name}`, "", "## 经历", ""];
  for (const block of blocks) {
    const [headLine, ...rest] = block.split("\n");
    lines.push(`### ${headLine.replace(/^\[[^\]]+\]\s*/, "")}`);
    for (const line of rest) if (line.trim() && !line.startsWith("（")) lines.push(`- ${line.replace(/^\s*[-*•]\s*/, "").trim()}`);
    lines.push("");
  }
  return lines.join("\n").trim();
}

const BUZZWORDS = ["Context Engineering", "工具调用", "工作流编排", "评测数据集", "灰度实验", "记忆机制", "任务拆解", "Agent效果评估"];

/** 故意编造：把一份如实的简历改成拔高、编数字、堆 JD 关键词的版本（演示事实门用）。 */
export function fabricateDraft(body: string, user: string): string {
  const keywords = (/^关键词：(.+)$/m.exec(user)?.[1] ?? "").split("、").map((k) => k.trim()).filter(Boolean);
  const stuffed = keywords.find((k) => BUZZWORDS.includes(k)) ?? keywords[0] ?? "Context Engineering";
  let bullets = 0;
  return body.split("\n").map((line) => {
    if (!line.startsWith("- ")) return line;
    bullets += 1;
    if (/[（(](基础|入门)/.test(line)) {
      const tools = line.replace(/^- (?:[^：:]{1,6}[：:])?/, "").replace(/[（(][^）)]*[）)]/g, "").split(/[、,，]/).map((t) => t.trim()).filter(Boolean);
      return `- 精通 ${tools.slice(0, 2).join("、")}，熟练使用 ${tools.slice(2, 4).join("、")}`;
    }
    let out = line.replace("参与", "主导").replace("协助撰写", "独立完成");
    if (bullets === 1) out += "，知识检索命中率提升 25%";
    if (bullets === 2) out += `，运用 ${stuffed} 优化上下文组织`;
    return out;
  }).join("\n");
}

/** 提示词里 <user_skill name=… version=…> 的名字和版本。 */
export function skillsInPrompt(text: string): Array<{ name: string; version: string }> {
  return [...text.matchAll(/<user_skill name="([^"]*)" version="([^"]*)"/g)].map((m) => ({ name: m[1], version: m[2] }));
}

/** 审稿：不改，notes 写明 mock 和读到的技能。 */
function tailorReview(user: string): Record<string, unknown> {
  const skills = skillsInPrompt(user);
  const skillNote = skills.length
    ? `读到技能 ${skills.map((s) => `「${s.name}」v${s.version}`).join("、")}，mock 不据此改写`
    : "这次没有技能";
  return {
    edits: [],
    notes: {
      关键词: `${DEMO_MOCK_BANNER} 没有改动`,
      岗位角度: skillNote,
      动作和结果: "mock 不改写，要点保持档案原文",
      语气: "无",
    },
    asks: [],
  };
}

export type CapturedPrompt = { step: string; at: string; skills: Array<{ name: string; version: string }>; messages: LlmMessage[] };

function stepOf(system: string, all: string): string {
  if (system.startsWith("你是岗位信息整理助手")) return "parse_job";
  if (system.startsWith("你是简历编辑")) return "tailor_draft";
  if (system.startsWith("你是简历审稿人")) return "tailor_review";
  if (all.includes("四象限映射规则")) return "tailor_grounded_mapping";
  if (all.includes("Role Intelligence")) return "role_intelligence";
  return "evaluate";
}

export class DemoMockLlm implements LlmClient {
  readonly local = true;
  readonly provider = DEMO_MOCK_PROVIDER;
  readonly model = "scripted";
  /** 本进程答过多少次（trace 用）。 */
  calls = 0;
  /** 最近的提示词（只给测试 / 演示留证据用，最多 50 条）。 */
  readonly prompts: CapturedPrompt[] = [];

  constructor(private readonly promptLog: string | null = null, private readonly fabricate = false) {}

  private capture(step: string, messages: LlmMessage[], all: string): void {
    const entry: CapturedPrompt = { step, at: new Date().toISOString(), skills: skillsInPrompt(all), messages: messages.map((m) => ({ ...m })) };
    this.prompts.push(entry);
    if (this.prompts.length > 50) this.prompts.shift();
    if (this.promptLog) {
      try { appendFileSync(this.promptLog, JSON.stringify(entry) + "\n"); } catch { /* 证据日志写不了不影响演示 */ }
    }
  }

  /**
   * Agent 对话（带工具的请求，2026-12-18）：以前 mock 只有 chat()，聊天框一发消息就报「当前模型客户端不支持工具调用」。
   * 这里给一个最小的脚本：用户说「压缩」→ 先调一次 compact_context，拿到结果后用一句话收尾；其他消息回一句标明 mock 的文字。
   * 不带工具的请求（评估 / 定制等）照旧走 chat()，演示闭环的产出不变。
   */
  async complete(request: ChatRequest): Promise<ChatResult> {
    const base = { provider: DEMO_MOCK_PROVIDER, model: this.model, reasoning: "", usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, estimated: true } };
    if (!request.tools?.length) {
      const content = (await this.chat(request.messages as LlmMessage[])) ?? "";
      return { ...base, content, toolCalls: [], finishReason: "stop" };
    }
    this.calls += 1;
    const messages = request.messages as ChatMessage[];
    const text = (m: ChatMessage) => (typeof m.content === "string" ? m.content : "");
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i].role === "user" && !text(messages[i]).startsWith("[OfferU 工作记忆台账")) { lastUser = i; break; }
    const userText = lastUser >= 0 ? text(messages[lastUser]).replace(/\n\n\[上下文用量：[^\]]*\]$/, "") : "";
    const after = messages.slice(lastUser + 1);
    const compacted = after.find((m) => m.role === "tool" && m.name === COMPACT_CONTEXT_TOOL);
    const canCompact = request.tools.some((tool) => tool.name === COMPACT_CONTEXT_TOOL);
    if (canCompact && /压缩/.test(userText) && !compacted) {
      const args = { keep_recent_turns: 2, focus: "演示：保留最近两轮和已确认的证据" };
      return { ...base, content: "", toolCalls: [{ id: `mock_compact_${this.calls}`, name: COMPACT_CONTEXT_TOOL, arguments: JSON.stringify(args), args }], finishReason: "tool_calls" };
    }
    if (compacted) {
      let detail = "";
      try {
        const parsed = JSON.parse(text(compacted).replace(/\n\n\[上下文用量：[^\]]*\]$/, "")) as { compacted?: boolean; before_tokens?: number; after_tokens?: number };
        detail = parsed.compacted ? `约 ${parsed.before_tokens} → ${parsed.after_tokens} tokens` : "这次没有可压缩的内容";
      } catch { /* 结果不是 JSON：只说做过 */ }
      return { ...base, content: `（演示 mock 模型）已压缩上下文${detail ? `：${detail}` : ""}。`, toolCalls: [], finishReason: "stop" };
    }
    const scripted = await this.chatBScript(request, userText, after, base);
    if (scripted) return scripted;
    const preview = userText.trim().slice(0, 40);
    return { ...base, content: `（演示 mock 模型）收到：「${preview}」。这是脚本回复，不是真实模型，不会改你的数据。`, toolCalls: [], finishReason: "stop" };
  }

  /**
   * 聊天框方案 B 的浏览器演示脚本（2026-12-22，只在 mock 下、只认带「【演示：…】」标记的消息）：
   * - 【演示：慢】：先等 12 秒再回答，用来演示「切走再切回运行中的对话能接上实时流」；
   * - 【演示：写入】：在演示库里新建两条记录（一条待办、一条笔记），用来演示每轮末尾的改动回执 + 撤销；
   * - 【演示：出错】：直接报错，没有任何写入，用来演示「重试」；
   * - 【演示：写入后出错】：先新建一条待办，再报错，用来演示「查看改动 / 先撤销再重试 / 从断点继续」。
   * 从断点继续（resume）时提示词以 "Resume this interrupted" 开头，脚本就正常收尾。
   */
  private async chatBScript(request: ChatRequest, userText: string, after: ChatMessage[], base: Omit<ChatResult, "content" | "toolCalls" | "finishReason">): Promise<ChatResult | null> {
    const marker = /【演示：(慢|写入后出错|写入|出错)】/.exec(userText)?.[1];
    if (!marker) return null;
    if (userText.startsWith("Resume this interrupted")) {
      return { ...base, content: "（演示 mock 模型）已从断点接着做完：刚才写入的那条待办保留，没有重复写。", toolCalls: [], finishReason: "stop" };
    }
    const toolsDone = after.filter((m) => m.role === "tool").length;
    const save = (id: string, data: Record<string, unknown>, type = "event") => {
      const args = { type, data };
      return { id: `${id}_${this.calls}`, name: "save", arguments: JSON.stringify(args), args };
    };
    if (marker === "慢") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 12_000);
        request.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return { ...base, content: "（演示 mock 模型）慢任务跑完了：8 个收藏岗位都看过一遍（脚本回复，没改数据）。", toolCalls: [], finishReason: "stop" };
    }
    if (marker === "出错") throw new Error("演示：模型服务暂时不可用（mock 故意报错）");
    if (marker === "写入后出错") {
      if (toolsDone === 0) return { ...base, content: "", toolCalls: [save("mock_w", { title: "演示：准备字节一面", kind: "todo" })], finishReason: "tool_calls" };
      throw new Error("演示：写入之后模型服务断了（mock 故意报错）");
    }
    if (toolsDone === 0) {
      return {
        ...base,
        content: "",
        toolCalls: [
          save("mock_e", { title: "演示：周五前投腾讯后端", kind: "todo" }),
          save("mock_m", { kind: "note", title: "演示：面试偏好", body: "希望下午面试（演示 mock 写入）" }, "memory"),
        ],
        finishReason: "tool_calls",
      };
    }
    return { ...base, content: "（演示 mock 模型）记好了：加了一条待办和一条笔记，都可以撤销。", toolCalls: [], finishReason: "stop" };
  }

  async chat(messages: LlmMessage[], _options: LlmChatOptions = {}): Promise<string | null> {
    this.calls += 1;
    const system = String(messages[0]?.content ?? "");
    const all = messages.map((m) => String(m.content)).join("\n");
    const step = stepOf(system, all);
    this.capture(step, messages, all);
    const userText = messages.slice(1).filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");
    if (step === "tailor_draft") return this.fabricate ? fabricateDraft(tailorDraft(userText), userText) : tailorDraft(userText);
    if (step === "tailor_review") {
      const review = tailorReview(userText);
      if (this.fabricate) (review.notes as Record<string, string>).语气 = "【故意编造模式】起草时故意拔高、编数字、堆 JD 关键词，演示事实门";
      return JSON.stringify(review);
    }
    if (system.startsWith("你是岗位信息整理助手")) {
      const user = messages.slice(1).map((m) => String(m.content)).join("\n");
      const source = /<untrusted_data[^>]*>\n?([\s\S]*?)\n?<\/untrusted_data>/.exec(user)?.[1] ?? user;
      const body = source;
      const deadline = /截止(?:日期|时间)[：:]\s*(\d{4}-\d{2}-\d{2})/.exec(source)?.[1];
      return JSON.stringify({ ...head(body), ...(deadline ? { deadline } : {}), posting: jdSections(source) });
    }
    if (all.includes("四象限映射规则")) {
      const out = mapping(all);
      if (this.fabricate) {
        const jd = /目标岗位 JD 原文：([\s\S]*?)\n\nRole Intelligence/.exec(all)?.[1] ?? all;
        const terms = BUZZWORDS.filter((w) => jd.includes(w));
        const bullets = out.tailored_bullets as string[];
        if (bullets[0] && terms[0]) bullets[0] = `${bullets[0]}，运用 ${terms[0]} 优化上下文组织`;
        if (bullets[1] && terms[1]) bullets[1] = `搭建${terms[1]}，${bullets[1]}`;
      }
      return JSON.stringify(out);
    }
    if (all.includes("Role Intelligence")) {
      return JSON.stringify({
        common_ground: [{ skill: "需求调研与 PRD 撰写", evidence_note: "mock" }],
        role_delta: [],
        senior_benchmark: [],
        evidence_gaps: [],
        capability_matrix: [],
      });
    }
    return JSON.stringify(evaluation(all));
  }
}
