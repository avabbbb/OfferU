// Agent 结果卡上的「下一步」（2026-12-22，参考 HiCV：诊断完给「生成修改方案 / 解释扣分原因」，岗位卡给「分析是否适合我」）。
// 标签最多 4 个字：侧栏 300px 宽时一行放得下「主按钮 + 两个下一步」（2026-12-22 实测）。
// 纯规则：按卡片类型给最多 2 个下一步，每个就是一句交给 Agent 的话；不调模型、不猜用户意图。
// 每句都带记录 id，Agent 不用再找；涉及简历改写的都重申「只用档案里有出处的经历」。

export type NextStep = { label: string; prompt: string; jobId?: number | null };

export const MAX_NEXT_STEPS = 2;

type DocLike = { id: number; title: string; kind: string; jobId?: number | null };
type JobLike = { id: number; company?: string; title?: string; score?: number };

const jobName = (job: JobLike) => [job.company, job.title].filter(Boolean).join(" · ") || `岗位 #${job.id}`;

export function jobNextSteps(job: JobLike): NextStep[] {
  const name = `「${jobName(job)}」（#${job.id}）`;
  const out: NextStep[] = [
    { label: "定制简历", prompt: `请按岗位${name}的 JD 帮我定制一份简历。`, jobId: job.id },
  ];
  if (typeof job.score === "number") {
    out.push({ label: "解释分数", prompt: `岗位${name}评了 ${job.score} 分：分别说说加分和扣分的依据，以及我最该先补哪一条证据。`, jobId: job.id });
  } else {
    out.push({ label: "评估岗位", prompt: `帮我评估岗位${name}适不适合我，给出最大风险和要补的证据。`, jobId: job.id });
  }
  return out.slice(0, MAX_NEXT_STEPS);
}

export function docNextSteps(doc: DocLike): NextStep[] {
  const name = `「${doc.title}」（文档 #${doc.id}）`;
  const jobId = doc.jobId ?? null;
  const steps: NextStep[] = [];
  switch (doc.kind) {
    case "resume":
      steps.push({ label: "核对出处", prompt: `检查简历${name}：逐条标出档案里找不到出处的数字和说法，不要直接改。`, jobId });
      if (jobId) steps.push({ label: "准备面试", prompt: `按简历${name}和岗位 #${jobId} 准备面试，重点是面试官会顺着简历追问的问题。`, jobId });
      break;
    case "evaluation":
      if (jobId) steps.push({ label: "定制简历", prompt: `按评估${name}里要补的证据，为岗位 #${jobId} 定制简历；档案里没有的列成待补问我。`, jobId });
      steps.push({ label: "应对风险", prompt: `评估${name}里最大的风险，我能用哪段已有经历回应？没有就直说。`, jobId });
      break;
    case "research":
      if (jobId) steps.push({ label: "准备面试", prompt: `结合公司调研${name}，为岗位 #${jobId} 准备面试题和反问。`, jobId });
      break;
    case "review":
      steps.push({ label: "下轮要补", prompt: `根据面试复盘${name}，列出下一轮之前我要补的 3 件事。`, jobId });
      break;
    default:
      break;
  }
  return steps.slice(0, MAX_NEXT_STEPS);
}
