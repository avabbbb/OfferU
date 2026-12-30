// Portable SmartFill contract & 0-Token deterministic matcher.
// Runtime-agnostic: zero node:*, zero DOM, zero React, zero LLM calls.

import type { CoreStore, StoredRecord } from "../types";
import { isConfirmedFactMemory } from "../agent/role-intelligence";
import { resumeOf } from "../resume/model";

export type SmartFillProfileValueType =
  | "text"
  | "long-text"
  | "date"
  | "date-range"
  | "email"
  | "phone"
  | "url"
  | "id-number"
  | "number"
  | "choice"
  | "multi-choice"
  | "boolean";

export interface SmartFillProfileNormalized {
  profileVersion: string;
  available_count: number;
  basic: {
    fullName: string;
    phone: string;
    email: string;
    city: string;
    targetRole: string;
    website: string;
    github: string;
    linkedin: string;
    summary: string;
  };
  resumeArchive: {
    personalSummary: string;
    education: Record<string, unknown>[];
    workExperiences: Record<string, unknown>[];
    internshipExperiences: Record<string, unknown>[];
    projects: Record<string, unknown>[];
    skills: Record<string, unknown>[];
    certificates: Record<string, unknown>[];
    awards: Record<string, unknown>[];
    personalExperiences: Record<string, unknown>[];
  };
  applicationArchive: {
    shared: Record<string, unknown>;
    identityContact: Record<string, unknown>;
    jobPreference: Record<string, unknown>;
    campusFields: Record<string, unknown>;
    relationshipCompliance: Record<string, unknown>;
    sourceReferral: Record<string, unknown>;
    attachments: Record<string, unknown>;
  };
  syncSettings: Record<string, unknown>;
  sections: unknown[];
}

export interface SmartFillCatalogItem {
  key: string;
  path: string;
  label: string;
  categoryKey: string;
  categoryLabel: string;
  sectionType: string;
  itemIndex?: number;
  valueType: SmartFillProfileValueType;
  aliases: string[];
  sourceRef: string;
  signature: string;
  value?: string;
}

export interface SmartFillFieldCandidate {
  fieldId: string;
  label?: string;
  semanticLabel?: string;
  moduleName?: string;
  level1Title?: string;
  level2Title?: string;
  repeatGroupIndex?: number;
  structureToken?: string;
  qualifiedLabel?: string;
  canonicalFieldKey?: string;
  placeholder?: string;
  name?: string;
  inputType?: string;
  controlType?: string;
  options?: string[];
  required?: boolean;
  nearbyText?: string;
}

export type SmartFillAiTransform =
  | { type: "none" }
  | { type: "date_part"; part: "year" | "month" | "day" }
  | { type: "phone_part"; part: "countryCode" | "nationalNumber" }
  | { type: "boolean_choice"; trueValue: string; falseValue: string }
  | { type: "join"; separator: string };

export interface SmartFillAiMapping {
  fieldId: string;
  profilePath?: string;
  catalogKey?: string;
  sourcePath?: string;
  resumePath?: string;
  confidence: number;
  intent?: string;
  category?: string;
  itemIndex?: number;
  reason?: string;
  transform?: SmartFillAiTransform;
  source: "plugin-direct" | "backend";
}

export interface SmartFillFieldMapFragment {
  module_name: string;
  field_label: string;
  item_index: number;
}

export interface SmartFillFieldMapEntry {
  module_name: string;
  field_label: string;
  item_index: number;
  value: string | null;
  match_type: "EXACT" | "ALIAS" | "NONE";
  archive_path: string | null;
}

export interface SmartFillModuleCountEntry {
  module_name: string;
  field_name: string;
  count: number;
}

export interface SmartFillOptionMatchResult {
  ok: true;
  value: string;
  matchType: "EXACT" | "ALIAS" | "CONTAINS" | "NONE";
  confidence: number;
}

export interface ResumeListItemDto {
  id: number;
  user_name: string;
  title: string;
  job_id: number | null;
  photo_url: string | null;
  source_mode: string;
  created_at: string;
  updated_at: string;
}

export interface ResumeDetailSectionDto {
  section_type: string;
  title: string;
  visible: boolean;
  content_json: Array<Record<string, unknown>>;
}

export interface ResumeDetailDto {
  id: number;
  title: string;
  user_name: string;
  summary: string;
  job_id: number | null;
  photo_url: string | null;
  created_at: string;
  updated_at: string;
  pdf_url: string;
  sections: ResumeDetailSectionDto[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

function norm(input: string): string {
  return String(input || "").toLowerCase().replace(/[\s\-_/.()（）【】\[\]:：*]+/g, "");
}

function fnv1a(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function splitDateRange(raw: string): { startDate: string; endDate: string } {
  const s = str(raw);
  if (!s) return { startDate: "", endDate: "" };
  const parts = s.split(/\s*(?:[-–—~至到])\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) return { startDate: parts[0], endDate: parts.slice(1).join("-") };
  return { startDate: parts[0] ?? "", endDate: "" };
}

function contactValue(contacts: Array<{ label: string; value: string }>, re: RegExp): string {
  for (const c of contacts) {
    if (re.test(c.label) || re.test(c.value)) return c.value.trim();
  }
  return "";
}

function asArray(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) return [];
  return v.filter(isObj);
}

function titleParts(raw: string): [string, string] {
  const parts = raw.split(/\s*[|｜]\s*/).map((s) => s.trim()).filter(Boolean);
  return [parts[0] ?? "", parts.slice(1).join(" · ")];
}

function memoryDates(d: Record<string, unknown>): { startDate: string; endDate: string } {
  // Real OfferU memories use start/end (resumeDraft.ts); legacy/imported rows may use date/period/dates/snake_case.
  const start = str(d.start ?? d.start_date ?? d.startDate);
  const end = str(d.end ?? d.end_date ?? d.endDate ?? d.graduation_date ?? d.graduationDate);
  if (start || end) return { startDate: start, endDate: end };
  const range = splitDateRange(str(d.date || d.period || d.dates));
  return { startDate: range.startDate, endDate: range.endDate };
}

function memoryEntry(rec: StoredRecord, forcedKind?: "work" | "internship"): Record<string, unknown> {
  const d = rec as Record<string, unknown>;
  const kind = forcedKind === "work" ? "work" : forcedKind === "internship" ? "internship" : str(d.kind);
  const { startDate, endDate } = memoryDates(d);
  const rawTitle = str(d.title || d.name || d.organization || d.company || d.school);
  const [titleMain, titleSub] = titleParts(rawTitle);
  const role = str(d.role || d.subtitle || d.position || d.jobTitle || titleSub);
  const rawBody = str(d.body || d.content || d.description || d.summary);
  const bodyLines = rawBody ? rawBody.split(/\n+/).map((s) => s.replace(/^[-•·\s]+/, "").trim()).filter(Boolean) : [];
  const bullets = Array.isArray(d.bullets) ? d.bullets.map(str).filter(Boolean) : bodyLines;
  const description = rawBody || bullets.join("\n");
  if (kind === "education") {
    return {
      schoolName: str(d.school || d.schoolName || d.organization || titleMain),
      major: str(d.major || d.field || d.majorName || titleSub),
      degree: str(d.degree || d.education || d.educationLevel || ""),
      startDate,
      endDate,
      ...(str(d.gpa) ? { gpa: str(d.gpa) } : {}),
      ...(str(d.mode) ? { mode: str(d.mode) } : {}),
      description,
    };
  }
  if (kind === "project") {
    return {
      projectName: str(d.name || d.projectName || titleMain),
      projectRole: role || titleSub,
      startDate,
      endDate,
      projectDescription: description,
      descriptions: bullets,
    };
  }
  if (kind === "award") {
    return {
      awardName: str(d.awardName || d.name || titleMain || rawBody),
      date: str(d.awardedAt || d.awardDate || d.date || d.said_at || startDate),
      ...(str(d.issuer || d.organization || d.grantor) ? { issuer: str(d.issuer || d.organization || d.grantor) } : {}),
      description,
      descriptions: bullets,
    };
  }
  if (kind === "certificate" || kind === "certificates") {
    return {
      certificateName: str(d.certificateName || d.name || titleMain || rawBody),
      date: str(d.date || d.awardedAt || startDate),
      ...(str(d.issuer || d.organization) ? { issuer: str(d.issuer || d.organization) } : {}),
      description,
      descriptions: bullets,
    };
  }
  if (kind === "skill") {
    return { skillName: str(d.skillName || titleMain || rawBody), description: description || rawBody };
  }
  if (kind === "personalExperience" || kind === "personal_experience") {
    return {
      experienceName: str(d.name || d.experienceName || titleMain),
      role: role || titleSub,
      startDate,
      endDate,
      description,
      descriptions: bullets,
    };
  }
  if (kind === "internship") {
    return {
      internshipCompany: str(d.company || d.companyName || d.organization || titleMain),
      internshipPosition: role || titleSub,
      startDate,
      endDate,
      description,
      descriptions: bullets,
    };
  }
  return {
    companyName: str(d.company || d.companyName || d.organization || titleMain),
    jobTitle: role || titleSub,
    startDate,
    endDate,
    workDescription: description,
    descriptions: bullets,
  };
}

function resumeItemToRecord(sectionType: string, item: { title: string; subtitle: string; date: string; location: string; bullets: string[]; text: string }): Record<string, unknown> {
  const range = splitDateRange(item.date);
  const desc = [item.text, ...item.bullets].map((s) => s.trim()).filter(Boolean).join("\n");
  if (sectionType === "education") {
    return { schoolName: item.title, major: item.subtitle, degree: item.location || "", startDate: range.startDate, endDate: range.endDate, description: desc };
  }
  if (sectionType === "project") {
    return { projectName: item.title, projectRole: item.subtitle, startDate: range.startDate, endDate: range.endDate, projectDescription: desc, descriptions: item.bullets };
  }
  if (sectionType === "internship") {
    return { internshipCompany: item.title, internshipPosition: item.subtitle, startDate: range.startDate, endDate: range.endDate, description: desc, descriptions: item.bullets };
  }
  if (sectionType === "awards") {
    return { awardName: item.title, date: item.date, description: desc };
  }
  if (sectionType === "skills") {
    return { skillName: item.title || desc, description: desc };
  }
  return { companyName: item.title, jobTitle: item.subtitle, startDate: range.startDate, endDate: range.endDate, workDescription: desc, descriptions: item.bullets };
}

export function countSmartFillProfileFields(p: SmartFillProfileNormalized): number {
  let n = 0;
  for (const v of Object.values(p.basic)) if (str(v)) n += 1;
  if (str(p.resumeArchive.personalSummary)) n += 1;
  for (const arr of [
    p.resumeArchive.education, p.resumeArchive.workExperiences, p.resumeArchive.internshipExperiences,
    p.resumeArchive.projects, p.resumeArchive.skills, p.resumeArchive.certificates,
    p.resumeArchive.awards, p.resumeArchive.personalExperiences,
  ]) {
    if (arr.length > 0) n += arr.length;
  }
  return n;
}

export function sortResumeDocs(docs: StoredRecord[]): StoredRecord[] {
  return docs.filter((d) => d.kind === "resume").sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")) || b.id - a.id);
}

export async function projectSmartFillProfile(store: CoreStore, options: { resumeId?: number | null } = {}): Promise<SmartFillProfileNormalized> {
  const [profileDoc, memories, docs] = await Promise.all([store.first("profile"), store.all("memory"), store.all("doc")]);
  const p = (profileDoc ?? {}) as Record<string, unknown>;
  const baseInfo = isObj(p.base_info_json) ? p.base_info_json : {};
  const personalArchive = isObj(baseInfo.personal_archive) ? baseInfo.personal_archive : {};
  const existingResumeArchive = isObj(personalArchive.resumeArchive)
    ? personalArchive.resumeArchive
    : isObj(p.resumeArchive) ? p.resumeArchive : {};
  const existingAppArchive = isObj(personalArchive.applicationArchive)
    ? personalArchive.applicationArchive
    : isObj(p.applicationArchive) ? p.applicationArchive : {};
  const resumes = sortResumeDocs(docs);
  const pickedResumeDoc = (options.resumeId ? resumes.find((d) => d.id === options.resumeId) : null) ?? resumes.find((d) => !d.job_id) ?? resumes[0] ?? null;
  const parsedResume = pickedResumeDoc ? resumeOf(pickedResumeDoc as Record<string, unknown>) : null;
  const contacts = parsedResume?.basics.contacts ?? [];

  // Same confirmation semantics as resume tailoring / fact gates: old rows without `confirmed`
  // count as confirmed; Agent drafts (confirmed=false), preferences, practice/mock sources do not.
  const confirmed = memories.filter((m) => isConfirmedFactMemory(m));
  const kindOf = (m: StoredRecord) => str((m as Record<string, unknown>).kind);
  const isJobExperience = (m: StoredRecord) => {
    const mode = str((m as Record<string, unknown>).mode);
    return kindOf(m) === "work" || (kindOf(m) === "experience" && (mode === "全职" || mode === "兼职"));
  };
  const isInternExperience = (m: StoredRecord) => {
    const kind = kindOf(m);
    const mode = str((m as Record<string, unknown>).mode);
    return kind === "internship" || (kind === "experience" && !(mode === "全职" || mode === "兼职"));
  };
  const eduMem = confirmed.filter((m) => kindOf(m) === "education").map((m) => memoryEntry(m));
  const workMem = confirmed.filter(isJobExperience).map((m) => memoryEntry(m, "work"));
  const internMem = confirmed.filter(isInternExperience).map((m) => memoryEntry(m, "internship"));
  const projectMem = confirmed.filter((m) => kindOf(m) === "project").map((m) => memoryEntry(m));
  const skillMem = confirmed.filter((m) => kindOf(m) === "skill").map((m) => memoryEntry(m));
  const awardMem = confirmed.filter((m) => kindOf(m) === "award").map((m) => memoryEntry(m));
  const certMem = confirmed.filter((m) => kindOf(m) === "certificate" || kindOf(m) === "certificates").map((m) => memoryEntry(m));
  const personalMem = confirmed.filter((m) => kindOf(m) === "personalExperience" || kindOf(m) === "personal_experience").map((m) => memoryEntry(m));

  let education = eduMem.length ? eduMem : asArray(existingResumeArchive.education);
  let workExperiences = workMem.length ? workMem : asArray(existingResumeArchive.workExperiences);
  let internshipExperiences = internMem.length ? internMem : asArray(existingResumeArchive.internshipExperiences);
  let projects = projectMem.length ? projectMem : asArray(existingResumeArchive.projects);
  let skills = skillMem.length ? skillMem : asArray(existingResumeArchive.skills);
  let awards = awardMem.length ? awardMem : asArray(existingResumeArchive.awards);
  let certificates = certMem.length ? certMem : asArray(existingResumeArchive.certificates);
  let personalExperiences = personalMem.length ? personalMem : asArray(existingResumeArchive.personalExperiences);

  let resumeSummary = "";
  if (parsedResume) {
    for (const sec of parsedResume.sections) {
      if (sec.hidden) continue;
      if (sec.type === "summary" && !resumeSummary) resumeSummary = sec.items.map((it) => [it.text, ...it.bullets].join(" ")).join("\n").trim();
      else if (sec.type === "education" && !education.length) education = sec.items.map((it) => resumeItemToRecord("education", it));
      else if (sec.type === "internship" && !internshipExperiences.length) internshipExperiences = sec.items.map((it) => resumeItemToRecord("internship", it));
      else if (sec.type === "work" && !workExperiences.length) workExperiences = sec.items.map((it) => resumeItemToRecord("work", it));
      else if (sec.type === "project" && !projects.length) projects = sec.items.map((it) => resumeItemToRecord("project", it));
      else if (sec.type === "awards" && !awards.length) awards = sec.items.map((it) => resumeItemToRecord("awards", it));
      else if (sec.type === "skills" && !skills.length) skills = sec.items.map((it) => resumeItemToRecord("skills", it));
    }
  }

  const pSchool = str(p.school || p.schoolName || baseInfo.school || baseInfo.schoolName);
  const pMajor = str(p.major || p.majorName || baseInfo.major);
  const pDegree = str(p.degree || p.education || baseInfo.degree);
  const pGradYear = str(p.grad_year || p.graduation_year || p.gradYear || baseInfo.grad_year || baseInfo.graduation_year);
  const pEnrollYear = str(p.enroll_year || p.edu_start || p.start_year || baseInfo.enroll_year);
  if (!education.length && (pSchool || pMajor || pDegree || pGradYear)) {
    education = [{
      schoolName: pSchool,
      major: pMajor,
      degree: pDegree,
      startDate: pEnrollYear,
      endDate: pGradYear,
      ...(str(p.mode || p.edu_mode) ? { mode: str(p.mode || p.edu_mode) } : {}),
      description: "",
    }];
  }

  const fullName = str(p.name || p.fullName || baseInfo.name || parsedResume?.basics.name);
  const phone = str(p.phone || baseInfo.phone || contactValue(contacts, /手机|电话|phone|mobile|tel/i));
  const email = str(p.email || baseInfo.email || contactValue(contacts, /邮箱|email|mail|@/i));
  const city = str(p.city || p.current_city || baseInfo.current_city || contactValue(contacts, /城市|地址|city|location/i));
  const targetRole = str(p.target || p.target_role || p.targetRole || p.job_intention || baseInfo.job_intention || parsedResume?.basics.target);
  const website = str(p.website || p.portfolio || baseInfo.website || contactValue(contacts, /网站|博客|作品|website|portfolio/i));
  const github = str(p.github || baseInfo.github || contactValue(contacts, /github/i));
  const linkedin = str(p.linkedin || baseInfo.linkedin || contactValue(contacts, /linkedin|领英/i));
  const summary = str(p.about || p.summary || p.personal_summary || p.bio || p.headline || baseInfo.personal_summary || resumeSummary);

  const normalized: SmartFillProfileNormalized = {
    profileVersion: str(personalArchive.schemaVersion || p.profileVersion || "offeru-v1"),
    available_count: 0,
    basic: { fullName, phone, email, city, targetRole, website, github, linkedin, summary },
    resumeArchive: {
      personalSummary: summary,
      education, workExperiences, internshipExperiences, projects, skills, certificates, awards, personalExperiences,
    },
    applicationArchive: {
      shared: isObj(existingAppArchive.shared) ? existingAppArchive.shared : {},
      identityContact: isObj(existingAppArchive.identityContact) ? existingAppArchive.identityContact : { chineseName: fullName, phone, email, currentCity: city },
      jobPreference: isObj(existingAppArchive.jobPreference) ? existingAppArchive.jobPreference : { expectedPosition: targetRole },
      campusFields: isObj(existingAppArchive.campusFields) ? existingAppArchive.campusFields : {},
      relationshipCompliance: isObj(existingAppArchive.relationshipCompliance) ? existingAppArchive.relationshipCompliance : {},
      sourceReferral: isObj(existingAppArchive.sourceReferral) ? existingAppArchive.sourceReferral : {},
      attachments: isObj(existingAppArchive.attachments) ? existingAppArchive.attachments : {},
    },
    // Never project unrelated raw archive blobs to the extension (sync credentials / legacy sections).
    syncSettings: {},
    sections: [],
  };
  normalized.available_count = countSmartFillProfileFields(normalized);
  return normalized;
}

const BASIC_CATALOG_DEFS: Array<{ path: string; label: string; valueType: SmartFillProfileValueType; aliases: string[]; get: (p: SmartFillProfileNormalized) => string }> = [
  { path: "basic.fullName", label: "姓名", valueType: "text", aliases: ["姓名", "真实姓名", "中文名", "full name", "name", "your name"], get: (p) => p.basic.fullName },
  { path: "basic.phone", label: "手机号", valueType: "phone", aliases: ["手机号", "手机号码", "联系电话", "电话", "phone", "mobile", "telephone"], get: (p) => p.basic.phone },
  { path: "basic.email", label: "邮箱", valueType: "email", aliases: ["邮箱", "电子邮箱", "email", "e-mail"], get: (p) => p.basic.email },
  { path: "basic.city", label: "所在城市", valueType: "text", aliases: ["所在城市", "现居住城市", "城市", "现居地", "city", "location", "current city"], get: (p) => p.basic.city },
  { path: "basic.targetRole", label: "目标岗位", valueType: "text", aliases: ["目标岗位", "期望职位", "求职意向", "target role", "desired position"], get: (p) => p.basic.targetRole },
  { path: "basic.website", label: "个人网站", valueType: "url", aliases: ["个人网站", "主页", "作品集", "website", "portfolio", "personal website"], get: (p) => p.basic.website },
  { path: "basic.github", label: "GitHub", valueType: "url", aliases: ["github", "代码仓库"], get: (p) => p.basic.github },
  { path: "basic.linkedin", label: "LinkedIn", valueType: "url", aliases: ["linkedin", "领英", "linkedin url"], get: (p) => p.basic.linkedin },
  { path: "resumeArchive.personalSummary", label: "个人简介", valueType: "long-text", aliases: ["个人简介", "自我评价", "个人优势", "summary", "cover letter", "about"], get: (p) => p.resumeArchive.personalSummary || p.basic.summary },
];

const ENTRY_KEY_LABELS: Record<string, { label: string; aliases: string[]; valueType: SmartFillProfileValueType }> = {
  schoolName: { label: "学校名称", aliases: ["学校", "毕业院校", "院校", "school", "university"], valueType: "text" },
  major: { label: "专业", aliases: ["专业名称", "major", "field of study"], valueType: "text" },
  degree: { label: "学历", aliases: ["学位", "学历层次", "degree", "education level"], valueType: "choice" },
  gpa: { label: "GPA", aliases: ["成绩", "绩点", "gpa"], valueType: "number" },
  startDate: { label: "开始时间", aliases: ["入学时间", "起始时间", "start date", "from"], valueType: "date" },
  endDate: { label: "结束时间", aliases: ["毕业时间", "结束日期", "end date", "graduation date", "to"], valueType: "date" },
  companyName: { label: "公司名称", aliases: ["公司", "工作单位", "employer", "company"], valueType: "text" },
  internshipCompany: { label: "实习公司", aliases: ["公司", "公司名称", "company"], valueType: "text" },
  jobTitle: { label: "职位名称", aliases: ["职位", "岗位", "title", "position", "role"], valueType: "text" },
  internshipPosition: { label: "实习职位", aliases: ["职位", "岗位", "role", "position"], valueType: "text" },
  projectName: { label: "项目名称", aliases: ["项目", "project name"], valueType: "text" },
  projectRole: { label: "项目角色", aliases: ["担任职务", "角色", "role"], valueType: "text" },
  projectDescription: { label: "项目描述", aliases: ["项目简介", "description"], valueType: "long-text" },
  workDescription: { label: "工作内容", aliases: ["工作职责", "工作描述", "description", "responsibilities"], valueType: "long-text" },
  description: { label: "描述", aliases: ["职责", "内容", "简介", "description"], valueType: "long-text" },
  descriptions: { label: "描述列表", aliases: ["描述", "职责", "内容", "details", "descriptions"], valueType: "long-text" },
  awardName: { label: "奖项名称", aliases: ["荣誉", "获奖", "award"], valueType: "text" },
  awardDate: { label: "获奖时间", aliases: ["获奖日期", "颁奖时间", "award date"], valueType: "date" },
  date: { label: "时间", aliases: ["获奖时间", "日期", "date", "time"], valueType: "date" },
  issuer: { label: "颁发机构", aliases: ["颁发单位", "issuer", "organization"], valueType: "text" },
  certificateName: { label: "证书名称", aliases: ["证书", "资格证书", "certificate"], valueType: "text" },
  experienceName: { label: "经历名称", aliases: ["个人经历", "活动名称", "experience"], valueType: "text" },
  role: { label: "角色", aliases: ["担任角色", "职务", "role"], valueType: "text" },
  skillName: { label: "技能", aliases: ["专业技能", "skills", "skill"], valueType: "text" },
};

const ARCHIVE_MODULES: Array<{ archiveKey: keyof SmartFillProfileNormalized["resumeArchive"]; moduleName: string; sectionType: string; aliases: string[] }> = [
  { archiveKey: "education", moduleName: "教育经历", sectionType: "education", aliases: ["教育", "教育背景", "education"] },
  { archiveKey: "internshipExperiences", moduleName: "实习经历", sectionType: "internship", aliases: ["实习", "internship"] },
  { archiveKey: "workExperiences", moduleName: "工作经历", sectionType: "work", aliases: ["工作", "职业经历", "work", "experience"] },
  { archiveKey: "projects", moduleName: "项目经历", sectionType: "project", aliases: ["项目", "project"] },
  { archiveKey: "awards", moduleName: "获奖经历", sectionType: "award", aliases: ["奖项", "荣誉", "award"] },
  { archiveKey: "certificates", moduleName: "证书", sectionType: "certificate", aliases: ["证书", "资格证书", "certificate"] },
  { archiveKey: "skills", moduleName: "技能特长", sectionType: "skill", aliases: ["技能", "skill"] },
  { archiveKey: "personalExperiences", moduleName: "个人经历", sectionType: "personalExperience", aliases: ["个人经历", "校园经历", "personal experience"] },
];

export function buildSmartFillCatalog(profile: SmartFillProfileNormalized, includeValues = false): SmartFillCatalogItem[] {
  const items: SmartFillCatalogItem[] = [];
  for (const def of BASIC_CATALOG_DEFS) {
    const val = def.get(profile);
    items.push({
      key: def.path, path: def.path, label: def.label,
      categoryKey: def.path.startsWith("basic.") ? "basic" : "summary",
      categoryLabel: def.path.startsWith("basic.") ? "基本信息" : "个人简介",
      sectionType: def.path.startsWith("basic.") ? "basic" : "summary",
      valueType: def.valueType, aliases: def.aliases, sourceRef: `profile/${def.path}`,
      signature: fnv1a(`${def.path}::${def.label}`), ...(includeValues ? { value: val } : {}),
    });
  }
  for (const mod of ARCHIVE_MODULES) {
    const list = profile.resumeArchive[mod.archiveKey];
    if (!Array.isArray(list)) continue;
    list.forEach((entry, idx) => {
      if (!isObj(entry)) return;
      for (const [k, raw] of Object.entries(entry)) {
        const meta = ENTRY_KEY_LABELS[k];
        if (!meta) continue;
        const val = Array.isArray(raw) ? raw.map(str).filter(Boolean).join("\n") : str(raw);
        if (!val && !includeValues) continue;
        const path = `resumeArchive.${mod.archiveKey}.${idx}.${k}`;
        items.push({
          key: path, path, label: meta.label, categoryKey: mod.sectionType, categoryLabel: mod.moduleName,
          sectionType: mod.sectionType, itemIndex: idx + 1, valueType: meta.valueType, aliases: meta.aliases,
          sourceRef: `${mod.moduleName}/第${idx + 1}条/${meta.label}`,
          signature: fnv1a(`${path}::${meta.label}::${idx + 1}`), ...(includeValues ? { value: val } : {}),
        });
      }
    });
  }
  return items;
}

const SENSITIVE_BLOCK = /密码|口令|身份证|证件号|护照|银行卡|\b(?:password|passcode|ssn|passport|credit.?card)\b/i;
// Field-map fragments are free text: also reject third-party/family/sensitive labels so
// the applicant's own phone/name can never be returned for e.g. "紧急联系人电话".
const FIELD_MAP_SENSITIVE_BLOCK = /密码|口令|身份证|证件号|护照|银行卡|薪资|工资|期望月薪|婚姻|性别|民族|政治面貌|健康|残疾|宗教|出生|年龄|公民|国籍|工作许可|犯罪|背景调查|紧急联系人|联系人(?!信息)|家庭|亲属|家属|父亲|母亲|父母|家长|双亲|配偶|监护人|证明人|推荐人|内推|HR\s*(?:邮箱|email|mail)|\b(?:password|passcode|ssn|passport|credit.?card|salary|compensation|marital|gender|sex|ethnicity|disability|religion|birthday|birth.?date|age|citizen|nationality|criminal|emergency|referral|reference(?:s)?(?![\s_.-]*(?:code|number|no\.?|id)\b)|referee(?:s)?|spouse(?:s)?|parent(?:s)?(?![\s_.-]*company\b)|guardian(?:s)?|famil(?:y|ies)(?![\s_.-]*name\b)|consent|agreement|privacy)\b/i;

export function deterministicSmartFillMap(
  fields: SmartFillFieldCandidate[],
  catalogInput: SmartFillCatalogItem[] | undefined,
  profile: SmartFillProfileNormalized,
  runId: string,
): { mappings: SmartFillAiMapping[]; runId: string } {
  const catalog = catalogInput && catalogInput.length > 0 ? catalogInput : buildSmartFillCatalog(profile, false);
  const mappings: SmartFillAiMapping[] = [];
  for (const f of fields) {
    const fieldId = str(f.fieldId);
    if (!fieldId) continue;
    const rawText = [f.label, f.semanticLabel, f.level2Title, f.name, f.placeholder].filter(Boolean).join(" ");
    if (f.inputType === "password" || f.controlType === "file-upload" || SENSITIVE_BLOCK.test(rawText)) continue;
    const targetNorm = norm(f.semanticLabel || f.level2Title || f.label || f.name || f.placeholder || "");
    if (!targetNorm) continue;
    const modNorm = norm(f.level1Title || f.moduleName || "");
    const wantIdx = f.repeatGroupIndex && f.repeatGroupIndex > 0 ? f.repeatGroupIndex : 1;
    let best: { item: SmartFillCatalogItem; score: number } | null = null;
    for (const item of catalog) {
      let score = 0;
      const names = [item.label, ...(item.aliases || [])].map(norm).filter(Boolean);
      if (names.includes(targetNorm)) score = 0.96;
      else if (names.some((n) => n.length >= 2 && (targetNorm.includes(n) || n.includes(targetNorm)))) score = 0.84;
      if (!score) continue;
      if (modNorm && item.categoryLabel) {
        const catNorm = norm(item.categoryLabel);
        if (catNorm === modNorm || catNorm.includes(modNorm) || modNorm.includes(catNorm)) score += 0.03;
      }
      if (item.itemIndex && item.itemIndex === wantIdx) score += 0.01;
      if (!best || score > best.score) best = { item, score };
    }
    if (best && best.score >= 0.82) {
      mappings.push({
        fieldId, profilePath: best.item.path, catalogKey: best.item.key,
        confidence: Math.min(0.99, Number(best.score.toFixed(2))),
        intent: best.item.label, category: best.item.categoryLabel,
        ...(best.item.itemIndex ? { itemIndex: best.item.itemIndex } : {}),
        reason: "deterministic-catalog-match", transform: { type: "none" }, source: "backend",
      });
    }
  }
  return { mappings, runId };
}

export function matchSmartFillFieldMap(fragments: SmartFillFieldMapFragment[], profile: SmartFillProfileNormalized): { ok: true; mappings: SmartFillFieldMapEntry[] } {
  const catalog = buildSmartFillCatalog(profile, true);
  const mappings: SmartFillFieldMapEntry[] = fragments.slice(0, 200).map((frag) => {
    const modNorm = norm(frag.module_name);
    const lblNorm = norm(frag.field_label);
    const wantIdx = Math.max(1, Number(frag.item_index) || 1);
    if (FIELD_MAP_SENSITIVE_BLOCK.test(`${frag.module_name} ${frag.field_label}`)) {
      return { module_name: frag.module_name, field_label: frag.field_label, item_index: frag.item_index, value: null, match_type: "NONE", archive_path: null };
    }
    let best: { item: SmartFillCatalogItem; match: "EXACT" | "ALIAS" } | null = null;
    for (const item of catalog) {
      if (!item.value) continue;
      const catNorm = norm(item.categoryLabel);
      const modMatch = !modNorm || catNorm === modNorm || catNorm.includes(modNorm) || modNorm.includes(catNorm) || modNorm === norm(item.sectionType);
      if (!modMatch) continue;
      if (item.itemIndex && item.itemIndex !== wantIdx) continue;
      if (norm(item.label) === lblNorm) { best = { item, match: "EXACT" }; break; }
      if (!best && item.aliases.some((a) => norm(a) === lblNorm || (norm(a).length >= 2 && lblNorm.includes(norm(a))))) best = { item, match: "ALIAS" };
    }
    if (!best) return { module_name: frag.module_name, field_label: frag.field_label, item_index: frag.item_index, value: null, match_type: "NONE", archive_path: null };
    return { module_name: frag.module_name, field_label: frag.field_label, item_index: frag.item_index, value: best.item.value ?? null, match_type: best.match, archive_path: best.item.path };
  });
  return { ok: true, mappings };
}

export function computeSmartFillModuleCounts(profile: SmartFillProfileNormalized): { ok: true; modules: SmartFillModuleCountEntry[] } {
  const modules: SmartFillModuleCountEntry[] = ARCHIVE_MODULES.map((mod) => ({
    module_name: mod.moduleName, field_name: String(mod.archiveKey),
    count: Array.isArray(profile.resumeArchive[mod.archiveKey]) ? profile.resumeArchive[mod.archiveKey].length : 0,
  })).filter((m) => m.count > 0);
  return { ok: true, modules };
}

const OPTION_ALIASES: string[][] = [
  ["本科", "学士", "bachelor", "b.s.", "b.a.", "undergraduate"],
  ["硕士", "研究生", "master", "m.s.", "m.a.", "graduate"],
  ["博士", "phd", "ph.d.", "doctorate"],
  ["大专", "专科", "associate"],
  ["男", "male"], ["女", "female"],
  ["是", "yes", "true", "已同意"], ["否", "no", "false"],
];

const isAsciiAlias = (s: string): boolean => /^[a-z0-9.]+$/i.test(s);

/** Match an alias against a normalized value without false hits on 1-char / short Latin aliases. */
function aliasMatches(alias: string, value: string, allowContains: boolean): boolean {
  const a = norm(alias);
  if (!a || !value) return false;
  if (a === value) return true;
  if (!allowContains) return false;
  if (a.length < 2) return false;
  if (isAsciiAlias(a)) {
    if (a.length < 3) return false;
    // ASCII aliases only match at token/prefix edge of a longer value, not arbitrary substrings ("no" in "not applicable").
    return value === a || value.startsWith(a);
  }
  return value.includes(a);
}

export function matchSmartFillOption(input: { candidates: string[]; resume_value: string; level1_title?: string; level2_title?: string }): SmartFillOptionMatchResult {
  const target = norm(input.resume_value);
  const candidates = (input.candidates || []).map((c) => String(c ?? "").trim()).filter(Boolean);
  if (!target || !candidates.length) return { ok: true, value: "", matchType: "NONE", confidence: 0 };
  for (const c of candidates) if (norm(c) === target) return { ok: true, value: c, matchType: "EXACT", confidence: 1 };
  const group = OPTION_ALIASES.find((g) => g.some((a) => aliasMatches(a, target, true)));
  if (group) {
    for (const c of candidates) {
      const cn = norm(c);
      if (group.some((a) => aliasMatches(a, cn, true))) return { ok: true, value: c, matchType: "ALIAS", confidence: 0.92 };
    }
  }
  const asciiOnly = (value: string) => /^[a-z0-9.]+$/i.test(value);
  const asciiTokenIn = (needle: string, haystack: string): boolean => {
    const n = needle.toLowerCase().trim();
    const h = haystack.toLowerCase();
    if (!n) return false;
    let from = 0;
    while (from <= h.length - n.length) {
      const at = h.indexOf(n, from);
      if (at < 0) return false;
      const before = at > 0 ? h[at - 1] : "";
      const after = h[at + n.length] ?? "";
      if (!/[a-z0-9]/i.test(before) && !/[a-z0-9]/i.test(after)) return true;
      from = at + 1;
    }
    return false;
  };
  const rawTarget = String(input.resume_value || "");
  for (const c of candidates) {
    const cn = norm(c);
    if (!cn || Math.min(cn.length, target.length) < 2) continue;
    let matched = false;
    if (asciiOnly(cn) || asciiOnly(target)) {
      matched = asciiTokenIn(rawTarget, c) || asciiTokenIn(c, rawTarget);
    } else {
      matched = cn.includes(target) || target.includes(cn);
    }
    if (matched) {
      const ratio = Math.min(cn.length, target.length) / Math.max(cn.length, target.length);
      return { ok: true, value: c, matchType: "CONTAINS", confidence: Number(Math.max(0.6, ratio).toFixed(2)) };
    }
  }
  return { ok: true, value: "", matchType: "NONE", confidence: 0 };
}

const SAFE_ARCHIVE_KEYS = new Set([
  "education", "workExperiences", "internshipExperiences", "projects", "skills",
  "certificates", "awards", "personalExperiences",
]);

const BASIC_PATH_SET = new Set(BASIC_CATALOG_DEFS.map((def) => def.path));

/** Only structural catalog paths may be cached/logged; raw user values or free-form strings are dropped. */
export function isSafeSmartFillProfilePath(value: string): boolean {
  if (!value || value.length > 160) return false;
  if (BASIC_PATH_SET.has(value)) return true;
  const resume = /^resumeArchive\.([A-Za-z]+)\.(\d{1,3})\.([A-Za-z][A-Za-z0-9_]{0,40})$/.exec(value);
  if (resume) return SAFE_ARCHIVE_KEYS.has(resume[1]) && Object.prototype.hasOwnProperty.call(ENTRY_KEY_LABELS, resume[3]);
  return /^applicationArchive\.(shared|identityContact|jobPreference|campusFields|relationshipCompliance|sourceReferral|attachments)(?:\.[A-Za-z0-9_]{1,40}){1,4}$/.test(value);
}

function sanitizeTransform(raw: unknown): SmartFillAiTransform | undefined {
  if (!isObj(raw)) return undefined;
  const type = str(raw.type);
  if (type === "none") return { type: "none" };
  if (type === "date_part") {
    const part = raw.part === "month" || raw.part === "day" ? raw.part : "year";
    return { type, part };
  }
  if (type === "phone_part") {
    return { type, part: raw.part === "countryCode" ? "countryCode" : "nationalNumber" };
  }
  if (type === "boolean_choice") {
    const trueValue = str(raw.trueValue).slice(0, 40) || "是";
    const falseValue = str(raw.falseValue).slice(0, 40) || "否";
    return { type, trueValue, falseValue };
  }
  if (type === "join") {
    return { type, separator: str(raw.separator).slice(0, 10) || ", " };
  }
  return undefined;
}

/** Strip raw user values/free text from cached/logged SmartFill mappings (structural keys only). */
export function sanitizeStructuralMappings(input: unknown): SmartFillAiMapping[] {
  if (!Array.isArray(input)) return [];
  const out: SmartFillAiMapping[] = [];
  for (const raw of input.slice(0, 200)) {
    if (!isObj(raw)) continue;
    const fieldId = str(raw.fieldId).slice(0, 120);
    if (!fieldId) continue;
    const profilePathRaw = str(raw.profilePath);
    const catalogKeyRaw = str(raw.catalogKey);
    const profilePath = isSafeSmartFillProfilePath(profilePathRaw) ? profilePathRaw : "";
    const catalogKey = isSafeSmartFillProfilePath(catalogKeyRaw) ? catalogKeyRaw : "";
    if (!profilePath && !catalogKey) continue;
    const itemIndex = Number(raw.itemIndex);
    const transform = sanitizeTransform(raw.transform);
    out.push({
      fieldId,
      ...(profilePath ? { profilePath } : {}),
      ...(catalogKey ? { catalogKey } : {}),
      confidence: Number.isFinite(Number(raw.confidence)) ? Math.max(0, Math.min(1, Number(raw.confidence))) : 0,
      ...(Number.isInteger(itemIndex) && itemIndex > 0 && itemIndex <= 1000 ? { itemIndex } : {}),
      ...(transform ? { transform } : {}),
      source: raw.source === "plugin-direct" ? "plugin-direct" : "backend",
    });
  }
  return out;
}

export function resumeListItemDto(doc: StoredRecord, profileName: string): ResumeListItemDto {
  const parsed = resumeOf(doc as Record<string, unknown>);
  return {
    id: doc.id, user_name: parsed.basics.name || profileName || "", title: str(doc.title) || "未命名简历",
    job_id: typeof doc.job_id === "number" ? doc.job_id : null,
    photo_url: typeof doc.photo_url === "string" ? doc.photo_url : null,
    source_mode: str(doc.source_mode),
    created_at: String(doc.created_at || ""), updated_at: String(doc.updated_at || ""),
  };
}

export function resumeDetailDto(doc: StoredRecord, profileName: string): ResumeDetailDto {
  const parsed = resumeOf(doc as Record<string, unknown>);
  const summarySec = parsed.sections.find((s) => s.type === "summary");
  const summary = summarySec ? summarySec.items.map((it) => [it.text, ...it.bullets].filter(Boolean).join(" ")).join("\n").trim() : "";
  return {
    id: doc.id, title: str(doc.title) || "未命名简历", user_name: parsed.basics.name || profileName || "", summary,
    job_id: typeof doc.job_id === "number" ? doc.job_id : null,
    photo_url: typeof doc.photo_url === "string" ? doc.photo_url : null,
    created_at: String(doc.created_at || ""), updated_at: String(doc.updated_at || ""),
    pdf_url: `/api/resume/${doc.id}/pdf`,
    sections: parsed.sections.filter((s) => s.type !== "summary").map((s) => ({
      section_type: s.type, title: s.title, visible: !s.hidden,
      content_json: s.items.map((it) => ({
        title: it.title,
        subtitle: it.subtitle,
        date: it.date,
        ...(it.location ? { location: it.location } : {}),
        text: [it.text, ...it.bullets].map((part) => String(part || "").trim()).filter(Boolean).join("；"),
      })),
    })),
  };
}
