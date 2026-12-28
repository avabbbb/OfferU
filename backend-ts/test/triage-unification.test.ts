import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  assessLead,
  cityMatchesPreferred,
  classifyRoleFamily,
  detectCityFromText,
  detectCompanySmart,
  detectTitleSmart,
  extractLabeledSalaryText,
  extractExcludedTerms,
  extractPreferredCities,
  isJobExpiredText,
  isExecutiveTitle,
  isJuniorCandidateProfile,
  isLowInformationJd,
  isOfficialCareerUrl,
  isSeniorMismatch,
  isUnrelatedRoleFamily,
  matchRoleSignals,
  matchesExcludedTermNonNegated,
  normalizeCity,
  normalizeCandidateDegree,
  normalizeScreeningRules,
  normalizedJobSignature,
  RANK_UNCERTAIN_RE,
  nowIso,
  parseCompanyMaxSize,
  parseInternDaysPerWeek,
  parseRequiredDegree,
  parseScheduleInstruction,
  runCareerScheduleNow,
  upsertCareerSchedule,
  parseSalaryMonthlyRange,
  parseWorkSchedule,
  runInstantZeroTokenTriage,
  runZeroTokenJobTriage,
  saveRecord,
  setUserTimeZone,
  tokenizeBilingual,
  validateJdSample,
  type CoreContext,
} from "@offeru/core";

import { createApp } from "../src/app";
import { SqliteCoreStore } from "../src/store";

let stores: SqliteCoreStore[] = [];
let jobCounter = 1;
afterEach(() => { for (const store of stores) store.close(); stores = []; setUserTimeZone(null); });
function newStore() {
  const store = new SqliteCoreStore(":memory:");
  stores.push(store);
  return store;
}
const ctx = (): CoreContext => ({ actor: "你", now: nowIso(), today: "2026-12-25" });

async function snapshot(store: SqliteCoreStore) {
  const out: Record<string, unknown> = {};
  for (const type of ["profile", "memory", "job", "event", "doc"] as const) out[type] = await store.all(type);
  out.changes = await store.changes(100);
  return JSON.stringify(out);
}

describe("Module C canonical expiry and deterministic rule parsers", () => {
  it("isJobExpiredText catches closed/stop/filled signals but skips deadline labels, footers and negation", () => {
    for (const text of ["本职位已下线", "职位暂停招聘。", "已招满", "停止招聘", "position filled", "no longer accepting applications", "job expired"]) {
      expect(isJobExpiredText(text).expired, text).toBe(true);
    }
    for (const text of [
      "招聘截止日期：2027-06-30",
      "招聘截止时间：5月1日",
      "未招满，欢迎投递",
      "尚未下线",
      "相似职位已招满",
      "推荐职位\n1. 产品经理 已招满",
      "相似岗位\n1. 产品经理 已招满",
      "相关岗位\n1. 产品经理 已招满",
      "更多职位\n1. 产品经理 已招满",
      "其他职位\n1. 产品经理 已招满",
      "jobs you may like\n1. Product Manager position filled",
      "招聘截止到2027年6月30日",
      "招聘截止日为2027年6月30日",
      "招聘截止 2027-06-30",
      "招聘截止6月30日",
      "招聘截止（2027年6月30日）",
      "招聘截止(2027年6月30日)",
      "招聘截止，2027年6月30日",
      "我们不会停止招聘，欢迎投递",
      "我们不打算停止招聘",
      "热门职位已招满",
      "类似职位已招满",
      "招聘截止前均可投递",
      "招聘截止后统一安排面试",
      "招聘截止以官网为准",
      "招聘截止 招满即止",
      "招聘截止[2027年6月30日]",
      "某方向暂停招聘。",
      "状态：招聘中",
      "Position: Backend Intern",
    ]) {
      expect(isJobExpiredText(text).expired, text).toBe(false);
    }
    expect(isJobExpiredText("暂停招聘该岗位").expired).toBe(true);
    expect(isJobExpiredText("暂停招聘此岗位").expired).toBe(true);
    expect(isJobExpiredText("暂停招聘。").expired).toBe(true);
    expect(isJobExpiredText("招聘截止。").expired).toBe(true);
    expect(isJobExpiredText("招聘截止\n2027年6月30日").expired).toBe(false);
    expect(isJobExpiredText("招聘截止\n岗位招满即止").expired).toBe(false);
    expect(isJobExpiredText("招聘截止\n即日起").expired).toBe(false);
    expect(isJobExpiredText("如职位已招满将提前下线").expired).toBe(false);
    expect(isJobExpiredText("若岗位已下线请关注其他职位").expired).toBe(false);
    expect(isJobExpiredText("不是已经停止招聘").expired).toBe(false);
    expect(isJobExpiredText("position is now filled").expired).toBe(true);
    expect(isJobExpiredText("招聘截止\n请于2027年6月30日前投递").expired).toBe(false);
    expect(isJobExpiredText("招聘截止\n投递方式：官网").expired).toBe(false);
    expect(isJobExpiredText("该岗位已经下线").expired).toBe(true);
    expect(isJobExpiredText("该职位已经下线").expired).toBe(true);
    expect(isJobExpiredText("状态：已关闭").expired).toBe(true);
    expect(isJobExpiredText("Status: Closed").expired).toBe(true);
    expect(isJobExpiredText("The job has expired").expired).toBe(true);
    expect(isJobExpiredText("招聘截止；2027年6月30日").expired).toBe(false);
    expect(isJobExpiredText("招聘截止；请尽快投递").expired).toBe(false);
    expect(isJobExpiredText("招聘截止\n尽快投递").expired).toBe(false);
    expect(isJobExpiredText("状态：Closed").expired).toBe(true);
    expect(isJobExpiredText("状态: closed").expired).toBe(true);
    expect(isJobExpiredText("负责后端开发。\n为你推荐\n1. 产品经理 已招满").expired).toBe(false);
    expect(isJobExpiredText("相关推荐\n1. 产品经理 职位已关闭").expired).toBe(false);
    expect(isJobExpiredText("岗位职责：负责后端研发。".repeat(60) + "\n状态：已招满").expired).toBe(true);
    const longLineEvidence = isJobExpiredText("负责后端开发。".repeat(20) + "本职位已下线").evidence ?? "";
    expect(longLineEvidence).toContain("本职位已下线");
  });

  it("Role Intelligence validates long JDs on raw newlines so trailing status lines are not truncated", () => {
    const longExpired = "岗位职责：负责后端开发。任职要求：熟悉 Go。".repeat(40) + "\n状态：已招满";
    const sample = validateJdSample({
      sample_id: "s1",
      label: "后端开发工程师",
      kind: "public_full_jd",
      tierHint: "peer",
      targetTitle: "后端开发工程师",
      targetJd: "岗位职责：负责后端开发。任职要求：熟悉 Go。",
      text: longExpired,
      sourceVerified: false,
      fetchedFullPage: true,
    });
    expect(sample.expired).toBe(true);
    expect(sample.excluded_reason).toContain("岗位已下线或招聘已结束");
  });

  it("salary parser compares base monthly salary, handles 14薪 as note, bare ranges, daily and foreign currency", () => {
    const fourteen = parseSalaryMonthlyRange("15-25K·14薪");
    expect(fourteen).toMatchObject({ currency: "CNY", unit: "monthly", minMonthly: 15000, maxMonthly: 25000, monthsPerYear: 14, bonusNote: "14薪" });
    expect(parseSalaryMonthlyRange("4000-6000")).toMatchObject({ currency: "CNY", minMonthly: 4000, maxMonthly: 6000 });
    expect(parseSalaryMonthlyRange("8k-12k")).toMatchObject({ currency: "CNY", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange("15K-25K·14薪")).toMatchObject({ currency: "CNY", minMonthly: 15000, maxMonthly: 25000, bonusNote: "14薪" });
    expect(parseSalaryMonthlyRange("15W-25W/年")).toMatchObject({ currency: "CNY", unit: "annual", minMonthly: 12500, maxMonthly: 20833 });
    expect(parseSalaryMonthlyRange("200-300元/天")).toMatchObject({ currency: "CNY", unit: "daily", minDaily: 200, maxDaily: 300 });
    expect(parseSalaryMonthlyRange("20K起")).toMatchObject({ currency: "CNY", unit: "monthly", minMonthly: 20000, maxMonthly: null });
    expect(parseSalaryMonthlyRange("10K以上")).toMatchObject({ minMonthly: 10000, maxMonthly: null });
    expect(parseSalaryMonthlyRange("2万以上")).toMatchObject({ minMonthly: 20000, maxMonthly: null });
    expect(parseSalaryMonthlyRange("不低于15K")).toMatchObject({ minMonthly: 15000, maxMonthly: null });
    expect(parseSalaryMonthlyRange("20K+")).toMatchObject({ minMonthly: 20000, maxMonthly: null });
    expect(parseSalaryMonthlyRange("20K起")).not.toMatchObject({ maxMonthly: 20000 });
    expect(parseSalaryMonthlyRange("年薪 8-12W")).toMatchObject({ unit: "annual", minMonthly: 6667, maxMonthly: 10000 });
    expect(parseSalaryMonthlyRange("年薪8-12万")).toMatchObject({ unit: "annual", minMonthly: 6667, maxMonthly: 10000 });
    expect(parseSalaryMonthlyRange("8-12万元/年")).toMatchObject({ unit: "annual", minMonthly: 6667, maxMonthly: 10000 });
    expect(parseSalaryMonthlyRange("15-25万元/年")).toMatchObject({ unit: "annual", minMonthly: 12500, maxMonthly: 20833 });
    expect(parseSalaryMonthlyRange("20000-30000/年")).toMatchObject({ unit: "annual", minMonthly: 1667, maxMonthly: 2500 });
    expect(parseSalaryMonthlyRange("20000-30000元/年")).toMatchObject({ unit: "annual", minMonthly: 1667, maxMonthly: 2500 });
    expect(parseSalaryMonthlyRange("2000-3000/天")).toMatchObject({ unit: "daily", minDaily: 2000, maxDaily: 3000 });
    expect(parseSalaryMonthlyRange("2000-3000元/天")).toMatchObject({ unit: "daily", minDaily: 2000, maxDaily: 3000 });
    expect(parseSalaryMonthlyRange("15k—25k")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange("8000元-12000元/月")).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange("8,000-12,000元/月")).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange("8000—12000")).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange("年薪15-25K")).toMatchObject({ unit: "annual", minMonthly: 1250, maxMonthly: 2083 });
    expect(parseSalaryMonthlyRange("15K-25K/年")).toMatchObject({ unit: "annual", minMonthly: 1250, maxMonthly: 2083 });
    expect(parseSalaryMonthlyRange("15K/月-25K/月")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange("20000元/月-30000元/月")).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange("月薪：15000")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 15000 });
    expect(parseSalaryMonthlyRange("15000元/天")).toMatchObject({ unit: "daily", minDaily: 15000, maxDaily: 15000 });
    expect(parseSalaryMonthlyRange("15K－25K")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange("¥15,000-25,000/月")).toMatchObject({ currency: "CNY", unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange("≥15K")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: null });
    expect(parseSalaryMonthlyRange(">=15K")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: null });
    expect(parseSalaryMonthlyRange(">15K")).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: null });
    expect(parseSalaryMonthlyRange("日薪4-6K")).toMatchObject({ unit: "daily", minDaily: 4000, maxDaily: 6000 });
    expect(parseSalaryMonthlyRange("20000元/月-30000元")).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange("8000元/月-12000")).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：8-12K，五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：15-25K，五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "福利待遇：15-25K，餐补 200元/天"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：15-25K，年终奖 2-3万"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：五险一金，薪资 15-25K"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "福利待遇：餐补 200元/天，工资 8000-12000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：五险一金，薪资面议"))).toMatchObject({ ambiguous: true });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：住房补贴 1000-2000元"))).toMatchObject({ unit: "unknown", minMonthly: null, maxMonthly: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资待遇：餐补 200元/天"))).toMatchObject({ unit: "unknown", minDaily: null, maxDaily: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪酬待遇：餐补 200元/天"))).toMatchObject({ unit: "unknown", minDaily: null, maxDaily: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "工资待遇：住房补贴 1000-2000元"))).toMatchObject({ unit: "unknown", minMonthly: null, maxMonthly: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：月薪 15-25K，餐补 200元/天"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：面议，团队规模 1000-9999 人"))).toMatchObject({ currency: "UNKNOWN", unit: "unknown", ambiguous: true, minMonthly: null, maxMonthly: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：面议，年终奖 2-3万"))).toMatchObject({ ambiguous: true, minMonthly: null, maxMonthly: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：面议，补贴 1000-2000 元"))).toMatchObject({ ambiguous: true, minMonthly: null, maxMonthly: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("15-25K", "岗位职责：负责产品设计。\n实习补贴：200-300元/天"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪 15-25K\n福利待遇：餐补 200元/天"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange("3万美元")).toMatchObject({ currency: "USD", ambiguous: true });
    expect(extractLabeledSalaryText("", "薪资：15-25K·14薪\n期权10-20万")).toBe("薪资：15-25K·14薪");
  });

  it("schedule, degree, days, size and city parsers follow the hard-condition contract", () => {
    expect(parseWorkSchedule("无需单休，双休")).toMatchObject({ status: "double_rest" });
    expect(parseWorkSchedule("非双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("无需轮班")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不保证双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不承诺周末双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不固定双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不提供双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不保证每周双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不一定双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不能保证每周双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("无法保证双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("无法双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不支持双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不确保双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("不保障双休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("双休不保证")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("双休不一定")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("双休，大小周")).toMatchObject({ status: "unknown", conflict: true });
    expect(parseWorkSchedule("做六休一")).toMatchObject({ status: "single_rest" });
    expect(parseWorkSchedule("单双休")).toMatchObject({ status: "alternate_rest" });
    expect(parseWorkSchedule("月休8天")).toMatchObject({ status: "double_rest" });
    expect(parseWorkSchedule("非单休")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("无大小周")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("7×24轮班")).toMatchObject({ status: "shift_uncertain" });
    expect(parseWorkSchedule("7×24小时系统监控")).toMatchObject({ status: "unknown" });
    expect(parseRequiredDegree("硕士及以上优先")).toMatchObject({ required: "none", preferred: "master" });
    expect(parseRequiredDegree("本科及以上，硕士优先")).toMatchObject({ required: "bachelor", preferred: "master" });
    expect(parseRequiredDegree("本科及以上（硕士优先）")).toMatchObject({ required: "bachelor", preferred: "master" });
    expect(parseRequiredDegree("博士研究生学历")).toMatchObject({ required: "doctor" });
    expect(parseRequiredDegree("团队成员均来自海内外名校，硕士、博士占比高。")).toMatchObject({ required: "none" });
    expect(parseRequiredDegree("仅限硕士")).toMatchObject({ required: "master" });
    expect(parseRequiredDegree("本科/硕士")).toMatchObject({ required: "bachelor" });
    expect(parseRequiredDegree("本科或硕士")).toMatchObject({ required: "bachelor" });
    expect(parseRequiredDegree("Bachelor/Master")).toMatchObject({ required: "bachelor" });
    expect(parseRequiredDegree("硕士/博士")).toMatchObject({ required: "master" });
    expect(parseRequiredDegree("硕士及以上")).toMatchObject({ required: "master" });
    expect(parseRequiredDegree("本科及以上，硕士亦可")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上，欢迎硕士投递")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上，硕士/博士均可")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("MSc or above")).toMatchObject({ required: "master" });
    expect(parseRequiredDegree("BS/MS in Computer Science")).toMatchObject({ required: "bachelor" });
    expect(parseRequiredDegree("MBA preferred, BS required")).toMatchObject({ required: "bachelor", preferred: "master" });
    expect(parseRequiredDegree("PhD required")).toMatchObject({ required: "doctor" });
    expect(parseRequiredDegree("MD")).toMatchObject({ required: "doctor" });
    expect(parseRequiredDegree("熟练使用 MS Office 办公软件")).toMatchObject({ required: "none", preferred: null });
    expect(parseRequiredDegree("本科及以上；熟练使用 MS Office 办公软件")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上；由海归硕士组成的团队")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上；团队现有博士 5 人")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上，团队氛围好，同事都是硕士")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上（含在读硕士）")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上，硕士可投")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上，团队里有博士")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("Masters degree required")).toMatchObject({ required: "master" });
    expect(parseRequiredDegree("Doctorate degree required")).toMatchObject({ required: "doctor" });
    expect(parseRequiredDegree("硕士及以上（优先）")).toMatchObject({ required: "none", preferred: "master" });
    expect(parseRequiredDegree("硕士及以上，特别优秀者可放宽至本科")).toMatchObject({ required: "bachelor" });
    expect(parseRequiredDegree("部门现有博士 5 人，欢迎加入")).toMatchObject({ required: "none" });
    expect(parseRequiredDegree("本科及以上，与中国科学院研究生院联合培养")).toMatchObject({ required: "bachelor" });
    expect(parseRequiredDegree("Bachelor's degree plus 2 years of experience")).toMatchObject({ required: "bachelor", preferred: null });
    expect(parseRequiredDegree("本科及以上学历有相关经验者优先")).toMatchObject({ required: "bachelor", preferred: null });
    expect(isLowInformationJd("后端实习生 https://example.com/campus/llm-agent-intern")).toBe(true);
    expect(isLowInformationJd("投递链接https://jobs.example.com/123负责后端开发，熟悉Go语言")).toBe(false);
    expect(isLowInformationJd("负责产品设计。任职要求：本科。")).toBe(false);
    expect(normalizeCandidateDegree("在读硕士")).toBe("master");
    expect(normalizeCandidateDegree("2027届硕士")).toBe("master");
    expect(normalizeCandidateDegree("Bachelor of Management")).toBe("bachelor");
    expect(normalizeCandidateDegree("Bachelor of Marketing")).toBe("bachelor");
    expect(normalizeCandidateDegree("Master of Management")).toBe("master");
    expect(normalizeCandidateDegree("Management")).toBeNull();
    expect(normalizeCandidateDegree("M.S. in Computer Science")).toBe("master");
    expect(normalizeCandidateDegree("B.S. in CS")).toBe("bachelor");
    expect(normalizeCandidateDegree("MSc")).toBe("master");
    expect(normalizeCandidateDegree("M.Sc.")).toBe("master");
    expect(normalizeCandidateDegree("MSc in CS")).toBe("master");
    expect(parseRequiredDegree("团队成员均拥有硕士以上学历，欢迎加入。")).toMatchObject({ required: "none" });
    expect(parseRequiredDegree("团队负责人拥有硕士以上学历。")).toMatchObject({ required: "none" });
    expect(parseRequiredDegree("导师均为硕士以上学历。")).toMatchObject({ required: "none" });
    expect(parseInternDaysPerWeek("无需全勤")).toBeNull();
    expect(parseInternDaysPerWeek("不要求全勤")).toBeNull();
    expect(parseInternDaysPerWeek("全勤优先")).toBeNull();
    expect(parseInternDaysPerWeek("全勤实习优先")).toBeNull();
    expect(parseInternDaysPerWeek("全勤到岗优先")).toBeNull();
    expect(parseInternDaysPerWeek("可全勤实习者优先")).toBeNull();
    expect(parseInternDaysPerWeek("全勤实习（优先）")).toBeNull();
    expect(parseInternDaysPerWeek("不需全勤")).toBeNull();
    expect(parseInternDaysPerWeek("不必全勤")).toBeNull();
    expect(parseInternDaysPerWeek("可不全勤")).toBeNull();
    expect(parseInternDaysPerWeek("福利：全勤补贴 200元/月")).toBeNull();
    expect(parseInternDaysPerWeek("福利：全勤工资 200元/月")).toBeNull();
    expect(parseInternDaysPerWeek("福利：全勤津贴 200元/月")).toBeNull();
    expect(parseInternDaysPerWeek("每周不少于4天")).toBe(4);
    expect(parseInternDaysPerWeek("每周实习不少于4天")).toBe(4);
    expect(parseInternDaysPerWeek("每周不少于 4 天")).toBe(4);
    expect(parseInternDaysPerWeek("每周5天者优先")).toBeNull();
    expect(parseInternDaysPerWeek("不要求每周5天，每周3天即可")).toBe(3);
    expect(parseWorkSchedule("大小周（一周单休一周双休）")).toMatchObject({ status: "alternate_rest" });
    expect(parseWorkSchedule("单双休（一周单休一周双休）")).toMatchObject({ status: "alternate_rest" });
    expect(parseWorkSchedule("单/双休")).toMatchObject({ status: "alternate_rest" });
    expect(parseWorkSchedule("单、双休")).toMatchObject({ status: "alternate_rest" });
    expect(parseWorkSchedule("双休（不保证）")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("双休，但不保证")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("双休但不保证")).toMatchObject({ status: "unknown" });
    expect(parseWorkSchedule("双休（偶尔大小周）")).toMatchObject({ status: "unknown" });
    expect(parseInternDaysPerWeek("每周工作时间5天")).toBe(5);
    expect(parseInternDaysPerWeek("每周出勤天数不少于4天")).toBe(4);
    expect(parseInternDaysPerWeek("每周5天不限专业")).toBe(5);
    expect(parseInternDaysPerWeek("每周4天（5天优先）")).toBe(4);
    expect(parseInternDaysPerWeek("优先考虑每周5天的候选人")).toBeNull();
    expect(parseInternDaysPerWeek("每周5天（优先）")).toBeNull();
    expect(parseInternDaysPerWeek("每周到岗天数：4天")).toBe(4);
    expect(parseInternDaysPerWeek("每周可实习4天及以上者优先")).toBeNull();
    expect(parseInternDaysPerWeek("每周4天以上优先")).toBeNull();
    expect(parseInternDaysPerWeek("每周5天以下")).toBeNull();
    expect(parseInternDaysPerWeek("每周4天以上（优先）")).toBeNull();
    expect(parseInternDaysPerWeek("每周4天以上（加分项）")).toBeNull();
    expect(parseInternDaysPerWeek("优先考虑全勤实习者")).toBeNull();
    expect(parseInternDaysPerWeek("优先全勤实习")).toBeNull();
    expect(parseWorkSchedule("双休（不加班）")).toMatchObject({ status: "double_rest" });
    expect(parseWorkSchedule("双休（不含调休）")).toMatchObject({ status: "double_rest" });
    expect(parseInternDaysPerWeek("每周 3 天")).toBe(3);
    expect(parseInternDaysPerWeek("一周 4 天")).toBe(4);
    expect(parseInternDaysPerWeek("每周 5 天")).toBe(5);
    expect(parseInternDaysPerWeek("每周至少 3 天")).toBe(3);
    expect(parseInternDaysPerWeek("每周工作5天")).toBe(5);
    expect(parseInternDaysPerWeek("每周至少到岗 5 天")).toBe(5);
    expect(parseInternDaysPerWeek("全勤")).toBe(5);
    expect(parseInternDaysPerWeek("福利：全勤奖、餐补")).toBeNull();
    expect(parseCompanyMaxSize("公司规模：20-99人")).toBe(99);
    expect(parseCompanyMaxSize("100-499人")).toBe(499);
    expect(parseCompanyMaxSize("100人以上")).toBeNull();
    expect(parseCompanyMaxSize("已服务100人以上企业客户")).toBeNull();
    expect(parseCompanyMaxSize("为 20-99 人团队提供 SaaS 服务", { allowBare: false })).toBeNull();
    expect(parseCompanyMaxSize("团队规模：20-99人", { allowBare: false })).toBeNull();
    expect(parseCompanyMaxSize("帮助 100-200 人企业提升效率", { allowBare: false })).toBeNull();
    expect(parseCompanyMaxSize("公司规模：20-99人", { allowBare: false })).toBe(99);
    expect(parseCompanyMaxSize("公司规模：20人以下")).toBe(20);
    expect(parseCompanyMaxSize("公司规模：20人以内")).toBe(20);
    expect(parseCompanyMaxSize("公司规模：少于20人")).toBe(19);
    expect(parseCompanyMaxSize("公司总人数：500-999人", { allowBare: false })).toBe(999);
    expect(parseCompanyMaxSize("公司员工人数：500-999人", { allowBare: false })).toBe(999);
    expect(parseCompanyMaxSize("面向公司规模 20-99 人的客户提供 SaaS 服务", { allowBare: false })).toBeNull();
    expect(parseCompanyMaxSize("子公司规模：20-99人", { allowBare: false })).toBeNull();
    expect(parseCompanyMaxSize("100-499人")).toBe(499);
    expect(normalizeCity("北京市")).toBe("北京");
    expect(normalizeCity("广东省深圳市")).toBe("深圳");
    expect(normalizeCity("江苏省苏州市工业园区")).toBe("苏州");
    expect(normalizeCity("黑龙江省哈尔滨市南岗区")).toBe("哈尔滨");
    expect(normalizeCity("内蒙古自治区呼和浩特市新城区")).toBe("呼和浩特");
    expect(normalizeCity("浙江省杭州市西湖区")).toBe("杭州");
    expect(normalizeCity("香港特别行政区中西区")).toBe("香港");
    expect(normalizeCity("北京（朝阳区）")).toBe("北京");
    expect(normalizeCity("Beijing, China")).toBe("北京");
    expect(normalizeCity("上海, 中国")).toBe("上海");
    expect(normalizeCity("意向城市：上海")).toBe("上海");
    expect(normalizeCity("期望工作城市：深圳")).toBe("深圳");
    expect(cityMatchesPreferred("香港特别行政区中西区", ["香港"])).toBe(true);
    expect(extractPreferredCities("北京（朝阳）/ 上海")).toEqual(["北京", "上海"]);
    expect(extractPreferredCities("Beijing, China")).toEqual(["北京"]);
    expect(extractPreferredCities("Bay Area, USA")).toEqual(["湾区"]);
    expect(extractPreferredCities("意向城市：北京、上海")).toEqual(["北京", "上海"]);
    expect(extractPreferredCities("上海 China")).toEqual(["上海"]);
    expect(extractPreferredCities("北京 中国")).toEqual(["北京"]);
    expect(extractPreferredCities("Hong Kong SAR")).toEqual(["香港"]);
    expect(extractPreferredCities("Los Angeles")).toEqual(["Los Angeles"]);
    expect(extractPreferredCities("Los Angeles, CA")).toEqual(["Los Angeles"]);
    expect(extractPreferredCities("北京和上海")).toEqual(["北京", "上海"]);
    expect(extractPreferredCities("北京或上海")).toEqual(["北京", "上海"]);
    expect(matchesExcludedTermNonNegated("无需任何劳务外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("不需要任何劳务外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("不排斥外包", "外包")).toBe(false);
    expect(extractExcludedTerms([
      { id: 31, type: "memory", title: "偏好", body: "不排除外包", kind: "preference", confirmed: true } as never,
    ])).not.toContain("外包");
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：提供住房补贴 1500元/月"))).toMatchObject({ unit: "unknown", minMonthly: null, maxMonthly: null });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：提供住房补贴 1500元/月\n月薪：20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "福利待遇：提供住房补贴 1500元/月，月薪 20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：全勤奖 1000元/月；月薪：20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：季度奖金 10000 元；月薪：20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "福利待遇：交通补助 1000元/月，月薪 20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(normalizeCity("湾区")).toBe("湾区");
    expect(normalizeCity("Hong Kong")).toBe("香港");
    expect(extractPreferredCities("湾区")).toEqual(["湾区"]);
    expect(normalizeScreeningRules({ preferred_cities: ["Bay Area"] }).preferred_cities).toEqual(["湾区"]);
    expect(cityMatchesPreferred("Bay Area", ["湾区"])).toBe(true);
    expect(normalizeCity("天津市")).toBe("天津");
    expect(normalizeCity("重庆市")).toBe("重庆");
    expect(normalizeCity("安徽省合肥市")).toBe("合肥");
    expect(normalizeCity("浙江省宁波市")).toBe("宁波");
    expect(normalizeCity("Singapore")).toBe("新加坡");
    expect(cityMatchesPreferred("江苏省苏州市工业园区", ["苏州"])).toBe(true);
    expect(detectCityFromText("Location: Beijing")).toBe("北京");
    expect(detectCityFromText("Location: Shanghai")).toBe("上海");
    expect(detectCityFromText("Shenzhen / Hangzhou")).toBe("深圳");
    expect(detectCityFromText("Location: Remote")).toBe("远程");
    expect(detectCityFromText("北京某科技 后端开发实习生 上海")).toBe("上海");
    expect(detectCityFromText("上海某科技 后端开发实习生 北京")).toBe("北京");
    expect(isOfficialCareerUrl("https://jobs.zhaopin.com/123")).toBe(false);
    expect(isOfficialCareerUrl("https://m.zhaopin.com/123")).toBe(false);
    expect(isOfficialCareerUrl("https://jobs.liepin.com/123")).toBe(false);
    expect(isOfficialCareerUrl("https://jobs.51job.com/123")).toBe(false);
    expect(isOfficialCareerUrl("https://jobs.bytedance.com/campus/1")).toBe(true);
    expect(isOfficialCareerUrl("https://job.xiaohongshu.com/campus/sample-331")).toBe(true);
    expect(isOfficialCareerUrl("https://jobs.xiaohongshu.com/campus/1")).toBe(true);
    expect(isOfficialCareerUrl("https://www.xiaohongshu.com/user/profile/1")).toBe(false);
    expect(classifyRoleFamily("大客户销售")).toBe("sales");
    expect(classifyRoleFamily("区域销售")).toBe("sales");
    expect(classifyRoleFamily("销售顾问")).toBe("sales");
    expect(classifyRoleFamily("销售")).toBe("sales");
    expect(classifyRoleFamily("销售助理")).toBe("sales");
    expect(classifyRoleFamily("销售实习生")).toBe("sales");
    expect(classifyRoleFamily("销售文员")).toBe("sales");
    expect(classifyRoleFamily("商务拓展")).toBe("sales");
    expect(classifyRoleFamily("电话销售（开发新客户）")).toBe("sales");
    expect(classifyRoleFamily("销售代表（开发新客户）")).toBe("sales");
    expect(classifyRoleFamily("销售-上海")).toBe("sales");
    expect(classifyRoleFamily("销售（北京）")).toBe("sales");
    expect(classifyRoleFamily("销售/BD")).toBe("sales");
    expect(classifyRoleFamily("销售 北京")).toBe("sales");
    expect(classifyRoleFamily("电话销售-开发新客户")).toBe("sales");
    expect(classifyRoleFamily("大客户销售-企业客户开发")).toBe("sales");
    expect(classifyRoleFamily("客服专员-开发新客户")).toBe("customer_service");
    expect(classifyRoleFamily("客服专员/开发新客户")).toBe("customer_service");
    expect(classifyRoleFamily("餐厅厨师长-菜品研发")).toBe("hospitality");
    expect(classifyRoleFamily("餐厅厨师长/菜品研发")).toBe("hospitality");
    expect(classifyRoleFamily("销售代表 开发新客户")).toBe("sales");
    expect(classifyRoleFamily("AI Native Builder")).toBe("unknown");
    expect(classifyRoleFamily("Recruiter")).toBe("unknown");
    expect(classifyRoleFamily("产品销售")).toBe("sales");
    expect(classifyRoleFamily("产品销售岗")).toBe("sales");
    expect(classifyRoleFamily("门店销售")).toBe("sales");
    expect(classifyRoleFamily("销售员")).toBe("sales");
    expect(classifyRoleFamily("AI 销售赋能产品经理")).toBe("pm");
    expect(classifyRoleFamily("售前解决方案工程师")).toBe("engineering");
    expect(classifyRoleFamily("销售管培生")).toBe("sales");
    expect(classifyRoleFamily("业务拓展")).toBe("sales");
    expect(classifyRoleFamily("Business Development")).toBe("sales");
    expect(classifyRoleFamily("餐饮管理")).toBe("hospitality");
    expect(classifyRoleFamily("酒店管理")).toBe("hospitality");
    expect(classifyRoleFamily("销售总监")).toBe("sales");
    expect(normalizedJobSignature({ company: "待确认公司", title: "后端开发实习生", city: "北京" })).toBe("");
    expect(isUnrelatedRoleFamily("商务拓展", ["商务拓展"])).toBe(false);
    expect(isUnrelatedRoleFamily("客户服务专员", ["客户服务"])).toBe(false);
    expect(isUnrelatedRoleFamily("Account Executive", ["AE"])).toBe(false);
    expect(isUnrelatedRoleFamily("餐厅厨师长", ["后厨"])).toBe(false);
    expect(isUnrelatedRoleFamily("产品销售", ["AI产品经理"])).toBe(true);
    expect(isUnrelatedRoleFamily("客服专员-开发新客户", ["AI产品经理"])).toBe(true);
    expect(isUnrelatedRoleFamily("餐厅厨师长/菜品研发", ["AI产品经理"])).toBe(true);
    expect(isUnrelatedRoleFamily("电话销售代表", ["AI 销售赋能产品经理"])).toBe(true);
    expect(isUnrelatedRoleFamily("AI 销售赋能产品经理", ["AI产品经理"])).toBe(false);
    expect(isUnrelatedRoleFamily("销售代表", ["销售管培生"])).toBe(false);
    expect(isUnrelatedRoleFamily("销售代表", ["业务拓展"])).toBe(false);
    expect(isUnrelatedRoleFamily("销售代表", ["Business Development"])).toBe(false);
    expect(isUnrelatedRoleFamily("餐厅厨师长", ["餐饮管理"])).toBe(false);
    expect(isUnrelatedRoleFamily("餐厅厨师长", ["酒店管理"])).toBe(false);
    expect(isUnrelatedRoleFamily("销售总监", ["AI产品经理"])).toBe(true);
    expect(matchRoleSignals(["R语言"], "English 语言要求", "负责市场")).toMatchObject({ titleHits: [], clusterHits: [], jdSupportHits: [] });
    expect(matchRoleSignals(["C语言"], "English 语言要求", "负责市场")).toMatchObject({ titleHits: [], clusterHits: [], jdSupportHits: [] });
    expect(matchRoleSignals(["R语言"], "数据分析师", "熟悉 R 语言与统计建模").jdSupportHits).toContain("r语言");
    expect(matchRoleSignals(["产品经理"], "项目经理（产品方向）", "负责产品规划")).toMatchObject({ titleHits: [], clusterHits: [] });
    expect(matchRoleSignals(["AI产品经理"], "产品营销经理", "负责市场推广")).toMatchObject({ titleHits: [], clusterHits: [] });
    expect(isUnrelatedRoleFamily("主播运营", ["直播运营"])).toBe(false);
    expect(matchRoleSignals(["AI产品经理"], "销售代表（AI产品方向）", "负责 AI 产品销售与客户沟通")).toMatchObject({ titleHits: [], clusterHits: [], jdSupportHits: [] });
    expect(extractExcludedTerms([
      { id: 1, type: "memory", title: "偏好", body: "不看外包岗位", kind: "preference", confirmed: true } as never,
      { id: 2, type: "memory", title: "偏好", body: "不投996和外包", kind: "preference", confirmed: true } as never,
      { id: 3, type: "memory", title: "偏好", body: "拒绝驻场外包类工作", kind: "preference", confirmed: true } as never,
      { id: 4, type: "memory", title: "偏好", body: "不看 外包岗位", kind: "preference", confirmed: true } as never,
      { id: 5, type: "memory", title: "偏好", body: "不接受外包", kind: "preference", confirmed: true } as never,
      { id: 6, type: "memory", title: "偏好", body: "不考虑销售岗位", kind: "preference", confirmed: true } as never,
      { id: 7, type: "memory", title: "偏好", body: "不想去外包公司", kind: "preference", confirmed: true } as never,
      { id: 8, type: "memory", title: "偏好", body: "不去驻场岗位", kind: "preference", confirmed: true } as never,
      { id: 9, type: "memory", title: "偏好", body: "不倾向单休岗位", kind: "preference", confirmed: true } as never,
      { id: 10, type: "memory", title: "偏好", body: "不要投递电销岗位", kind: "preference", confirmed: true } as never,
      { id: 11, type: "memory", title: "偏好", body: "不投递银行岗位", kind: "preference", confirmed: true } as never,
    ])).toEqual(expect.arrayContaining(["外包", "996", "驻场外包", "销售", "驻场", "单休", "电销", "银行"]));
    expect(RANK_UNCERTAIN_RE.test("星火计划")).toBe(true);
    expect(RANK_UNCERTAIN_RE.test("青云计划")).toBe(true);
    expect(RANK_UNCERTAIN_RE.test("管理培训计划")).toBe(true);
    expect(tokenizeBilingual(["Product Manager"])).toEqual(["product"]);
    expect(matchRoleSignals(["Product Manager"], "Marketing Manager", "负责市场推广").titleHits).toEqual([]);
    expect(matchRoleSignals(["Product Manager"], "Account Manager", "负责客户续约").titleHits).toEqual([]);
    expect(matchRoleSignals(["Product Manager"], "Product Marketing Intern", "负责市场推广与投放")).toMatchObject({ titleHits: [], clusterHits: [] });
    expect(matchRoleSignals(["Product Manager"], "Product Marketing Lead", "负责市场推广与投放")).toMatchObject({ titleHits: [], clusterHits: [] });
    expect(matchRoleSignals(["AI产品经理"], "产品市场经理", "负责市场推广与投放")).toMatchObject({ titleHits: [], clusterHits: [] });
    expect(matchRoleSignals(["Product Manager"], "Product Manager", "负责产品规划").titleHits).toContain("product");
    expect(isSeniorMismatch("后端工程师", "要求5年以上的工作经验。", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "要求5年以上互联网产品相关经验。", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "具备5年以上AI产品经验。", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "任职要求：本科及以上学历，5年以上相关工作经验。", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "至少5年经验。", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "要求5年经验", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "5年及以上工作经验", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "团队平均5年以上工作经验；团队稳定。", true)).toBe(false);
    expect(isSeniorMismatch("后端工程师", "导师均有5年以上工作经验。", true)).toBe(false);
    expect(isSeniorMismatch("后端工程师", "团队要求5年以上工作经验。", true)).toBe(true);
    expect(isSeniorMismatch("总监助理", "", true)).toBe(false);
    expect(isExecutiveTitle("总监助理")).toBe(false);
    expect(isSeniorMismatch("Assistant Director", "", true)).toBe(false);
    expect(detectTitleSmart("某科技\n岗位名称：后端开发工程师\n工作地点：北京\n岗位职责：负责 Go 后端服务研发", "某科技")).toBe("后端开发工程师");
    expect(detectTitleSmart("某科技\n岗位名称：产品运营\n工作地点：北京\n岗位职责：负责相关工作，2027届实习。", "某科技")).toBe("产品运营");
    expect(detectTitleSmart("某科技\n岗位名称：HRBP\n工作地点：北京\n岗位职责：负责相关工作，2027届实习。", "某科技")).toBe("HRBP");
    expect(detectTitleSmart("某科技\n岗位名称：销售\n工作地点：北京\n岗位职责：负责相关工作，2027届实习。", "某科技")).toBe("销售");
    expect(detectTitleSmart("某科技 电话销售（开发新客户） 北京 负责开发新客户", "某科技")).toContain("电话销售");
    expect(detectTitleSmart("某科技 产品运营 北京 2027届实习，负责相关工作", "某科技")).toBe("产品运营");
    expect(detectCompanySmart("某科技 后端开发实习生 北京 熟悉 OpenAI API 与 Anthropic 模型", "")).toBe("某科技");
    expect(detectCompanySmart("某公司 JD 服务字节跳动等客户", "https://careers.acme.com/1")).toBe("ACME");
    expect(detectCompanySmart("后端开发实习生", "https://campus.foo.com.cn/job/1")).toBe("FOO");
    expect(detectCompanySmart("【北京】某科技 后端开发实习生", "")).toBe("某科技");
    expect(detectCompanySmart("后端开发实习生【北京】\n公司：某科技\n岗位职责：负责研发", "")).toBe("某科技");
    expect(detectCompanySmart("某科技【上海】后端开发实习生 负责研发", "https://jobs.bytedance.com/campus/1")).toBe("字节跳动");
    expect(detectCompanySmart("【2027届】某科技 后端开发实习生", "")).toBe("某科技");
    expect(detectCompanySmart("【社招】某科技 后端开发实习生", "")).toBe("某科技");
    expect(detectCompanySmart("【后端开发实习生】字节跳动 2027校招", "https://jobs.bytedance.com/campus/123")).toBe("字节跳动");
    expect(detectCompanySmart("【2027暑期实习】甲科技 后端开发实习生 北京", "")).toBe("甲科技");
    expect(detectCompanySmart("【2027届暑期实习】甲科技 后端开发实习生 北京", "")).toBe("甲科技");
    expect(detectCompanySmart("【2026秋招提前批】甲科技 后端开发实习生 北京", "")).toBe("甲科技");
    expect(detectCompanySmart("【岗位名称】后端开发实习生\n【公司名称】某科技\n【薪资】15-25K", "")).toBe("某科技");
    expect(detectCompanySmart("【岗位名称】后端开发实习生", "")).toBe("待确认公司");
    expect(detectCompanySmart("【薪资】15-25K\n【工作地点】北京", "")).toBe("待确认公司");
    expect(detectCompanySmart("【招聘人数】2人\n【学历要求】本科", "")).toBe("待确认公司");
    expect(detectCompanySmart("公司名称：某科技】", "")).toBe("某科技");
    expect(detectCompanySmart("后端开发实习生 熟悉 Python 与 Go", "")).toBe("待确认公司");
    expect(detectCompanySmart("岗位名称：后端开发实习生\n工作地点：北京\n岗位职责：负责研发", "")).toBe("待确认公司");
    expect(detectCompanySmart("薪资：15-25K\n岗位名称：后端开发实习生\n工作地点：北京", "")).toBe("待确认公司");
    expect(detectCompanySmart("We are hiring a Backend Intern at Acme", "")).toBe("Acme");
    expect(detectCompanySmart("Company: Acme\nBackend Intern", "")).toBe("Acme");
    expect(detectTitleSmart("We are hiring a Backend Intern at Acme", "Acme")).toBe("Backend Intern");
    expect(detectTitleSmart("我们正在招聘 后端开发实习生", "待确认公司")).toBe("后端开发实习生");
    expect(detectTitleSmart("后端开发实习生", "待确认公司")).toBe("后端开发实习生");
    for (const roleTitle of ["产品运营", "新媒体运营", "用户运营", "市场运营", "内容运营", "数据分析", "HRBP", "产品策划", "大客户销售", "游戏策划", "电商运营", "业务拓展", "渠道拓展", "市场拓展", "量化研究员", "用户研究", "会计", "审计", "内容审核", "综合岗", "专项岗", "产品经理助理", "海外市场专员"]) {
      expect(detectTitleSmart(`某公司 ${roleTitle}`, "某公司"), roleTitle).toBe(roleTitle);
    }
    expect(detectTitleSmart("【岗位名称】HRBP", "")).toBe("HRBP");
    expect(detectTitleSmart("招聘：后端开发实习生", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("诚聘后端开发工程师", "")).toBe("后端开发工程师");
    expect(detectTitleSmart("岗位名称：后端开发实习生（杭州）", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("工作内容：1.负责产品运营；2.负责数据分析", "")).toBe("校招 / 实习目标岗位");
    expect(detectTitleSmart("主要职责：负责产品运营与活动策划", "")).toBe("校招 / 实习目标岗位");
    expect(detectTitleSmart("岗位名称：后端开发实习生 工作地点：北京", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("岗位名称：后端开发实习生 薪资：20-30K", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("招聘岗位：后端开发实习生 招聘单位：甲科技有限公司", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("某公司 Staff Product Manager 北京 熟悉 Go 后端服务开发与接口优化，负责团队技术方案评审与跨部门协作，推动平台稳定性建设，2027届实习。", "某公司")).toBe("Staff Product Manager");
    expect(detectCompanySmart("公司：甲科技有限公司 后端开发实习生", "")).toBe("甲科技有限公司");
    expect(detectCompanySmart("招聘单位：甲科技有限公司 后端开发实习生", "")).toBe("甲科技有限公司");
    expect(detectCompanySmart("【精选岗位】甲科技 后端开发实习生", "")).toBe("甲科技");
    expect(detectCompanySmart("【热门职位】甲科技 后端开发实习生", "")).toBe("甲科技");
    expect(detectCompanySmart("【热门岗位】甲科技 后端开发实习生", "")).toBe("甲科技");
    for (const cityName of ["南京", "苏州", "武汉", "西安", "天津", "重庆", "合肥", "香港", "新加坡", "东京"]) {
      expect(detectCompanySmart(`${cityName} 后端开发实习生`, ""), cityName).toBe("待确认公司");
    }
    expect(detectCompanySmart("招聘岗位：后端开发实习生\n招聘单位：甲科技有限公司\n工作地点：南京\n负责后端服务开发与接口优化，2027届实习。", "")).toBe("甲科技有限公司");
    expect(detectCompanySmart("公司：北京智源人工智能研究院", "")).toBe("北京智源人工智能研究院");
    expect(detectCompanySmart("公司：北京元年科技股份有限公司", "")).toBe("北京元年科技股份有限公司");
    expect(detectCompanySmart("公司：某某人工智能科技有限公司", "")).toBe("某某人工智能科技有限公司");
    expect(detectCompanySmart("招聘单位：甲科技有限公司 工作地点：南京", "")).toBe("甲科技有限公司");
    for (const cityPrefix of ["New York", "San Francisco", "Hong Kong", "北京朝阳区", "上海浦东新区"]) {
      expect(detectCompanySmart(`${cityPrefix} 后端开发实习生`, ""), cityPrefix).toBe("待确认公司");
    }
    for (const tag of ["可转正", "长期有效", "北京/上海", "Base北京"]) {
      expect(detectCompanySmart(`【${tag}】某科技 后端开发实习生`, ""), tag).toBe("某科技");
    }
    expect(detectCompanySmart("某科技\n【HRBP】\n工作地点：北京\n负责招聘与员工关系，2027届实习。", "")).toBe("某科技");
    expect(detectCompanySmart("后端开发实习生\n【我们希望你】\n本科及以上，熟悉 Go\n【岗位职责】\n负责后端研发", "")).toBe("待确认公司");
    expect(detectCompanySmart("后端开发实习生\n【你将获得】\n本科及以上", "")).toBe("待确认公司");
    expect(detectCompanySmart("【团队氛围】\n本科及以上", "")).toBe("待确认公司");
    expect(detectCompanySmart("【任职条件】\n本科及以上", "")).toBe("待确认公司");
    expect(detectCompanySmart("字节跳动校园招聘\n服务企业：1000+家\n岗位职责：负责研发", "")).toBe("字节跳动");
    expect(detectCompanySmart("后端开发实习生 熟悉 Anthropic 模型", "")).toBe("待确认公司");
    expect(detectCompanySmart("后端开发实习生 熟悉 AWS 云服务部署", "")).toBe("待确认公司");
    expect(detectCompanySmart("后端开发实习生 熟悉 Docker 与 K8s", "")).toBe("待确认公司");
    expect(detectCompanySmart("后端开发实习生\nBachelor degree required", "")).toBe("待确认公司");
    expect(detectCompanySmart("Now hiring a Backend Intern at Acme", "")).toBe("Acme");
    expect(detectCompanySmart("Seeking a Backend Intern at Acme", "")).toBe("Acme");
    expect(detectCompanySmart("Backend Intern wanted at Acme", "")).toBe("Acme");
    expect(isJuniorCandidateProfile({ degree: "本科", gradYear: "2027届", today: "2026-12-25" })).toBe(true);
    expect(isJuniorCandidateProfile({ degree: "本科", gradYear: "2018", today: "2026-12-25" })).toBe(false);
    expect(normalizeCity("北京-海淀")).toBe("北京");
    expect(normalizeCity("北京/上海")).toBe("北京");
    expect(normalizeCity("上海浦东新区")).toBe("上海");
    expect(normalizeCity("Tokyo")).toBe("东京");
    expect(extractPreferredCities("北京/上海")).toEqual(["北京", "上海"]);
    expect(extractPreferredCities("New York")).toEqual(["纽约"]);
    expect(extractPreferredCities("Bay Area")).toEqual(["湾区"]);
    expect(normalizeScreeningRules({ preferred_cities: ["北京/上海"] }).preferred_cities).toEqual(["北京", "上海"]);
    expect(cityMatchesPreferred("北京", ["北京/上海"])).toBe(true);
    expect(matchesExcludedTermNonNegated("非外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("无需任何外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("公司不外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("非劳务外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("需要外包", "外包")).toBe(true);
    expect(matchesExcludedTermNonNegated("北京不二外包科技有限公司 外包专员", "外包")).toBe(true);
    expect(matchesExcludedTermNonNegated("we are not outsourcing", "outsourcing")).toBe(false);
    expect(extractExcludedTerms([
      { id: 20, type: "memory", title: "偏好", body: "不考虑外包的公司", kind: "preference", confirmed: true } as never,
      { id: 21, type: "memory", title: "偏好", body: "不想去外包的岗位", kind: "preference", confirmed: true } as never,
      { id: 22, type: "memory", title: "偏好", body: "不看单休的公司", kind: "preference", confirmed: true } as never,
    ])).toEqual(["外包", "单休"]);
  });

  it("role and seniority guards avoid 项目经理 / MVP / Customer Service Agent false hits", () => {
    expect(matchRoleSignals(["AI产品经理实习生"], "项目经理", "").titleHits).toEqual([]);
    expect(matchRoleSignals(["AI Agent"], "Customer Service Agent", "").titleHits).toEqual([]);
    expect(matchRoleSignals(["AI产品经理"], "AI 销售赋能产品经理", "").titleHits).toContain("产品经理");
    expect(isSeniorMismatch("MVP Engineer", "", true)).toBe(false);
    expect(isSeniorMismatch("后端工程师", "公司成立 5 年以上，团队稳定。", true)).toBe(false);
    expect(isSeniorMismatch("架构师 P8", "", true)).toBe(true);
    expect(isSeniorMismatch("AI 产品总监", "", true)).toBe(true);
    expect(isSeniorMismatch("Staff Product Manager", "", true)).toBe(true);
    expect(isSeniorMismatch("Principal Designer", "", true)).toBe(true);
    expect(isSeniorMismatch("首席科学家", "", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "负责服务开发，指导实习生。要求5年以上相关工作经验。", true)).toBe(true);
    expect(isSeniorMismatch("后端工程师", "负责服务开发，指导实习生。", true)).toBe(false);
    expect(normalizeScreeningRules({ work_schedule: "prefer_double_rest", min_daily_intern_salary: 200, preferred_cities: ["北京市"] }))
      .toMatchObject({ work_schedule: "prefer_double_rest", min_daily_intern_salary: 200, preferred_cities: ["北京"], daily_focus_limit: 3 });
  });
});

describe("Module C triage engine buckets, caps, rescue and cold start", () => {
  it("cold start keeps all active JDs in uncertain (zero low_priority); expired and duplicate caps cannot invert", async () => {
    const store = newStore();
    const seed = [
      { company: "字节跳动", title: "AI 产品经理实习生", city: "北京", url: "https://jobs.bytedance.com/1", jd: "参与大模型产品设计、PRD 撰写与评测体系，熟悉 AI Agent。" },
      { company: "餐厅", title: "餐厅厨师长", city: "杭州", url: "https://jobs.example.com/chef", jd: "负责后厨管理与菜品研发，要求 5 年经验。" },
      { company: "教育", title: "电话销售代表", city: "北京", url: "https://jobs.example.com/tel", jd: "电话邀约家长体验课程，底薪加提成。" },
      { company: "独角兽", title: "资深 AI 产品总监", city: "北京", url: "https://jobs.example.com/director", jd: "负责 AI 产品战略与团队管理，要求 8 年经验。" },
      { company: "普通", title: "市场专员", city: "上海", url: "https://jobs.example.com/mkt", jd: "负责线下活动执行与社群运营。" },
    ];
    for (const job of seed) await saveRecord(store, { type: "job", data: { ...job, status: "saved" } }, ctx());
    const cold = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    expect(cold.signal_level).toBe("none");
    expect(cold.hint).toBe("建档后可开启精准方向分桶");
    expect(cold.low_priority).toHaveLength(0);
    expect(cold.uncertain).toHaveLength(5);
    expect(cold.uncertain.every((item) => item.review_reasons.includes("cold_start"))).toBe(true);

    await saveRecord(store, { type: "profile", data: { target: "AI产品经理 / 后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "评测项目", body: "搭建评测集与 Agent 工具链", confirmed: true } }, ctx());
    const expired = await saveRecord(store, { type: "job", data: { company: "阿里巴巴", title: "AI产品经理实习生", city: "杭州", status: "saved", url: "https://talent.alibaba.com/exp", jd: "岗位职责：AI 产品经理，产品设计、需求分析。任职要求：本科。\n状态：本职位已下线，停止招聘。".repeat(3) } }, ctx());
    const dupA = await saveRecord(store, { type: "job", data: { company: "腾讯", title: "AI产品经理实习生", city: "深圳", status: "saved", url: "https://careers.tencent.com/dup?utm_source=a", jd: "负责 AI 产品需求分析与产品设计，熟悉 Agent 工具链。" } }, ctx(), { skipUrlDedup: true });
    const dupB = await saveRecord(store, { type: "job", data: { company: "腾讯", title: "AI产品经理实习生", city: "深圳", status: "saved", url: "https://careers.tencent.com/dup?utm_source=b", jd: "负责 AI 产品需求分析与产品设计，熟悉 Agent 工具链。" } }, ctx(), { skipUrlDedup: true });
    const warm = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    expect(warm.signal_level).toBe("full");
    const expItem = [...warm.focus_today, ...warm.worth_eval, ...warm.uncertain, ...warm.low_priority].find((item) => item.job_id === expired.record.id);
    expect(expItem).toMatchObject({ bucket: "low_priority", expired: true, expiry_kind: "text" });
    expect(expItem!.triage_score).toBeLessThanOrEqual(15);
    const dup = warm.low_priority.find((item) => item.job_id === dupB.record.id || item.job_id === dupA.record.id);
    expect(dup?.duplicate_of_job_id).not.toBeNull();
    expect(dup!.triage_score).toBeLessThanOrEqual(10);
    // 重复组保留较高信号记录作为主记录，而不是固定最小 id。
    const keptDup = warm.worth_eval.some((item) => item.job_id === dupA.record.id) || [...warm.focus_today, ...warm.uncertain].some((item) => item.job_id === dupA.record.id);
    expect(keptDup).toBe(true);
  });

  it("rescues text-expired/hard rejects while blocking date-deadline rescue, and never dumps unrecognized full JDs into low_priority", async () => {
    const store = newStore();
    await saveRecord(store, { type: "profile", data: { target: "AI产品经理 / 后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "评测项目", body: "搭建评测集与 Agent 工具链", confirmed: true } }, ctx());
    const expired = await saveRecord(store, { type: "job", data: { company: "阿里巴巴", title: "AI产品经理实习生", city: "杭州", status: "saved", url: "https://talent.alibaba.com/rescue", jd: "岗位职责：负责 AI 产品需求分析与产品设计，熟悉 Agent 工具链。任职要求：本科。\n状态：已招满。", triage_override: "rescue" } }, ctx());
    const dateExpired = await saveRecord(store, { type: "job", data: { company: "百度", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://talent.baidu.com/date", jd: "负责 AI 产品需求分析、产品设计与 Agent 工具链。", triage_override: "rescue" } }, ctx());
    await saveRecord(store, { type: "event", data: { title: "截止：百度", kind: "deadline", at: "2026-12-01T23:59:00", job_id: dateExpired.record.id } }, ctx());
    const creative = await saveRecord(store, { type: "job", data: { company: "创意实验室", title: "增长黑客", city: "上海", status: "saved", url: "https://jobs.example.com/growth", jd: "负责设计增长实验、搭建投放漏斗、分析渠道数据，并与内容团队协作持续迭代。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const rescued = all.find((item) => item.job_id === expired.record.id)!;
    expect(rescued.rescued).toBe(true);
    expect(rescued.review_reasons).toContain("rescued_override");
    expect(rescued.bucket).not.toBe("low_priority");
    expect(rescued.risk_flags.join("\n")).toContain("状态：已招满");
    expect(rescued.expiry_evidence).toContain("已招满");
    const blocked = all.find((item) => item.job_id === dateExpired.record.id)!;
    expect(blocked.bucket).toBe("low_priority");
    expect(blocked.expiry_kind).toBe("date");
    const unknown = all.find((item) => item.job_id === creative.record.id)!;
    expect(unknown.bucket).toBe("uncertain");
    expect(unknown.review_reasons).toContain("direction_unknown");
  });

  it("hard rules do not false-reject multi-degree, lower-bound salary, team headcount, or aggregator URLs", async () => {
    const store = newStore();
    await saveRecord(store, {
      type: "profile",
      data: {
        target: "AI产品经理 / 后端实习生",
        degree: "本科",
        grad_year: "2027",
        screening_rules: { min_monthly_salary: 25000, min_company_size: 500, work_schedule: "require_double_rest", max_intern_days_per_week: 3 },
      },
    }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "产品项目", body: "负责 AI 产品需求分析与 PRD 交付", confirmed: true } }, ctx());
    const normal = await saveRecord(store, { type: "job", data: { company: "A正常公司", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.bytedance.com/campus/ok", jd: "负责 AI 产品需求分析、PRD 撰写与产品设计；本科/硕士学历；薪资：30-40K；周末双休。" } }, ctx());
    const lowerBound = await saveRecord(store, { type: "job", data: { company: "B起步薪资", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/lower", jd: "负责 AI 产品需求分析、PRD、产品设计；薪资：20K起，周末双休。" } }, ctx());
    const teamHeadcount = await saveRecord(store, { type: "job", data: { company: "C团队规模", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/team", jd: "负责 AI 产品需求分析、PRD、产品设计；我们为 20-99 人团队提供 SaaS 服务；薪资：30-40K，周末双休。" } }, ctx());
    const smallCompany = await saveRecord(store, { type: "job", data: { company: "D小公司", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/small", jd: "负责 AI 产品需求分析、PRD、产品设计；公司规模：20-99人；薪资：30-40K，周末双休。" } }, ctx());
    const aggregator = await saveRecord(store, { type: "job", data: { company: "E聚合站", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.zhaopin.com/123", jd: "负责 AI 产品需求分析、PRD、产品设计；薪资：30-40K，周末双休。" } }, ctx());
    const internDays = await saveRecord(store, { type: "job", data: { company: "F到岗天数", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/days", jd: "负责 AI 产品需求分析、PRD、产品设计；每周 5 天；薪资：30-40K，周末双休。" } }, ctx());
    const faceToFace = await saveRecord(store, { type: "job", data: { company: "G面议薪资", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/negotiable", jd: "负责 AI 产品需求分析、PRD、产品设计；薪资：面议，团队规模 1000-9999 人；周末双休。" } }, ctx());
    const closedJob = await saveRecord(store, { type: "job", data: { company: "H已关闭", title: "AI产品经理实习生", city: "北京", status: "saved", closed: true, url: "https://jobs.example.com/closed", jd: "负责 AI 产品需求分析、PRD、产品设计；薪资：30-40K，周末双休。" } }, ctx());
    const welfareSalary = await saveRecord(store, { type: "job", data: { company: "I福利薪资", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/welfare-salary", jd: "负责 AI 产品需求分析、PRD、产品设计；薪资福利：8-12K，五险一金；周末双休。" } }, ctx());
    const welfareStraddle = await saveRecord(store, { type: "job", data: { company: "J福利区间", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/welfare-straddle", jd: "负责 AI 产品需求分析、PRD、产品设计；薪资福利：15-25K，五险一金；周末双休。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const byId = new Map(all.map((item) => [item.job_id, item]));
    expect(byId.get(normal.record.id)!.bucket).not.toBe("low_priority");
    expect(byId.get(normal.record.id)!.triage_score).toBeGreaterThanOrEqual(55);
    const lowerItem = byId.get(lowerBound.record.id)!;
    expect(lowerItem.bucket).not.toBe("low_priority");
    expect(lowerItem.bucket).toBe("uncertain");
    expect(lowerItem.risk_flags.join("\n")).toContain("月薪起步 20000 低于底线 25000");
    expect(byId.get(teamHeadcount.record.id)!.bucket).not.toBe("low_priority");
    expect(byId.get(teamHeadcount.record.id)!.risk_flags.join("\n")).not.toContain("公司规模上限");
    expect(byId.get(smallCompany.record.id)!.bucket).toBe("low_priority");
    expect(byId.get(smallCompany.record.id)!.risk_flags.join("\n")).toContain("公司规模上限 99");
    expect(byId.get(aggregator.record.id)!.is_official_source).toBe(false);
    expect(byId.get(aggregator.record.id)!.matched_signals.join("\n")).not.toContain("官方招聘来源");
    expect(byId.get(internDays.record.id)!.bucket).toBe("low_priority");
    expect(byId.get(internDays.record.id)!.risk_flags.join("\n")).toContain("要求每周到岗 5 天");
    const faceItem = byId.get(faceToFace.record.id)!;
    expect(faceItem.bucket).toBe("uncertain");
    expect(faceItem.risk_flags.join("\n")).toContain("面议表述需人工换算");
    expect(faceItem.risk_flags.join("\n")).not.toContain("月薪上限");
    const closedItem = byId.get(closedJob.record.id)!;
    expect(closedItem.bucket).toBe("low_priority");
    expect(closedItem.expired).toBe(true);
    expect(closedItem.expiry_kind).toBe("manual");
    expect(closedItem.triage_score).toBeLessThanOrEqual(15);
    expect(closedItem.risk_flags.join("\n")).toContain("岗位已关闭");
    const welfareItem = byId.get(welfareSalary.record.id)!;
    expect(welfareItem.bucket).toBe("low_priority");
    expect(welfareItem.risk_flags.join("\n")).toContain("月薪上限 12000");
    const straddleWelfare = byId.get(welfareStraddle.record.id)!;
    expect(straddleWelfare.bucket).toBe("uncertain");
    expect(straddleWelfare.risk_flags.join("\n")).toContain("跨过底线 25000");
  });

  it("daily-only salary floor soft-reviews monthly, negotiable, foreign, and welfare-only jobs in batch and instant", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (text: string) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    await saveRecord(store, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", screening_rules: { min_daily_intern_salary: 300 } },
    }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与接口优化", confirmed: true } }, ctx());
    const monthly = await saveRecord(store, { type: "job", data: { company: "月度公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/monthly-only-daily", jd: "负责后端开发；薪资：8K-12K；周末双休。" } }, ctx());
    const negotiable = await saveRecord(store, { type: "job", data: { company: "面议公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/neg-only-daily", jd: "负责后端开发；薪资：面议；周末双休。" } }, ctx());
    const usd = await saveRecord(store, { type: "job", data: { company: "外币公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/usd-only-daily", jd: "负责后端开发；薪资：$3000/月；周末双休。" } }, ctx());
    const welfare = await saveRecord(store, { type: "job", data: { company: "福利公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/welfare-only-daily", jd: "负责后端开发；薪资福利：住房补贴 1000-2000元；周末双休。" } }, ctx());
    const treatment = await saveRecord(store, { type: "job", data: { company: "待遇公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/treatment-only-daily", jd: "负责后端开发；薪资待遇：餐补 200元/天，五险一金，周末双休。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const byId = new Map(all.map((item) => [item.job_id, item]));
    for (const [record, msg] of [[monthly, "月薪/年薪制未按日薪折算"], [negotiable, "外币/面议表述需人工换算"], [usd, "外币/面议表述需人工换算"], [welfare, "薪资信息未明确日薪口径"], [treatment, "薪资信息未明确日薪口径"]] as const) {
      const item = byId.get(record.record.id)!;
      expect(item.bucket, item.title).toBe("uncertain");
      expect(item.review_reasons).toContain("salary_ambiguous");
      expect(item.risk_flags.join("\n")).toContain(msg);
    }
    const instMonthly = await instant("即月公司 后端开发实习生 北京 负责后端开发；薪资：8K-12K；周末双休；2027届实习。");
    expect(instMonthly.bucket).toBe("uncertain");
    expect(instMonthly.risk_flags.join("\n")).toContain("月薪/年薪制未按日薪折算");
    const instNeg = await instant("即议公司 后端开发实习生 北京 负责后端开发；薪资：面议；周末双休；2027届实习。");
    expect(instNeg.bucket).toBe("uncertain");
    expect(instNeg.risk_flags.join("\n")).toContain("外币/面议表述需人工换算");
    const instUsd = await instant("即币公司 后端开发实习生 北京 负责后端开发；薪资：$3000/月；周末双休；2027届实习。");
    expect(instUsd.bucket).toBe("uncertain");
    expect(instUsd.risk_flags.join("\n")).toContain("外币/面议表述需人工换算");
    const instWelfare = await instant("即福公司 后端开发实习生 北京 负责后端开发；薪资福利：住房补贴 1000-2000元；周末双休；2027届实习。");
    expect(instWelfare.bucket).toBe("uncertain");
    expect(instWelfare.risk_flags.join("\n")).toContain("薪资信息未明确日薪口径");
  });

  it("annual salary stays soft-reviewed under a monthly floor in batch and instant, not hard-rejected", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } },
    }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与 SQL 优化", confirmed: true } }, ctx());
    const job = await saveRecord(store, { type: "job", data: { company: "年薪公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/annual-floor", jd: "负责 Go 后端服务开发；年薪 15-25W；周末双休；2027届实习。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const item = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority].find((x) => x.job_id === job.record.id)!;
    expect(item.bucket).toBe("uncertain");
    expect(item.review_reasons).toContain("salary_ambiguous");
    expect(item.risk_flags.join("\n")).toContain("年薪制未按月薪折算");
    const res = await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 后端开发实习生 北京 负责 Go 后端服务开发与 SQL 优化；年薪 15-25W；周末双休；2027届实习。" }),
    });
    expect(res.status).toBe(200);
    const inst = await res.json() as any;
    expect(inst.bucket).toBe("uncertain");
    expect(inst.risk_flags.join("\n")).toContain("年薪制未按月薪折算");
  });

  it("intern-days rules ignore preference/negation/allowance wording and reject explicit minimum days in batch and instant", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", screening_rules: { max_intern_days_per_week: 3, min_monthly_salary: 15000 } },
    }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const pref = await saveRecord(store, { type: "job", data: { company: "优先公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/days-pref", jd: `负责 Go 后端服务开发；每周5天者优先；薪资：20-30K；周末双休；2027届实习。` } }, ctx());
    const neg = await saveRecord(store, { type: "job", data: { company: "否定公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/days-neg", jd: `负责 Go 后端服务开发；不要求每周5天，每周3天即可；薪资：20-30K；周末双休；2027届实习。` } }, ctx());
    const benefit = await saveRecord(store, { type: "job", data: { company: "补贴公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/days-benefit", jd: `负责 Go 后端服务开发；福利：全勤补贴 200元/月；薪资：20-30K；周末双休；2027届实习。` } }, ctx());
    const min4 = await saveRecord(store, { type: "job", data: { company: "硬要求公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/days-min4", jd: `负责 Go 后端服务开发；每周不少于4天；薪资：20-30K；周末双休；2027届实习。` } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const byId = new Map([...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority].map((item) => [item.job_id, item]));
    for (const record of [pref, neg, benefit]) {
      const item = byId.get(record.record.id)!;
      expect(item.bucket, record.record.company as string).not.toBe("low_priority");
      expect(item.risk_flags.join("\n")).not.toContain("要求每周到岗");
    }
    const min4Item = byId.get(min4.record.id)!;
    expect(min4Item.bucket).toBe("low_priority");
    expect(min4Item.risk_flags.join("\n")).toContain("要求每周到岗 4 天，超过上限 3 天");
    const instant = async (text: string) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    const instantTexts = [
      "即时优先公司 后端开发实习生 上海 负责 Go 后端服务开发；每周5天者优先；薪资：20-30K；周末双休；2027届实习。",
      "即时否定公司 后端开发实习生 上海 负责 Go 后端服务开发；不要求每周5天，每周3天即可；薪资：20-30K；周末双休；2027届实习。",
      "即时补贴公司 后端开发实习生 上海 负责 Go 后端服务开发；福利：全勤补贴 200元/月；薪资：20-30K；周末双休；2027届实习。",
    ];
    for (const body of instantTexts) {
      const inst = await instant(body);
      expect(inst.bucket, body).not.toBe("low_priority");
      expect(inst.risk_flags.join("\n")).not.toContain("要求每周到岗");
    }
    const strict = await instant("即时严格公司 后端开发实习生 上海 负责 Go 后端服务开发；每周不少于4天；薪资：20-30K；周末双休；2027届实习。");
    expect(strict.bucket).toBe("low_priority");
    expect(strict.risk_flags.join("\n")).toContain("要求每周到岗 4 天，超过上限 3 天");
  });

  it("degree alternative clauses do not hard-reject bachelor candidates in batch and instant", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与接口优化", confirmed: true } }, ctx());
    const altJd = "负责 Go 后端服务开发；本科及以上，硕士亦可；周末双休；2027届实习。";
    const alt = await saveRecord(store, { type: "job", data: { company: "可选学历公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/degree-alt", jd: altJd } }, ctx());
    const hard = await saveRecord(store, { type: "job", data: { company: "硕士硬要求公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/degree-hard", jd: "负责 Go 后端服务开发；硕士及以上；周末双休；2027届实习。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const byId = new Map([...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority].map((item) => [item.job_id, item]));
    const altItem = byId.get(alt.record.id)!;
    expect(altItem.bucket).not.toBe("low_priority");
    expect(altItem.risk_flags.join("\n")).not.toContain("学历硬要求");
    const hardItem = byId.get(hard.record.id)!;
    expect(hardItem.bucket).toBe("low_priority");
    expect(hardItem.risk_flags.join("\n")).toContain("学历硬要求（master）");
    const res = await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `某科技 后端开发实习生 北京 ${altJd}` }),
    });
    expect(res.status).toBe(200);
    const inst = await res.json() as any;
    expect(inst.bucket).not.toBe("low_priority");
    expect(inst.risk_flags.join("\n")).not.toContain("学历硬要求");
  });

  it("profile details alone count as partial signal in batch and instant instead of cold start", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { name: "张同学" } }, ctx());
    const job = await saveRecord(store, { type: "job", data: { company: "某公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/partial-signal", jd: "负责 Go 后端服务开发，2027届实习。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    expect(out.signal_level).toBe("partial");
    expect(out.hint).toBeNull();
    const item = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority].find((x) => x.job_id === job.record.id)!;
    expect(item.review_reasons).not.toContain("cold_start");
    const res = await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 后端开发实习生 北京 负责 Go 后端服务开发，2027届实习。" }),
    });
    expect(res.status).toBe(200);
    const inst = await res.json() as any;
    expect(inst.signal_level).toBe("partial");
    expect(inst.hint).toBeNull();
  });

  it("degree prose/MS Office, team intros, role-only titles, section brackets and short JDs hold in batch and instant", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与 SQL 优化", confirmed: true } }, ctx());
    const msJd = "负责 Go 后端服务开发；本科及以上；熟练使用 MS Office 办公软件；周末双休；2027届实习。";
    const msJob = await saveRecord(store, { type: "job", data: { company: "办公软件公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/ms-office", jd: msJd } }, ctx());
    const teamJd = "负责 Go 后端服务开发；本科及以上；团队现有博士 5 人，同事都是硕士；周末双休；2027届实习。";
    const teamJob = await saveRecord(store, { type: "job", data: { company: "团队介绍公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/team-prose", jd: teamJd } }, ctx());
    const shortJob = await saveRecord(store, { type: "job", data: { company: "短正文公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.bytedance.com/campus/short-jd", jd: "负责" } }, ctx());
    const batch = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const byId = new Map([...batch.focus_today, ...batch.worth_eval, ...batch.uncertain, ...batch.low_priority].map((item) => [item.job_id, item]));
    for (const job of [msJob, teamJob]) {
      const item = byId.get(job.record.id)!;
      expect(item.bucket, job.record.company as string).not.toBe("low_priority");
      expect(item.risk_flags.join("\n")).not.toContain("学历硬要求");
    }
    const shortItem = byId.get(shortJob.record.id)!;
    expect(shortItem.bucket).toBe("uncertain");
    expect(shortItem.review_reasons).toContain("short_jd");
    expect(shortItem.risk_flags.join("\n")).toContain("JD 较短");
    const instMs = await instant({ text: `某办公公司 后端开发实习生 北京 ${msJd}` });
    expect(instMs.bucket).not.toBe("low_priority");
    expect(instMs.risk_flags.join("\n")).not.toContain("学历硬要求");
    const instTeam = await instant({ text: `某团队公司 后端开发实习生 北京 ${teamJd}` });
    expect(instTeam.bucket).not.toBe("low_priority");
    expect(instTeam.risk_flags.join("\n")).not.toContain("学历硬要求");

    const roleStore = newStore();
    const roleApp = createApp({ store: roleStore, runtime: "node", storage: "sqlite" });
    const roleInstant = async (body: Record<string, unknown>) => (await (await roleApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    })).json()) as any;
    const firstRole = await roleInstant({ save: true, text: "甲科技 产品运营 北京 负责用户增长和活动策划，2027届实习。" });
    expect(firstRole.title).toBe("产品运营");
    expect(firstRole.saved_job_id).toBeTypeOf("number");
    const secondRole = await roleInstant({ save: true, text: "甲科技 新媒体运营 北京 负责公众号内容与活动策划，2027届实习。" });
    expect(secondRole.title).toBe("新媒体运营");
    expect(secondRole.duplicate_job_id).toBeNull();
    expect(secondRole.saved_job_id).toBeTypeOf("number");
    const bracketInstant = await roleInstant({ save: true, text: "后端开发实习生\n【我们希望你】\n本科及以上，熟悉 Go\n【岗位职责】\n负责后端研发" });
    expect(bracketInstant.company).toBe("待确认公司");
    const skillInstant = await roleInstant({ text: "后端开发实习生 熟悉 Anthropic 模型" });
    expect(skillInstant.company).toBe("待确认公司");
  });

  it("target family synonyms and negated outsourcing keep instant and batch parity", async () => {
    for (const [target, title] of [
      ["销售管培生", "销售代表"],
      ["业务拓展", "销售代表"],
      ["Business Development", "销售代表"],
      ["餐饮管理", "餐厅厨师长"],
      ["酒店管理", "餐厅厨师长"],
    ] as const) {
      const store = newStore();
      const app = createApp({ store, runtime: "node", storage: "sqlite" });
      await saveRecord(store, { type: "profile", data: { target, degree: "本科", grad_year: "2027" } }, ctx());
      await saveRecord(store, { type: "memory", data: { kind: "project", title: "项目", body: "负责客户沟通、业务推进与团队协作", confirmed: true } }, ctx());
      const jd = "负责日常业务推进、客户沟通、流程优化与团队协作，完成团队交办的其他相关工作事项，保证业务稳定运转。";
      const job = await saveRecord(store, { type: "job", data: { company: "某公司", title, city: "北京", status: "saved", url: "https://jobs.example.com/target-family", jd } }, ctx());
      const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const item = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, `${target}/${title}`).not.toBe("low_priority");
      expect(item.risk_flags.join("\n")).not.toContain("岗位职能与当前技术/产品目标明显不符");
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `即时公司 ${title} 上海 ${jd}` }),
      });
      expect(res.status).toBe(200);
      const inst = await res.json() as any;
      expect(inst.bucket, `${target}/${title} instant`).not.toBe("low_priority");
      expect(inst.risk_flags.join("\n")).not.toContain("岗位职能与当前技术/产品目标明显不符");
    }

    const outStore = newStore();
    const outApp = createApp({ store: outStore, runtime: "node", storage: "sqlite" });
    await saveRecord(outStore, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { excluded_terms: ["外包"] } },
    }, ctx());
    await saveRecord(outStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与接口优化", confirmed: true } }, ctx());
    const outJd = "负责 Go 后端服务开发与接口优化，本岗位为正式编制，非外包，2027届实习；周末双休。";
    const outJob = await saveRecord(outStore, { type: "job", data: { company: "正式编制公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/not-outsource", jd: outJd } }, ctx());
    const outBatch = await runZeroTokenJobTriage(outStore, { today: "2026-12-25" });
    const outItem = [...outBatch.focus_today, ...outBatch.worth_eval, ...outBatch.uncertain, ...outBatch.low_priority].find((x) => x.job_id === outJob.record.id)!;
    expect(outItem.bucket).not.toBe("low_priority");
    expect(outItem.risk_flags.join("\n")).not.toContain("外包");
    const outRes = await outApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `某正式公司 后端开发实习生 北京 ${outJd}` }),
    });
    const outInst = await outRes.json() as any;
    expect(outInst.bucket).not.toBe("low_priority");
    expect(outInst.triage_score).toBeGreaterThan(50);
    expect(outInst.risk_flags.join("\n")).not.toContain("外包");
    expect(outInst.risk_flags.join("\n")).not.toContain("排除偏好");
  });

  it("confirmed preference memory, short profile city, and empty experience body are handled consistently", async () => {
    const prefStore = newStore();
    const prefApp = createApp({ store: prefStore, runtime: "node", storage: "sqlite" });
    await saveRecord(prefStore, { type: "memory", data: { kind: "preference", title: "偏好", body: "不看外包", confirmed: true } }, ctx());
    const prefBatch = await runZeroTokenJobTriage(prefStore, { today: "2026-12-25" });
    expect(prefBatch.signal_level).toBe("partial");
    expect(prefBatch.hint).toBeNull();
    const prefInst = await (await prefApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某公司 后端开发实习生 北京 负责 Go 后端服务开发，2027届实习。" }),
    })).json() as any;
    expect(prefInst.signal_level).toBe("partial");
    expect(prefInst.hint).toBeNull();

    const cityStore = newStore();
    const cityApp = createApp({ store: cityStore, runtime: "node", storage: "sqlite" });
    await saveRecord(cityStore, { type: "profile", data: { city: "X" } }, ctx());
    const cityBatch = await runZeroTokenJobTriage(cityStore, { today: "2026-12-25" });
    expect(cityBatch.signal_level).toBe("partial");
    const cityInst = await (await cityApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某公司 后端开发实习生 北京 负责 Go 后端服务开发，2027届实习。" }),
    })).json() as any;
    expect(cityInst.signal_level).toBe("partial");

    const expStore = newStore();
    const expApp = createApp({ store: expStore, runtime: "node", storage: "sqlite" });
    await saveRecord(expStore, { type: "memory", data: { kind: "experience", title: "Go 网关延迟优化", body: "", confirmed: true } }, ctx());
    const expInst = await (await expApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "百度 AIGC产品经理实习生 北京 熟悉大模型评测与 Agent 工具链" }),
    })).json() as any;
    expect(expInst.resume_diff_preview.before_line).toContain("Go 网关延迟优化");
  });

  it("instant flags ambiguous titles, short JDs and direction-unknown consistently with batch", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与接口优化", confirmed: true } }, ctx());
    const instant = async (text: string) => (await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
    })).json()) as any;
    const ambiguous = await instant("某公司 管培生 北京 负责轮岗学习业务与产品流程，参与需求分析与项目推进，逐步承担独立模块。");
    expect(ambiguous.bucket).toBe("uncertain");
    expect(ambiguous.risk_flags.join("\n")).toContain("职级/方向表述宽泛");
    const direction = await instant("某公司 增长黑客 北京 负责设计增长实验、搭建投放漏斗、分析渠道数据，并与内容团队协作持续迭代。");
    expect(direction.bucket).toBe("uncertain");
    expect(direction.risk_flags.join("\n")).toContain("方向未识别");
    const short = await instant("某公司 后端开发实习生 北京 负责 Go。");
    expect(short.bucket).toBe("uncertain");
    expect(short.risk_flags.join("\n")).toContain("JD 较短");

    const jobs = [
      await saveRecord(store, { type: "job", data: { company: "管培公司", title: "管培生", city: "北京", status: "saved", url: "https://jobs.example.com/ambig-title", jd: "负责轮岗学习业务与产品流程，参与需求分析与项目推进，逐步承担独立模块。" } }, ctx()),
      await saveRecord(store, { type: "job", data: { company: "增长公司", title: "增长黑客", city: "北京", status: "saved", url: "https://jobs.example.com/direction-unknown", jd: "负责设计增长实验、搭建投放漏斗、分析渠道数据，并与内容团队协作持续迭代。" } }, ctx()),
      await saveRecord(store, { type: "job", data: { company: "短JD公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/short-instant", jd: "负责 Go。" } }, ctx()),
    ];
    const batch = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const byId = new Map([...batch.focus_today, ...batch.worth_eval, ...batch.uncertain, ...batch.low_priority].map((item) => [item.job_id, item]));
    expect(byId.get(jobs[0].record.id)!.review_reasons).toContain("ambiguous_title");
    expect(byId.get(jobs[1].record.id)!.review_reasons).toContain("direction_unknown");
    expect(byId.get(jobs[2].record.id)!.review_reasons).toContain("short_jd");
  });

  it("salary, schedule, intern-days, excluded-term and seniority parser fixes hold at engine level", async () => {
    const salaryStore = newStore();
    await saveRecord(salaryStore, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { min_monthly_salary: 20000 } },
    }, ctx());
    await saveRecord(salaryStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const lower = await saveRecord(salaryStore, { type: "job", data: { company: "起步公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/salary-lower", jd: "负责 Go 后端服务开发；薪资：≥15K；周末双休；2027届实习。" } }, ctx());
    const dailyK = await saveRecord(salaryStore, { type: "job", data: { company: "日薪K公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/salary-daily-k", jd: "负责 Go 后端服务开发；薪资：日薪4-6K；周末双休；2027届实习。" } }, ctx());
    const salaryBatch = await runZeroTokenJobTriage(salaryStore, { today: "2026-12-25" });
    const salaryById = new Map([...salaryBatch.focus_today, ...salaryBatch.worth_eval, ...salaryBatch.uncertain, ...salaryBatch.low_priority].map((item) => [item.job_id, item]));
    const lowerItem = salaryById.get(lower.record.id)!;
    expect(lowerItem.bucket).toBe("uncertain");
    expect(lowerItem.review_reasons).toContain("salary_ambiguous");
    expect(lowerItem.risk_flags.join("\n")).toContain("月薪起步 15000 低于底线 20000");
    expect(lowerItem.risk_flags.join("\n")).not.toContain("月薪上限");
    const dailyKItem = salaryById.get(dailyK.record.id)!;
    expect(dailyKItem.bucket).toBe("uncertain");
    expect(dailyKItem.review_reasons).toContain("salary_ambiguous");
    expect(dailyKItem.risk_flags.join("\n")).toContain("日薪制未折算月薪");

    const halfStore = newStore();
    await saveRecord(halfStore, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { min_monthly_salary: 25000 } },
    }, ctx());
    await saveRecord(halfStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const half = await saveRecord(halfStore, { type: "job", data: { company: "半单位区间公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/salary-half-unit", jd: "负责 Go 后端服务开发；薪资：20000元/月-30000元；周末双休；2027届实习。" } }, ctx());
    const halfBatch = await runZeroTokenJobTriage(halfStore, { today: "2026-12-25" });
    const halfItem = [...halfBatch.focus_today, ...halfBatch.worth_eval, ...halfBatch.uncertain, ...halfBatch.low_priority].find((x) => x.job_id === half.record.id)!;
    expect(halfItem.bucket).toBe("uncertain");
    expect(halfItem.review_reasons).toContain("salary_ambiguous");
    expect(halfItem.risk_flags.join("\n")).toContain("跨过底线 25000");
    expect(halfItem.risk_flags.join("\n")).not.toContain("月薪上限 20000");

    const schedStore = newStore();
    await saveRecord(schedStore, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { work_schedule: "require_double_rest" } },
    }, ctx());
    await saveRecord(schedStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const slash = await saveRecord(schedStore, { type: "job", data: { company: "单斜杠公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/sched-slash", jd: "负责 Go 后端服务开发；薪资：20-30K；单/双休；2027届实习。" } }, ctx());
    const notGuaranteed = await saveRecord(schedStore, { type: "job", data: { company: "不保证双休公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/sched-not-guaranteed", jd: "负责 Go 后端服务开发；薪资：20-30K；双休，但不保证；2027届实习。" } }, ctx());
    const schedBatch = await runZeroTokenJobTriage(schedStore, { today: "2026-12-25" });
    const schedById = new Map([...schedBatch.focus_today, ...schedBatch.worth_eval, ...schedBatch.uncertain, ...schedBatch.low_priority].map((item) => [item.job_id, item]));
    const slashItem = schedById.get(slash.record.id)!;
    expect(slashItem.bucket).toBe("low_priority");
    expect(slashItem.risk_flags.join("\n")).toContain("作息不符：单双休");
    const notGuaranteedItem = schedById.get(notGuaranteed.record.id)!;
    expect(notGuaranteedItem.bucket).toBe("uncertain");
    expect(notGuaranteedItem.review_reasons).toContain("schedule_ambiguous");
    expect(notGuaranteedItem.risk_flags.join("\n")).toContain("作息表述不明确");

    const daysStore = newStore();
    await saveRecord(daysStore, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { max_intern_days_per_week: 3, min_monthly_salary: 15000 } },
    }, ctx());
    await saveRecord(daysStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const dayCases: Array<[string, number]> = [
      ["每周工作时间5天", 5],
      ["每周5天不限专业", 5],
      ["每周4天（5天优先）", 4],
      ["每周出勤天数不少于4天", 4],
    ];
    const dayJobs = await Promise.all(dayCases.map(async ([phrase, days], index) => ({
      phrase,
      days,
      record: await saveRecord(daysStore, { type: "job", data: { company: `到岗公司${index}`, title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/days-extra/${index}`, jd: `负责 Go 后端服务开发；薪资：20-30K；${phrase}；周末双休；2027届实习。` } }, ctx()),
    })));
    const daysBatch = await runZeroTokenJobTriage(daysStore, { today: "2026-12-25" });
    const daysById = new Map([...daysBatch.focus_today, ...daysBatch.worth_eval, ...daysBatch.uncertain, ...daysBatch.low_priority].map((item) => [item.job_id, item]));
    for (const entry of dayJobs) {
      const item = daysById.get(entry.record.record.id)!;
      expect(item.bucket, entry.phrase).toBe("low_priority");
      expect(item.risk_flags.join("\n"), entry.phrase).toContain(`要求每周到岗 ${entry.days} 天，超过上限 3 天`);
    }

    const exclStore = newStore();
    await saveRecord(exclStore, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(exclStore, { type: "memory", data: { kind: "preference", title: "偏好", body: "不考虑外包的公司", confirmed: true } }, ctx());
    await saveRecord(exclStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const exclJob = await saveRecord(exclStore, { type: "job", data: { company: "某外包科技有限公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/excl-de", jd: "负责 Go 后端服务开发与接口优化；薪资：20-30K；周末双休；2027届实习。" } }, ctx());
    const exclBatch = await runZeroTokenJobTriage(exclStore, { today: "2026-12-25" });
    const exclItem = [...exclBatch.focus_today, ...exclBatch.worth_eval, ...exclBatch.uncertain, ...exclBatch.low_priority].find((x) => x.job_id === exclJob.record.id)!;
    expect(exclItem.bucket).toBe("low_priority");
    expect(exclItem.risk_flags.join("\n")).toContain("命中排除偏好「外包」");

    const seniorStore = newStore();
    await saveRecord(seniorStore, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京" } }, ctx());
    await saveRecord(seniorStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const assistant = await saveRecord(seniorStore, { type: "job", data: { company: "助理公司", title: "总监助理", city: "北京", status: "saved", url: "https://jobs.example.com/assistant", jd: "负责 Go 后端服务开发与接口优化；薪资：20-30K；周末双休；2027届实习。" } }, ctx());
    const reqYears = await saveRecord(seniorStore, { type: "job", data: { company: "资深要求公司", title: "后端工程师", city: "北京", status: "saved", url: "https://jobs.example.com/req-years", jd: "负责 Go 后端服务开发；任职要求：本科及以上学历，5年以上相关工作经验；周末双休。" } }, ctx());
    const seniorBatch = await runZeroTokenJobTriage(seniorStore, { today: "2026-12-25" });
    const seniorById = new Map([...seniorBatch.focus_today, ...seniorBatch.worth_eval, ...seniorBatch.uncertain, ...seniorBatch.low_priority].map((item) => [item.job_id, item]));
    const assistantItem = seniorById.get(assistant.record.id)!;
    expect(assistantItem.bucket).not.toBe("low_priority");
    expect(assistantItem.risk_flags.join("\n")).not.toContain("资历门槛");
    const reqItem = seniorById.get(reqYears.record.id)!;
    expect(reqItem.bucket).toBe("low_priority");
    expect(reqItem.risk_flags.join("\n")).toContain("资历门槛明显高于当前校招/实习目标");
  });

  it("Round-8 parser and parity fixes hold for company/title/degree/seniority/interns/schedule/expiry/outsourcing/short JD", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    const empty = newStore();
    const emptyApp = createApp({ store: empty, runtime: "node", storage: "sqlite" });
    const emptyInstant = async (body: Record<string, unknown>) => (await (await emptyApp.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
    const golden = await emptyInstant({ save: true, text: "字节跳动 后端开发实习生（杭州）https://jobs.bytedance.com/campus/123 熟悉 Go Python AI Agent 高并发" });
    expect(golden.signal_level).toBe("none");
    expect(golden.triage_score).toBeGreaterThanOrEqual(80);
    expect(["focus_today", "worth_eval"]).toContain(golden.bucket);
    expect(golden.risk_flags.join("\n")).not.toContain("JD 较短");
    const coldChef = await emptyInstant({ text: "餐厅厨师长\n负责后厨管理与菜品研发，有3年以上连锁餐饮经验。" });
    expect(coldChef.signal_level).toBe("none");
    expect(coldChef.bucket).toBe("uncertain");
    expect(coldChef.triage_score).toBeLessThan(55);

    const urlInst = await instant({ save: true, text: "链接公司 后端开发实习生 北京 https://jobs.bytedance.com/campus/1234567890" });
    expect(urlInst.bucket).toBe("uncertain");
    expect(urlInst.risk_flags.join("\n")).toContain("JD 较短");
    expect(urlInst.saved_job_id).toBeTypeOf("number");
    const urlBatch = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const urlItem = [...urlBatch.focus_today, ...urlBatch.worth_eval, ...urlBatch.uncertain, ...urlBatch.low_priority].find((x) => x.job_id === urlInst.saved_job_id)!;
    expect(urlItem.bucket).toBe("uncertain");
    expect(urlItem.review_reasons).toContain("short_jd");

    const labelInst = await instant({ save: true, text: "招聘岗位：后端开发实习生\n招聘单位：甲科技有限公司\n工作地点：南京\n负责后端服务开发与接口优化，2027届实习。" });
    expect(labelInst.company).toBe("甲科技有限公司");
    const hrbpInst = await instant({ save: true, text: "某科技\n【HRBP】\n工作地点：北京\n负责招聘与员工关系，2027届实习。" });
    expect(hrbpInst.company).toBe("某科技");
    expect(hrbpInst.title).toBe("HRBP");
    const bizInst = await instant({ save: true, text: "甲科技 业务拓展 上海 负责渠道合作与业务推进，2027届实习。" });
    expect(bizInst.title).toBe("业务拓展");
    const channelInst = await instant({ save: true, text: "甲科技 渠道拓展 上海 负责渠道合作与业务推进，2027届实习。" });
    expect(channelInst.title).toBe("渠道拓展");
    expect(channelInst.duplicate_job_id).toBeNull();
    expect(channelInst.saved_job_id).toBeTypeOf("number");

    const ruleStore = newStore();
    await saveRecord(ruleStore, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { max_intern_days_per_week: 3, work_schedule: "require_double_rest" } } }, ctx());
    await saveRecord(ruleStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const degreeJds = ["负责 Go 后端服务开发；本科及以上（含在读硕士）；周末双休；2027届实习。", "负责 Go 后端服务开发；本科及以上，硕士可投；周末双休；2027届实习。", "负责 Go 后端服务开发；本科及以上，团队里有博士；周末双休；2027届实习。"];
    const degreeJobs = await Promise.all(degreeJds.map((jd, i) => saveRecord(ruleStore, { type: "job", data: { company: `学历公司${i}`, title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/degree-r8/${i}`, jd } }, ctx())));
    const seniorJob = await saveRecord(ruleStore, { type: "job", data: { company: "团队经验公司", title: "后端工程师", city: "北京", status: "saved", url: "https://jobs.example.com/team-years-r8", jd: "负责 Go 后端服务开发；团队平均5年以上工作经验；周末双休；2027届实习。" } }, ctx());
    const internJobs = await Promise.all(["优先考虑每周5天的候选人", "每周5天（优先）"].map((phrase, i) => saveRecord(ruleStore, { type: "job", data: { company: `优先到岗公司${i}`, title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/intern-pref-r8/${i}`, jd: `负责 Go 后端服务开发；薪资：20-30K；${phrase}；周末双休；2027届实习。` } }, ctx())));
    const scheduleJobs = await Promise.all(["双休但不保证", "双休（偶尔大小周）"].map((phrase, i) => saveRecord(ruleStore, { type: "job", data: { company: `作息公司${i}`, title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/sched-r8/${i}`, jd: `负责 Go 后端服务开发；薪资：20-30K；${phrase}；2027届实习。` } }, ctx())));
    const ruleBatch = await runZeroTokenJobTriage(ruleStore, { today: "2026-12-25" });
    const ruleById = new Map([...ruleBatch.focus_today, ...ruleBatch.worth_eval, ...ruleBatch.uncertain, ...ruleBatch.low_priority].map((item) => [item.job_id, item]));
    for (const job of degreeJobs) {
      const item = ruleById.get(job.record.id)!;
      expect(item.bucket, job.record.company as string).not.toBe("low_priority");
      expect(item.risk_flags.join("\n")).not.toContain("学历硬要求");
    }
    const seniorItem = ruleById.get(seniorJob.record.id)!;
    expect(seniorItem.bucket).not.toBe("low_priority");
    expect(seniorItem.risk_flags.join("\n")).not.toContain("资历门槛");
    for (const job of internJobs) {
      const item = ruleById.get(job.record.id)!;
      expect(item.bucket, job.record.company as string).not.toBe("low_priority");
      expect(item.risk_flags.join("\n")).not.toContain("要求每周到岗");
    }
    for (const job of scheduleJobs) {
      const item = ruleById.get(job.record.id)!;
      expect(item.bucket, job.record.company as string).toBe("uncertain");
      expect(item.review_reasons).toContain("schedule_ambiguous");
    }

    const outStore = newStore();
    const outApp = createApp({ store: outStore, runtime: "node", storage: "sqlite" });
    await saveRecord(outStore, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京" } }, ctx());
    await saveRecord(outStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与接口优化", confirmed: true } }, ctx());
    const outJd = "负责 Go 后端服务开发与接口优化，参与高并发服务设计与稳定性建设，驻场外包，2027届实习；周末双休；薪资：20-30K。";
    const outJob = await saveRecord(outStore, { type: "job", data: { company: "驻场公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/positive-outsource-r8", jd: outJd } }, ctx());
    const outBatch = await runZeroTokenJobTriage(outStore, { today: "2026-12-25" });
    const outItem = [...outBatch.focus_today, ...outBatch.worth_eval, ...outBatch.uncertain, ...outBatch.low_priority].find((x) => x.job_id === outJob.record.id)!;
    expect(outItem.bucket).toBe("uncertain");
    expect(outItem.triage_score).toBeLessThanOrEqual(35);
    expect(outItem.risk_flags.join("\n")).toContain("疑似外包");
    const outInst = await (await outApp.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `某驻场公司 后端开发实习生 北京 ${outJd}` }) })).json() as any;
    expect(outInst.bucket).toBe("uncertain");
    expect(outInst.triage_score).toBeLessThanOrEqual(35);
    expect(outInst.risk_flags.join("\n")).toContain("疑似外包");
  });

  it("Round-9 parser/parity fixes hold for degree, intern preferences, low-info URLs, benefits salary, senior cold-start and goal city terms", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京", screening_rules: { min_monthly_salary: 20000, max_intern_days_per_week: 3, work_schedule: "require_double_rest" } } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const jds = [
      "负责 Go 后端服务开发；硕士及以上（优先）；周末双休；2027届实习。",
      "负责 Go 后端服务开发；硕士及以上，特别优秀者可放宽至本科；周末双休；2027届实习。",
      "负责 Go 后端服务开发；薪资：20-30K；每周可实习4天及以上者优先；周末双休；2027届实习。",
      "负责 Go 后端服务开发；薪资：20-30K；每周5天以下；周末双休；2027届实习。",
      "负责 Go 后端服务开发；薪资：20-30K；双休（不加班）；2027届实习。",
      "负责 Go 后端服务开发；薪资福利：提供住房补贴 1500元/月\n月薪：20000-30000元/月；周末双休；2027届实习。",
      "负责 Go 后端服务开发；薪资福利：提供住房补贴 1500元/月；周末双休；2027届实习。",
      "负责 Go 后端服务开发；福利待遇：提供住房补贴 1500元/月，月薪 20000-30000元/月；周末双休；2027届实习。",
      "负责 Go 后端服务开发；薪资：20-30K；每周4天以上（优先）；周末双休；2027届实习。",
      "负责 Go 后端服务开发；薪资：20-30K；优先考虑全勤实习者；周末双休；2027届实习。",
    ];
    const saved = await Promise.all(jds.map((jd, index) => saveRecord(store, { type: "job", data: { company: `规则公司${index}`, title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/round9/${index}`, jd } }, ctx())));
    const batch = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const byId = new Map([...batch.focus_today, ...batch.worth_eval, ...batch.uncertain, ...batch.low_priority].map((item) => [item.job_id, item]));
    for (const job of saved) {
      const item = byId.get(job.record.id)!;
      expect(item.bucket, job.record.company as string).not.toBe("low_priority");
      expect(item.risk_flags.join("\n"), job.record.company as string).not.toContain("学历硬要求");
      expect(item.risk_flags.join("\n"), job.record.company as string).not.toContain("要求每周到岗");
      expect(item.risk_flags.join("\n"), job.record.company as string).not.toContain("月薪上限 1500");
    }
    const welfareItem = byId.get(saved[5].record.id)!;
    expect(welfareItem.salary_parsed).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    const welfareOnlyItem = byId.get(saved[6].record.id)!;
    expect(welfareOnlyItem.salary_parsed).toBeNull();
    expect(byId.get(saved[7].record.id)!.salary_parsed).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    const instCommaWelfare = await instant({ text: "某福利公司 后端开发实习生 北京 负责 Go 后端服务开发；福利待遇：提供住房补贴 1500元/月，月薪 20000-30000元/月；周末双休；2027届实习。" });
    expect(instCommaWelfare.bucket).not.toBe("low_priority");
    expect(instCommaWelfare.risk_flags.join("\n")).not.toContain("月薪上限 1500");
    const instInternPref = await instant({ text: "某优惠公司 后端开发实习生 北京 负责 Go 后端服务开发；薪资：20-30K；每周4天以上（优先）；周末双休；2027届实习。" });
    expect(instInternPref.bucket).not.toBe("low_priority");
    expect(instInternPref.risk_flags.join("\n")).not.toContain("要求每周到岗");
    const parityInst = await instant({ text: "某科技 后端开发实习生 北京 负责 Go 开发。" });
    expect(parityInst.bucket).toBe("uncertain");
    expect(parityInst.risk_flags.join("\n")).toContain("JD 较短");
    const parityJob = await saveRecord(store, { type: "job", data: { company: "某科技", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/round10/parity", jd: "某科技 后端开发实习生 北京 负责 Go 开发。" } }, ctx());
    const parityBatch = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const parityItem = [...parityBatch.focus_today, ...parityBatch.worth_eval, ...parityBatch.uncertain, ...parityBatch.low_priority].find((x) => x.job_id === parityJob.record.id)!;
    expect(parityItem.bucket).toBe("uncertain");
    expect(parityItem.review_reasons).toContain("short_jd");

    const urlStore = newStore();
    const urlApp = createApp({ store: urlStore, runtime: "node", storage: "sqlite" });
    await saveRecord(urlStore, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", city: "北京" } }, ctx());
    await saveRecord(urlStore, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const urlJd = "后端实习生 https://example.com/campus/llm-agent-intern";
    const urlJob = await saveRecord(urlStore, { type: "job", data: { company: "链接公司", title: "后端实习生", city: "北京", status: "saved", url: "https://jobs.example.com/url-only-r9", jd: urlJd } }, ctx());
    const urlBatch = await runZeroTokenJobTriage(urlStore, { today: "2026-12-25" });
    const urlItem = [...urlBatch.focus_today, ...urlBatch.worth_eval, ...urlBatch.uncertain, ...urlBatch.low_priority].find((x) => x.job_id === urlJob.record.id)!;
    expect(urlItem.bucket).toBe("uncertain");
    expect(urlItem.review_reasons).toContain("short_jd");
    const urlInst = await (await urlApp.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: urlJd }) })).json() as any;
    expect(urlInst.bucket).toBe("uncertain");
    expect(urlInst.risk_flags.join("\n")).toContain("JD 较短");

    const seniorStore = newStore();
    const seniorApp = createApp({ store: seniorStore, runtime: "node", storage: "sqlite" });
    const seniorInstant = async (text: string) => (await (await seniorApp.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) })).json()) as any;
    const senior = await seniorInstant("某公司 资深 AI 产品总监 北京 负责产品战略");
    expect(senior.signal_level).toBe("none");
    expect(senior.bucket).toBe("uncertain");
    expect(senior.triage_score).toBeLessThan(55);
    await saveRecord(seniorStore, { type: "profile", data: { screening_rules: { allow_review_categories: ["seniority_risk", "cold_start"] } } }, ctx());
    const seniorRich = await seniorInstant("某公司 资深 AI 产品总监 北京 https://jobs.bytedance.com/campus/1 熟悉 Go Python AI Agent 高并发");
    expect(seniorRich.signal_level).toBe("none");
    expect(seniorRich.bucket).toBe("uncertain");
    expect(seniorRich.triage_score).toBeLessThan(55);
    const coldAllowed = await seniorInstant("某某科技 后端开发实习生 北京 熟悉 Go Python AI Agent 高并发，2027届实习。");
    expect(coldAllowed.signal_level).toBe("none");
    expect(coldAllowed.bucket).toBe("uncertain");
    const coldJob = await saveRecord(seniorStore, { type: "job", data: { company: "某某科技", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/cold-allowed", jd: "某某科技 后端开发实习生 北京 熟悉 Go Python AI Agent 高并发，2027届实习。" } }, ctx());
    const coldBatch = await runZeroTokenJobTriage(seniorStore, { today: "2026-12-25" });
    const coldItem = [...coldBatch.focus_today, ...coldBatch.worth_eval, ...coldBatch.uncertain, ...coldBatch.low_priority].find((x) => x.job_id === coldJob.record.id)!;
    expect(coldItem.bucket).toBe("uncertain");

    const partialStore = newStore();
    const partialApp = createApp({ store: partialStore, runtime: "node", storage: "sqlite" });
    await saveRecord(partialStore, { type: "profile", data: { name: "张同学" } }, ctx());
    const partialInst = await (await partialApp.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "某科技 后端开发实习生 北京 https://jobs.bytedance.com/campus/1 熟悉 Go Python AI Agent 高并发，2027届实习。" }) })).json() as any;
    expect(partialInst.signal_level).toBe("partial");
    expect(partialInst.bucket).toBe("uncertain");
    expect(partialInst.triage_score).toBeLessThan(55);

    const seedStore = newStore();
    const seedApp = createApp({ store: seedStore, runtime: "node", storage: "sqlite" });
    expect((await seedApp.request("/api/agent/demo/seed", { method: "POST" })).status).toBe(200);
    const adminJd = "负责杭州办公室日常行政事务、会议安排、办公用品采购与供应商对接，保证日常运转。";
    await saveRecord(seedStore, { type: "job", data: { company: "某公司", title: "行政专员", city: "杭州", status: "saved", url: "https://jobs.example.com/admin-hz", jd: adminJd } }, ctx());
    const seededTriage = await (await seedApp.request("/api/agent/triage")).json() as any;
    const adminItem = [...seededTriage.focus_today, ...seededTriage.worth_eval, ...seededTriage.uncertain, ...seededTriage.low_priority].find((x: any) => x.company === "某公司")!;
    expect(adminItem.bucket).toBe("uncertain");
    expect(adminItem.matched_signals.join("\n")).not.toContain("重点能力命中：杭州");
    const adminInst = await (await seedApp.request("/api/agent/triage/instant", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `某公司 行政专员 杭州 ${adminJd}` }) })).json() as any;
    expect(adminInst.bucket).toBe("uncertain");
    expect(adminInst.risk_flags.join("\n")).toContain("方向未识别");
  });

  it("Round-10 parity fixes hold for zero-hit instant scoring, multiword city filters, excluded-term auto-tags and English title precedence", async () => {
    const cityStore = newStore();
    const cityApp = createApp({ store: cityStore, runtime: "node", storage: "sqlite" });
    await saveRecord(cityStore, { type: "profile", data: { city: "北京" } }, ctx());
    const cityInst = await (await cityApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 后端开发实习生 北京 https://jobs.bytedance.com/campus/1 熟悉 Go Python AI Agent 高并发，2027届实习。" }),
    })).json() as any;
    expect(cityInst.signal_level).toBe("partial");
    expect(cityInst.bucket).toBe("uncertain");
    expect(cityInst.triage_score).toBeLessThan(55);

    const mismatchStore = newStore();
    const mismatchApp = createApp({ store: mismatchStore, runtime: "node", storage: "sqlite" });
    await saveRecord(mismatchStore, { type: "profile", data: { target: "市场营销", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(mismatchStore, { type: "memory", data: { kind: "project", title: "品牌项目", body: "负责品牌推广活动", confirmed: true } }, ctx());
    const mismatchInst = await (await mismatchApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 后端开发实习生 北京 https://jobs.bytedance.com/campus/1 负责 Go 后端服务开发与高并发稳定性建设，2027届实习。" }),
    })).json() as any;
    expect(mismatchInst.signal_level).toBe("full");
    expect(mismatchInst.bucket).toBe("uncertain");
    expect(mismatchInst.triage_score).toBeLessThan(55);

    const goalStore = newStore();
    const goalApp = createApp({ store: goalStore, runtime: "node", storage: "sqlite" });
    await saveRecord(goalStore, { type: "profile", data: { target: "市场营销", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(goalStore, { type: "memory", data: { kind: "project", title: "品牌项目", tags: ["New York"], body: "负责品牌推广", confirmed: true } }, ctx());
    expect((await goalApp.request("/api/tools/career_goal", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "upsert", title: "市场方向", target_roles: ["市场营销"], priority_focus: ["New York", "Bay Area"] }),
    })).status).toBe(200);
    const adminJd = "负责日常行政事务、办公用品采购与会议安排，协助处理 new grad 招聘与 office area 管理，2027届实习。";
    const adminJob = await saveRecord(goalStore, { type: "job", data: { company: "某公司", title: "行政专员", city: "北京", status: "saved", url: "https://jobs.example.com/admin-round10", jd: adminJd } }, ctx());
    const goalBatch = await runZeroTokenJobTriage(goalStore, { today: "2026-12-25" });
    const adminItem = [...goalBatch.focus_today, ...goalBatch.worth_eval, ...goalBatch.uncertain, ...goalBatch.low_priority].find((x) => x.job_id === adminJob.record.id)!;
    expect(adminItem.bucket).toBe("uncertain");
    expect(adminItem.matched_signals.join("\n")).not.toContain("重点能力命中");
    expect(adminItem.matched_signals.join("\n")).not.toContain("经历关键词");
    const adminInst = await (await goalApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `某公司 行政专员 北京 ${adminJd}` }),
    })).json() as any;
    expect(adminInst.bucket).toBe("uncertain");
    expect(adminInst.risk_flags.join("\n")).toContain("方向未识别");

    const targetCityStore = newStore();
    const targetCityApp = createApp({ store: targetCityStore, runtime: "node", storage: "sqlite" });
    await saveRecord(targetCityStore, { type: "profile", data: { target: "杭州", degree: "本科", grad_year: "2027" } }, ctx());
    const targetCityJob = await saveRecord(targetCityStore, { type: "job", data: { company: "某公司", title: "行政专员", city: "杭州", status: "saved", url: "https://jobs.example.com/admin-city-target", jd: "负责杭州办公室日常行政事务、会议安排、办公用品采购与供应商对接，保证日常运转。" } }, ctx());
    const targetCityBatch = await runZeroTokenJobTriage(targetCityStore, { today: "2026-12-25" });
    const targetCityItem = [...targetCityBatch.focus_today, ...targetCityBatch.worth_eval, ...targetCityBatch.uncertain, ...targetCityBatch.low_priority].find((x) => x.job_id === targetCityJob.record.id)!;
    expect(targetCityItem.bucket).toBe("uncertain");
    expect(targetCityItem.matched_signals.join("\n")).not.toContain("正文方向词命中：杭州");

    const tagStore = newStore();
    const tagApp = createApp({ store: tagStore, runtime: "node", storage: "sqlite" });
    await saveRecord(tagStore, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027", screening_rules: { excluded_terms: ["java"] } } }, ctx());
    const tagSave = await (await tagApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 后端开发实习生 北京 负责 Go 后端服务开发，熟悉 Java，2027届实习。" }),
    })).json() as any;
    expect(tagSave.bucket).toBe("uncertain");
    expect(tagSave.risk_flags.join("\n")).toContain("正文提及排除偏好「java」");
    expect(tagSave.saved_job_id).toBeTypeOf("number");
    const tagSavedJob = await tagStore.get("job", tagSave.saved_job_id);
    expect(tagSavedJob?.tags ?? []).not.toContain("Java");
    const tagBatch = await runZeroTokenJobTriage(tagStore, { today: "2026-12-25" });
    const tagItem = [...tagBatch.focus_today, ...tagBatch.worth_eval, ...tagBatch.uncertain, ...tagBatch.low_priority].find((x) => x.job_id === tagSave.saved_job_id)!;
    expect(tagItem.bucket).toBe("uncertain");
    expect(tagItem.risk_flags.join("\n")).not.toContain("命中排除偏好「java」");
    expect(tagItem.risk_flags.join("\n")).toContain("正文提及排除偏好「java」");
  });

  it("instant respects allow_review_categories and saves bracket-role postings with the host company", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    await saveRecord(store, {
      type: "profile",
      data: {
        target: "AI产品经理",
        degree: "本科",
        grad_year: "2027",
        screening_rules: { min_monthly_salary: 20000, allow_review_categories: ["salary_ambiguous"] },
      },
    }, ctx());
    const jd = "负责 AI 产品需求分析、PRD 撰写与产品设计；薪资：面议；周末双休；2027届实习。";
    const inst = await instant({ text: `某公司 AI产品经理实习生 北京 ${jd}` });
    expect(inst.bucket).not.toBe("uncertain");
    expect(inst.bucket).not.toBe("low_priority");
    await saveRecord(store, { type: "job", data: { company: "某公司", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/allow-review", jd } }, ctx());
    const batch = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const item = [...batch.focus_today, ...batch.worth_eval, ...batch.uncertain, ...batch.low_priority][0];
    expect(item.bucket).not.toBe("uncertain");
    expect(item.bucket).not.toBe("low_priority");

    const wired = await instant({
      save: true,
      text: "【后端开发实习生】字节跳动 2027校招 https://jobs.bytedance.com/campus/bracket",
    });
    expect(wired.company).toBe("字节跳动");
    expect(wired.title).toBe("后端开发实习生");
    expect(wired.saved_job_id).not.toBeNull();
    const saved = wired.saved_job_id ? await store.get("job", wired.saved_job_id) : null;
    expect(saved?.company).toBe("字节跳动");
    expect(saved?.title).toBe("后端开发实习生");
  });

  it("warm batch rejects unrelated-family titles with duty words in parentheses or suffixes", async () => {
    const store = newStore();
    await saveRecord(store, { type: "profile", data: { target: "AI产品经理 / 后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "产品项目", body: "负责 AI 产品需求分析与 PRD 交付", confirmed: true } }, ctx());
    const titles = ["电话销售（开发新客户）", "大客户销售-企业客户开发", "客服专员（开发新客户）", "餐厅厨师长（菜品研发）"];
    const saved = [];
    for (let index = 0; index < titles.length; index += 1) {
      saved.push(await saveRecord(store, { type: "job", data: { company: `销售类公司${index}`, title: titles[index], city: "北京", status: "saved", url: `https://jobs.example.com/unrelated/${index}`, jd: "负责客户沟通、需求对接与日常业务推进，完成团队交办的其他工作。" } }, ctx()));
    }
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const byId = new Map(all.map((item) => [item.job_id, item]));
    for (const record of saved) {
      const item = byId.get(record.record.id)!;
      expect(item.bucket, item.title).toBe("low_priority");
      expect(item.risk_flags.join("\n")).toContain("岗位职能与当前技术/产品目标明显不符");
    }
  });

  it("seniority risk blocks executive titles in both engines; allowed schedule category can enter focus_today", async () => {
    const seniorStore = newStore();
    await saveRecord(seniorStore, { type: "profile", data: { target: "AI产品经理", degree: "本科", grad_year: "2018", stage: "社招" } }, ctx());
    const seniorJob = await saveRecord(seniorStore, { type: "job", data: { company: "高管公司", title: "资深 AI 产品总监", city: "北京", status: "saved", url: "https://jobs.example.com/exec-parity", jd: "负责 AI 产品战略规划、需求分析与跨团队推进，具备 8 年以上产品经验。" } }, ctx());
    const seniorBatch = await runZeroTokenJobTriage(seniorStore, { today: "2026-12-25" });
    const seniorBatchItem = [...seniorBatch.focus_today, ...seniorBatch.worth_eval, ...seniorBatch.uncertain, ...seniorBatch.low_priority].find((item) => item.job_id === seniorJob.record.id)!;
    expect(seniorBatchItem.bucket).toBe("uncertain");
    expect(seniorBatchItem.review_reasons).toContain("seniority_risk");
    const seniorApp = createApp({ store: seniorStore, runtime: "node", storage: "sqlite" });
    const seniorInstantRes = await seniorApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "另家公司 资深 AI 产品总监 北京 负责 AI 产品战略规划、需求分析与跨团队推进，具备 8 年以上产品经验。" }),
    });
    const seniorInstant = await seniorInstantRes.json() as any;
    expect(seniorInstant.bucket).toBe("uncertain");
    expect(seniorInstant.risk_flags.join("\n")).toContain("高管/总监级岗位");

    const scheduleStore = newStore();
    const scheduleApp = createApp({ store: scheduleStore, runtime: "node", storage: "sqlite" });
    await saveRecord(scheduleStore, { type: "profile", data: { target: "AI产品经理", degree: "本科", grad_year: "2027", screening_rules: { work_schedule: "prefer_double_rest", allow_review_categories: ["schedule_ambiguous"] } } }, ctx());
    await saveRecord(scheduleStore, { type: "memory", data: { kind: "project", title: "产品项目", body: "负责 AI 产品设计、LLM 应用与 PRD 交付", confirmed: true } }, ctx());
    const scheduleRes = await scheduleApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某公司 AI产品经理实习生 北京 负责 AI 产品需求分析、PRD 与产品设计，结合大模型能力推进落地；周末双休，也提到大小周轮换；2027届实习。 https://jobs.bytedance.com/campus/sched" }),
    });
    const scheduleInstant = await scheduleRes.json() as any;
    expect(scheduleInstant.bucket).toBe("focus_today");
    const scheduleJob = await saveRecord(scheduleStore, { type: "job", data: { company: "某公司", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.bytedance.com/campus/sched-batch", jd: "负责 AI 产品需求分析、PRD 与产品设计，结合大模型能力推进落地；周末双休，也提到大小周轮换；2027届实习。" } }, ctx());
    const scheduleBatch = await runZeroTokenJobTriage(scheduleStore, { today: "2026-12-25" });
    const scheduleBatchItem = [...scheduleBatch.focus_today, ...scheduleBatch.worth_eval, ...scheduleBatch.uncertain, ...scheduleBatch.low_priority].find((item) => item.job_id === scheduleJob.record.id)!;
    expect(scheduleBatchItem.bucket).toBe("focus_today");
    expect(scheduleBatchItem.review_reasons).toContain("schedule_ambiguous");
  });

  it("placeholder company names never collide in dedupe signatures", async () => {
    const store = newStore();
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发", confirmed: true } }, ctx());
    const a = await saveRecord(store, { type: "job", data: { company: "待确认公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.alpha.com/1", jd: "负责 Go 后端服务开发，2027届实习；周末双休。" } }, ctx());
    const b = await saveRecord(store, { type: "job", data: { company: "未知公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.beta.com/2", jd: "负责 Go 后端服务开发，2027届实习；周末双休。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const byId = new Map(all.map((item) => [item.job_id, item]));
    for (const record of [a, b]) {
      const item = byId.get(record.record.id)!;
      expect(item.bucket).not.toBe("low_priority");
      expect(item.duplicate_of_job_id).toBeNull();
      expect(item.risk_flags.join("\n")).not.toContain("重复");
    }
  });

  it("schedule conflicts are soft-reviewed under prefer_double_rest, and monthly posting salary beats allowance lines", async () => {
    const store = newStore();
    await saveRecord(store, {
      type: "profile",
      data: {
        target: "AI产品经理 / 后端实习生",
        degree: "本科",
        grad_year: "2027",
        screening_rules: { work_schedule: "prefer_double_rest", min_monthly_salary: 12000 },
      },
    }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "产品项目", body: "负责 AI 产品需求分析与 PRD 交付", confirmed: true } }, ctx());
    const conflicted = await saveRecord(store, { type: "job", data: { company: "冲突公司", title: "AI产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/sched-conflict", jd: "负责 AI 产品需求分析、PRD 撰写与产品设计；周末双休，也提到大小周轮换。" } }, ctx());
    const monthly = await saveRecord(store, { type: "job", data: { company: "月度薪资公司", title: "AI产品经理实习生", city: "北京", status: "saved", posting: { salary: "15-25K" }, url: "https://jobs.example.com/monthly", jd: "负责 AI 产品需求分析、PRD 撰写与产品设计；\n福利待遇：餐补 200元/天；周末双休。" } }, ctx());
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority];
    const byId = new Map(all.map((item) => [item.job_id, item]));
    const conflictItem = byId.get(conflicted.record.id)!;
    expect(conflictItem.bucket).toBe("uncertain");
    expect(conflictItem.review_reasons).toContain("schedule_ambiguous");
    expect(conflictItem.risk_flags.join("\n")).toContain("作息表述冲突");
    const monthlyItem = byId.get(monthly.record.id)!;
    expect(monthlyItem.bucket).not.toBe("uncertain");
    expect(monthlyItem.bucket).not.toBe("low_priority");
    expect(monthlyItem.salary_parsed).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
  });

  it("five benchmark titles reach worth_eval and golden retention set has zero low_priority", async () => {
    const store = newStore();
    await saveRecord(store, { type: "profile", data: { target: "AI产品经理 / 后端实习生", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "评测项目", body: "搭建评测集与 Agent 工具链 Go 服务端", confirmed: true } }, ctx());
    const benchmark = [
      ["A公司", "AIGC产品经理实习生", "负责 AIGC 产品需求分析、PRD 撰写与产品设计，熟悉大模型与 AI Agent；本科及以上；周末双休；2027届实习。"],
      ["B公司", "AI PM Intern", "负责 AI 产品需求分析、产品设计与 PRD；本科/硕士；周末双休；2027届实习；英语沟通。"],
      ["C公司", "大模型产品实习生", "负责大模型产品需求分析、产品设计、评测体系与 Agent 工具链落地；本科及以上，周末双休，2027届实习。"],
      ["D公司", "服务端研发实习生（Golang）", "负责 Go 后端服务端研发，熟悉高并发、存储与消息队列；本科及以上，周末双休，2027届实习。"],
      ["美团", "美团产品经理", "负责产品需求分析、PRD 撰写、产品设计与数据复盘；本科及以上，周末双休，2027届实习。"],
    ];
    const golden = [
      ["G1", "成长型产品管培生", "面向应届生的轮岗培养项目，参与产品、运营与用户研究，逐步承担独立模块。"],
      ["G2", "管理培训生", "轮岗学习业务与产品流程，参与需求分析与项目推进，获得系统培养。"],
      ["G3", "AI Native Builder", "参与 AI 原生应用探索、需求梳理与原型搭建，喜欢动手解决问题。"],
      ["G4", "商业化产品经理", "负责商业化产品需求分析与方案设计，推动产品迭代和跨团队协作交付。"],
      ["G5", "AI 销售赋能产品经理", "负责销售赋能工具的产品规划与需求分析，沉淀销售流程最佳实践。"],
      ["G6", "售前解决方案工程师", "面向客户梳理技术方案，配合售前完成方案设计与交付验证。"],
      ["G7", "后端工程师（Go-to-Market 平台）", "负责 Go 服务端研发与平台稳定性建设，支持业务团队上线。"],
      ["G8", "MVP Engineer", "负责核心功能快速验证与后端服务开发，参与架构设计和性能优化。"],
      ["G9", "研发工程师（Vitamin C 数据平台）", "负责数据处理服务与接口研发，参与分布式任务与存储优化。"],
      ["G10", "R&D Engineer", "负责研发工具链与服务端组件开发，参与代码审查与质量改进。"],
    ];
    const jobs = [...benchmark, ...golden].map(([company, title, jd], index) =>
      saveRecord(store, { type: "job", data: { company, title, city: "北京", status: "saved", url: `https://jobs.example.com/bench/${index}`, jd } }, ctx()));
    const records = await Promise.all(jobs);
    const out = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = new Map([...out.focus_today, ...out.worth_eval, ...out.uncertain, ...out.low_priority].map((item) => [item.job_id, item]));
    for (const record of records.slice(0, benchmark.length)) {
      const item = all.get(record.record.id)!;
      expect(["focus_today", "worth_eval"], `${item.title}: ${item.bucket}/${item.triage_score}`).toContain(item.bucket);
      expect(item.triage_score).toBeGreaterThanOrEqual(55);
    }
    for (const record of records.slice(benchmark.length)) {
      const item = all.get(record.record.id)!;
      expect(item.bucket, `${item.title}: ${item.triage_score} ${item.risk_flags.join("|")}`).not.toBe("low_priority");
    }
  });
});

describe("Module C HTTP contract, seed fix and instant triage hygiene", () => {
  it("seedSampleCareerWorkspace links job_id inside data, and preview performs zero writes with PUT parity", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const seeded = await app.request("/api/agent/demo/seed", { method: "POST" });
    expect(seeded.status).toBe(200);
    const jobs = await store.all("job");
    const events = await store.all("event");
    const ant = jobs.find((job) => String(job.company).includes("蚂蚁"));
    const mihoyo = jobs.find((job) => String(job.company).includes("米哈游"));
    expect(events.find((event) => String(event.title).includes("蚂蚁"))?.job_id).toBe(ant?.id);
    expect(events.find((event) => String(event.title).includes("米哈游"))?.job_id).toBe(mihoyo?.id);

    const strictRules = {
      daily_focus_limit: 2,
      min_monthly_salary: 20000,
      min_daily_intern_salary: null,
      work_schedule: "require_double_rest",
      candidate_degree: "bachelor",
      max_intern_days_per_week: 3,
      min_company_size: 500,
      preferred_cities: ["北京", "上海"],
      excluded_terms: ["外包"],
    };
    const before = await snapshot(store);
    const previewRes = await app.request("/api/agent/triage/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ screening_rules: strictRules, target_roles: ["AI产品经理", "后端实习生"] }),
    });
    expect(previewRes.status).toBe(200);
    const previewBody = await previewRes.json() as any;
    expect(previewBody.current).toBeTruthy();
    expect(previewBody.preview).toBeTruthy();
    expect(previewBody.diff.bucket_deltas).toBeTruthy();
    expect(previewBody.diff.moved.length).toBeGreaterThan(0);
    expect((await snapshot(store))).toBe(before);

    const putRes = await app.request("/api/agent/triage/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ screening_rules: strictRules, target_roles: ["AI产品经理", "后端实习生"], preferred_cities: ["北京", "上海"] }),
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json() as any;
    expect(putBody.screening_rules).toMatchObject({ min_monthly_salary: 20000, work_schedule: "require_double_rest", candidate_degree: "bachelor" });
    expect(putBody.triage).toBeTruthy();
    expect(JSON.stringify(previewBody.preview)).toBe(JSON.stringify(putBody.triage));
    const afterGet = await (await app.request("/api/agent/triage")).json() as any;
    expect(JSON.stringify(afterGet)).toBe(JSON.stringify(putBody.triage));
    expect((await store.first("profile"))?.target).toContain("AI产品经理");
    expect((await store.first("profile"))?.city).toContain("北京");

    const limitRes = await app.request("/api/agent/triage/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ daily_focus_limit: 1, screening_rules: { ...strictRules, daily_focus_limit: 3 } }),
    });
    expect(limitRes.status).toBe(200);
    const limitBody = await limitRes.json() as any;
    expect(limitBody.screening_rules.daily_focus_limit).toBe(1);
    const limitGet = await (await app.request("/api/agent/triage")).json() as any;
    expect(limitGet.daily_focus_limit).toBe(1);
    expect(limitGet.hint).toBeNull();

    // 顶层 preferred_cities / daily_focus_limit 覆盖嵌套规则时，preview 仍与 PUT 保存后逐字一致。
    const overrideBody = {
      screening_rules: { ...strictRules, preferred_cities: ["上海"], daily_focus_limit: 3 },
      preferred_cities: ["北京"],
      daily_focus_limit: 2,
      target_roles: ["AI产品经理"],
    };
    const overridePreview = await (await app.request("/api/agent/triage/preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(overrideBody),
    })).json() as any;
    const overridePut = await app.request("/api/agent/triage/rules", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(overrideBody),
    });
    expect(overridePut.status).toBe(200);
    const overridePutBody = await overridePut.json() as any;
    expect(overridePutBody.screening_rules.preferred_cities).toEqual(["北京"]);
    expect(overridePutBody.triage.daily_focus_limit).toBe(2);
    expect(JSON.stringify(overridePreview.preview)).toBe(JSON.stringify(overridePutBody.triage));

    // 显式清空 target_roles / preferred_cities：preview 与保存都清空，不再回退旧值。
    const clearBody = {
      screening_rules: { ...strictRules, preferred_cities: [], excluded_terms: [] },
      target_roles: [],
      preferred_cities: [],
    };
    const clearPreview = await (await app.request("/api/agent/triage/preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(clearBody),
    })).json() as any;
    const clearPut = await app.request("/api/agent/triage/rules", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(clearBody),
    });
    expect(clearPut.status).toBe(200);
    const clearPutBody = await clearPut.json() as any;
    expect(JSON.stringify(clearPreview.preview)).toBe(JSON.stringify(clearPutBody.triage));
    const clearedProfile = await store.first("profile");
    expect(clearedProfile?.target).toBe("");
    expect(clearedProfile?.city).toBe("");
    expect(JSON.stringify(clearPreview.preview)).toBe(JSON.stringify(await (await app.request("/api/agent/triage")).json()));

    // PUT 支持扁平顶层规则体（不带 screening_rules 包裹）；preview 必须使用同一规则解释并逐字一致。
    const flatBody = { min_monthly_salary: 25000 };
    const flatPreview = await (await app.request("/api/agent/triage/preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(flatBody),
    })).json() as any;
    const flatPut = await app.request("/api/agent/triage/rules", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(flatBody),
    });
    expect(flatPut.status).toBe(200);
    const flatPutBody = await flatPut.json() as any;
    expect(flatPreview.preview.screening_rules.min_monthly_salary).toBe(25000);
    expect(flatPutBody.screening_rules.min_monthly_salary).toBe(25000);
    expect(JSON.stringify(flatPreview.preview)).toBe(JSON.stringify(flatPutBody.triage));

    const forbidden = await app.request("/api/agent/triage/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-offeru-actor": "Agent" },
      body: JSON.stringify({ screening_rules: strictRules }),
    });
    expect(forbidden.status).toBe(403);
  });

  it("PUT rules records an undoable profile change and undo restores prior rules", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    expect((await app.request("/api/agent/demo/seed", { method: "POST" })).status).toBe(200);
    const beforeProfile = await store.first("profile");
    const putRes = await app.request("/api/agent/triage/rules", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ screening_rules: { min_monthly_salary: 22000, work_schedule: "require_double_rest", preferred_cities: ["上海"] }, target_roles: ["后端实习生"], preferred_cities: ["上海"] }),
    });
    expect(putRes.status).toBe(200);
    const row = (await store.changes(20)).find((change) => change.type === "profile" && change.undone_at === null);
    expect(row).toBeTruthy();
    expect(row!.actor).toBe("你");
    const after = row!.after as Record<string, unknown>;
    const before = row!.before as Record<string, unknown> | null;
    expect(after.screening_rules).toMatchObject({ min_monthly_salary: 22000, preferred_cities: ["上海"] });
    expect(after.target).toBe("后端实习生");
    expect(before?.target).toBe(beforeProfile?.target);
    const undoRes = await app.request("/api/tools/undo", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ change_id: row!.id }),
    });
    expect(undoRes.status).toBe(200);
    const restored = await store.first("profile");
    expect(restored?.target).toBe(beforeProfile?.target);
    expect(restored?.screening_rules).toBeUndefined();
    const report = await (await app.request("/api/agent/triage")).json() as any;
    expect(report.screening_rules.min_monthly_salary).toBeNull();
  });

  it("add_job skip_llm fetches JD without calling the configured model", async () => {
    const store = newStore();
    let llmCalls = 0;
    const html = `<html><head><title>后端开发实习生 - Acme招聘</title></head><body><main><h1>后端开发实习生</h1><p>${"负责 Go 后端服务开发与接口优化，本科及以上，2027届实习，周末双休。".repeat(8)}</p></main></body></html>`;
    const fakeFetch = (async () => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as unknown as typeof fetch;
    const app = createApp({
      store, runtime: "node", storage: "sqlite", fetch: fakeFetch,
      llm: () => ({ async chat() { llmCalls += 1; return "{}"; } } as never),
    });
    const res = await app.request("/api/tools/add_job", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "https://jobs.example.com/enrich-skip-llm", skip_llm: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.record.jd).toContain("负责 Go 后端服务开发");
    expect(llmCalls).toBe(0);
  });

  it("instant triage does not pollute job.score, detects UTM duplicates, keeps preference memory out of diff and company hosts honest", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    const rich = await instant({ text: "字节跳动 后端开发实习生（杭州）https://jobs.bytedance.com/campus/123 熟悉 Go Python AI Agent 高并发，2027 届实习。", save: true });
    expect(rich.signal_level).toBe("none");
    expect(rich.hint).toBe("已按 JD 信号秒测，建档后可对照个人经历精准打分");
    expect(rich.triage_score).toBeGreaterThanOrEqual(80);
    const saved = await store.get("job", rich.saved_job_id);
    expect(saved?.score).toBeUndefined();
    expect(saved?.triage_score).toBeGreaterThanOrEqual(80);

    const dupTarget = (await saveRecord(store, { type: "job", data: { company: "某公司", title: "后端开发实习生", city: "杭州", status: "saved", url: "https://jobs.example.com/p/1?utm_source=share", jd: "Go Python AI Agent 高并发 校招实习" } }, ctx())).record;
    const dup = await instant({ text: "某公司 后端开发实习生 杭州 https://jobs.example.com/p/1?utm_source=other", save: false });
    expect(dup.duplicate_job_id).toBe(dupTarget.id);

    const mihoyo = await instant({ text: "https://mihoyo.jobs.feishu.cn/campus/position/888 产品实习生 负责大模型产品设计" });
    expect(mihoyo.company).toBe("米哈游");
    expect(mihoyo.company).not.toBe("字节跳动");
    const shixi = await instant({ text: "https://www.shixiseng.com/intern/abc 产品实习生 负责需求分析" });
    expect(shixi.company).not.toBe("SHIXISENG");

    await saveRecord(store, { type: "memory", data: { kind: "preference", title: "求职偏好：不看外包", body: "不看外包，优先 AI 产品", confirmed: true } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "experience", title: "实习经历", body: "搭建评测数据集并落地 Agent 工具链，延迟下降 30%。", confirmed: true } }, ctx());
    const diff = await instant({ text: "百度 AIGC产品经理实习生 北京 熟悉大模型评测与 Agent 工具链" });
    expect(diff.resume_diff_preview.before_line).toContain("搭建评测数据集");
    expect(diff.resume_diff_preview.after_line).not.toContain("不看外包");
    expect(diff.resume_diff_preview.evidence_badge).toContain("经历");
  });

  it("instant triage cleans title/company, detects same-city duplicates, and applies unrelated/outsource/saved-rule gates", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (text: string) => (await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
    })).json()) as any;

    const chef = await instant("餐厅厨师长\n负责后厨管理与菜品研发，有3年以上连锁餐饮经验。");
    expect(chef.company).toBe("待确认公司");
    expect(chef.title).toBe("餐厅厨师长");
    expect(chef.signal_level).toBe("none");
    expect(chef.bucket).toBe("uncertain");
    expect(chef.triage_score).toBeLessThan(55);

    const senior = await instant("某公司 资深 AI 产品总监 北京 负责产品战略");
    expect(senior.title).toContain("产品总监");
    expect(senior.bucket).toBe("uncertain");
    expect(senior.risk_flags.join("\n")).toContain("高管/总监级岗位，请确认职级匹配");

    const outsource = await instant("某科技 后端开发实习生 北京 驻场外包 2027届实习");
    expect(outsource.triage_score).toBeLessThan(55);
    expect(outsource.bucket).not.toBe("focus_today");
    expect(outsource.risk_flags.join("\n")).toContain("外包");

    const target = (await saveRecord(store, { type: "job", data: { company: "某司", title: "后端开发实习生", city: "上海", status: "saved", url: "https://jobs.example.com/same-city", jd: "负责后端开发" } }, ctx())).record;
    const parsed = await instant("某司 后端开发实习生 上海 2027届实习");
    expect(parsed.company).toBe("某司");
    expect(parsed.title).toBe("后端开发实习生");
    expect(parsed.duplicate_job_id).toBe(target.id);
    const otherCity = await instant("某司 后端开发实习生 北京 2027届实习");
    expect(otherCity.duplicate_job_id).toBeNull();

    await saveRecord(store, { type: "profile", data: { screening_rules: { min_monthly_salary: 20000, work_schedule: "require_double_rest", excluded_terms: ["外包"] } } }, ctx());
    const rejected = await instant("某科技 后端开发实习生 北京 薪资：8k-12k，外包驻场，单休，2027届实习");
    expect(rejected.signal_level).toBe("partial");
    expect(rejected.bucket).toBe("low_priority");
    expect(rejected.triage_score).toBeLessThan(55);
    expect(rejected.risk_flags.join("\n")).toContain("月薪上限 12000 低于底线 20000");

    const straddle = await instant("某科技 后端开发实习生 北京 薪资：15K-25K，双休，2027届实习");
    expect(straddle.bucket).toBe("uncertain");
    expect(straddle.risk_flags.join("\n")).toContain("跨过底线 20000");
  });

  it("instant triage matches batch semantics for body exclusions, non-junior seniority and master-resume fallback", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    await saveRecord(store, {
      type: "profile",
      data: { target: "后端实习生", degree: "本科", grad_year: "2027", screening_rules: { excluded_terms: ["外包"] } },
    }, ctx());
    await saveRecord(store, { type: "doc", data: {
      kind: "resume",
      title: "主简历",
      resume: { sections: [{ type: "project", title: "项目经历", items: [{ title: "订单服务", bullets: ["用 Go 重构订单服务，接口延迟下降 40%"] }] }] },
    } }, ctx());
    const bodyOnly = await instant({ text: "某科技 后端开发实习生 北京 负责后端开发，部分项目会与外包团队协作，薪资：25-35K，周末双休，2027届实习。" });
    expect(bodyOnly.resume_diff_preview.before_line).toContain("重构订单服务");
    expect(bodyOnly.resume_diff_preview.evidence_badge).toContain("主简历");
    expect(bodyOnly.risk_flags.join("\n")).toContain("正文提及排除偏好「外包」（待复核）");
    expect(bodyOnly.bucket).not.toBe("low_priority");
    const titleHit = await instant({ text: "外包科技 后端开发实习生 北京 2027届实习 负责后端开发" });
    expect(titleHit.risk_flags.join("\n")).toContain("命中排除偏好「外包」");
    expect(titleHit.bucket).toBe("low_priority");

    const juniorSenior = await instant({ text: "某公司 资深 AI 产品总监 北京 负责产品战略" });
    expect(juniorSenior.bucket).toBe("low_priority");

    const experiencedStore = newStore();
    const experiencedApp = createApp({ store: experiencedStore, runtime: "node", storage: "sqlite" });
    await saveRecord(experiencedStore, { type: "profile", data: { target: "后端工程师", degree: "本科", grad_year: "2018", stage: "社招" } }, ctx());
    const expRes = await experiencedApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某公司 后端开发工程师 北京 负责服务端开发，要求5年以上相关工作经验。" }),
    });
    const expInstant = await expRes.json() as any;
    expect(expInstant.bucket).not.toBe("low_priority");
    expect(expInstant.risk_flags.join("\n")).not.toContain("资历门槛明显高于");
    await saveRecord(experiencedStore, { type: "job", data: { company: "某公司", title: "后端开发工程师", city: "北京", status: "saved", url: "https://jobs.example.com/exp", jd: "负责服务端开发，要求5年以上相关工作经验。" } }, ctx());
    const expBatch = await runZeroTokenJobTriage(experiencedStore, { today: "2026-12-25" });
    const expItem = [...expBatch.focus_today, ...expBatch.worth_eval, ...expBatch.uncertain, ...expBatch.low_priority][0];
    expect(expItem.bucket).not.toBe("low_priority");
  });

  it("instant triage enforces negotiable salary, rules-city precedence, Go idiom boundaries and labeled titles", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const instant = async (body: Record<string, unknown>) => {
      const res = await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    await saveRecord(store, {
      type: "profile",
      data: {
        target: "AI产品经理",
        city: "北京",
        degree: "本科",
        grad_year: "2027",
        screening_rules: { min_monthly_salary: 32000, preferred_cities: ["上海"], work_schedule: "prefer_double_rest" },
      },
    }, ctx());
    const negotiable = await instant({ text: "某公司 AI产品经理实习生 北京 负责 AI 产品需求分析、PRD 与产品设计；薪资：面议，年终奖 2-3万；周末双休；2027届实习。" });
    expect(negotiable.bucket).not.toBe("low_priority");
    expect(negotiable.risk_flags.join("\n")).not.toContain("月薪上限");
    expect(negotiable.risk_flags.join("\n")).toContain("面议表述需人工换算");
    expect(negotiable.matched_signals.join("\n")).not.toContain("目标城市吻合（北京）");
    const goLive = await instant({ text: "某公司 产品经理实习生 负责 Go-live 上线发布流程与产品需求分析，2027届实习" });
    expect(goLive.extracted_skills).not.toContain("Go");
    const conflict = await instant({ text: "某公司 AI产品经理实习生 北京 负责 AI 产品需求分析与产品设计；周末双休，也提到大小周轮换；2027届实习。" });
    expect(conflict.bucket).toBe("uncertain");
    expect(conflict.risk_flags.join("\n")).toContain("作息表述冲突");

    const labeledStore = newStore();
    const labeledApp = createApp({ store: labeledStore, runtime: "node", storage: "sqlite" });
    const labeledInstant = async (body: Record<string, unknown>) => {
      const res = await labeledApp.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return await res.json() as any;
    };
    const first = await labeledInstant({ save: true, text: "某科技\n岗位名称：后端开发实习生\n工作地点：北京\n岗位职责：负责 Go 后端服务研发，2027届实习。" });
    expect(first.title).toBe("后端开发实习生");
    expect(first.company).toBe("某科技");
    const second = await labeledInstant({ text: "某科技\n岗位名称：AI产品经理实习生\n工作地点：北京\n岗位职责：负责 AI 产品设计，2027届实习。" });
    expect(second.title).toBe("AI产品经理实习生");
    expect(second.duplicate_job_id).toBeNull();
  });

  it("batch delete shares op id and one undo restores the whole batch", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const post = async (name: string, body: unknown) => {
      const res = await app.request(`/api/tools/${name}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as any };
    };
    const a = await post("save", { type: "job", data: { company: "A", title: "T1", status: "saved" } });
    const b = await post("save", { type: "job", data: { company: "B", title: "T2", status: "saved" } });
    const d1 = await post("delete", { type: "job", id: a.body.record.id, batch: "bulk-test" });
    const d2 = await post("delete", { type: "job", id: b.body.record.id, batch: "bulk-test" });
    expect([d1.status, d2.status]).toEqual([200, 200]);
    const deletes = (await store.changes(20)).filter((row) => row.op === "bulk-test");
    expect(deletes).toHaveLength(2);
    const undo = await post("undo", { change_id: d1.body.change_id });
    expect(undo.status).toBe(200);
    expect((await store.all("job")).map((job) => job.company).sort()).toEqual(["A", "B"]);
  });

  it("Round-12: non-salary prose ranges and bonus-prefixed salary lines parse safely", () => {
    for (const jd of [
      "薪资福利完善，团队已服务 1000-5000 家企业",
      "薪资：有竞争力，已有 5000-8000 名员工",
      "薪资：优厚，公司已开设 1000-2000 家门店",
    ]) {
      const parsed = parseSalaryMonthlyRange(extractLabeledSalaryText("", jd));
      expect(parsed.minMonthly, jd).toBeNull();
      expect(parsed.maxMonthly, jd).toBeNull();
    }
    for (const jd of ["薪资：底薪+奖金 15-25K", "薪资：基本工资+绩效奖金 15000-25000元/月"]) {
      const parsed = parseSalaryMonthlyRange(extractLabeledSalaryText("", jd));
      expect(parsed.unit, jd).toBe("monthly");
      expect(parsed.minMonthly, jd).toBeGreaterThanOrEqual(15000);
      expect(parsed.maxMonthly, jd).toBeGreaterThanOrEqual(25000);
    }
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资 150000/年")).unit).toBe("annual");
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪 15000/年")).unit).toBe("annual");
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪 10-15万"))).toMatchObject({ unit: "monthly", minMonthly: 100000, maxMonthly: 150000 });
  });

  it("Round-12: intern-day preference variants and Chinese numerals are honored", () => {
    for (const jd of [
      "每周可出勤5天（优先考虑）",
      "每周5天到岗者优先",
      "每周5天为佳",
      "每周5天最佳",
      "每周5天，优先考虑",
      "全勤最佳",
    ]) {
      expect(parseInternDaysPerWeek(jd), jd).toBeNull();
    }
    expect(parseInternDaysPerWeek("每周五天")).toBe(5);
    expect(parseInternDaysPerWeek("每周至少四天")).toBe(4);
  });

  it("Round-12: seniority hard guard uses intern word boundaries and expiry ignores active labels/footers", () => {
    expect(isSeniorMismatch("Director of Internal Audit", "要求10年以上审计经验", true)).toBe(true);
    expect(isSeniorMismatch("Director, International Sales", "要求10年以上经验", true)).toBe(true);
    expect(isSeniorMismatch("Backend Intern", "2027届实习，本科及以上", true)).toBe(false);

    expect(isJobExpiredText("招聘截止\n有意向者请尽快投递简历").expired).toBe(false);
    expect(isJobExpiredText("招聘截止\n我们欢迎你的加入").expired).toBe(false);
    expect(isJobExpiredText("招聘截止\n符合条件者请于6月30日前投递").expired).toBe(false);
    expect(isJobExpiredText("相似职位 1. 高级后端开发工程师（Golang） 已招满").expired).toBe(false);
    expect(assessLead("招聘截止\n有意向者请尽快投递简历", "2026-12-25", "2026-12-25").status).not.toBe("stale");
    expect(isJobExpiredText("已经招满").expired).toBe(true);
    expect(isJobExpiredText("Position: Closed").expired).toBe(true);
    expect(isJobExpiredText("Applications for this position are closed").expired).toBe(true);
    expect(isJobExpiredText("个别岗位已招满，其余岗位继续招聘").expired).toBe(false);
  });

  it("Round-12: degree, excluded negation, low-info heading, company size and company detection edges", () => {
    expect(parseRequiredDegree("学历不限，硕士优先")).toEqual({ required: "none", preferred: "master" });
    expect(parseRequiredDegree("本科及以上学历硕士优先")).toEqual({ required: "bachelor", preferred: "master" });
    expect(parseRequiredDegree("硕士优先有经验者优先")).toEqual({ required: "none", preferred: "master" });
    expect(matchesExcludedTermNonNegated("严禁外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("谢绝外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("不接收外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("without any outsourcing", "outsourcing")).toBe(false);
    expect(matchesExcludedTermNonNegated("piano outsourcing", "outsourcing")).toBe(true);
    expect(isLowInformationJd("任职要求")).toBe(true);
    expect(isLowInformationJd("岗位职责：任职要求：")).toBe(true);
    expect(isLowInformationJd("任职要求：熟悉 Go 后端服务开发、分布式与高并发系统设计。")).toBe(false);
    expect(parseCompanyMaxSize("公司规模：50人")).toBe(50);
    expect(parseCompanyMaxSize("公司人数：9999人")).toBe(9999);
    expect(detectCompanySmart("招聘公司：甲科技 后端开发实习生", "")).not.toBe("招聘公司");
    expect(extractPreferredCities("深圳·南山")).toEqual(["深圳"]);
    expect(extractPreferredCities("广东省·深圳市")).toEqual(["深圳"]);
    expect(normalizeCity("上海 浦东新区")).toBe("上海");
    expect(normalizeScreeningRules({ preferred_cities: ["北京、上海、广州、深圳、杭州、南京、苏州、成都"] }).preferred_cities)
      .toEqual(["北京", "上海", "广州", "深圳", "杭州", "南京", "苏州", "成都"]);
    expect(cityMatchesPreferred("上海", ["北京/上海"])).toBe(true);
    expect(detectTitleSmart("岗位名称：后端开发实习生 北京", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("后端开发实习生-北京", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("Reports to Engineering Manager", "")).not.toBe("Reports to Engineering Manager");
    expect(detectCompanySmart("北京 朝阳 后端开发实习生", "")).toBe("待确认公司");
    expect(detectCompanySmart("【北京朝阳】甲科技 后端开发实习生", "")).toBe("甲科技");
    expect(detectCompanySmart("【热门推荐】甲科技 后端开发实习生", "")).toBe("甲科技");
    expect(detectCompanySmart("公司：甲科技 增长黑客", "")).toBe("甲科技");
    expect(detectCompanySmart("某公司", "https://notbytedance.com/jobs/1")).not.toBe("字节跳动");
    expect(parseWorkSchedule("单休/双休")).toMatchObject({ status: "alternate_rest" });
    expect(parseWorkSchedule("上六休一")).toMatchObject({ status: "single_rest" });
    expect(parseWorkSchedule("上五休二")).toMatchObject({ status: "double_rest" });
    expect(parseWorkSchedule("每周休两天")).toMatchObject({ status: "double_rest" });
    expect(parseWorkSchedule("没办法双休").status).not.toBe("double_rest");
  });

  it("Round-12: batch salary/intern P1 repros no longer hard-reject and instant/batch domain hits align", async () => {
    const salaryStore = newStore();
    await saveRecord(salaryStore, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 15000 } } }, ctx());
    const proseJob = await saveRecord(salaryStore, { type: "job", data: { company: "某科技", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/prose-range", jd: "负责 Go 后端服务开发；薪资福利完善，团队已服务 1000-5000 家企业；周末双休；2027届实习。" } }, ctx());
    const salaryReport = await runZeroTokenJobTriage(salaryStore, { today: "2026-12-25" });
    const proseItem = [...salaryReport.focus_today, ...salaryReport.worth_eval, ...salaryReport.uncertain, ...salaryReport.low_priority].find((x) => x.job_id === proseJob.record.id)!;
    expect(proseItem.bucket).not.toBe("low_priority");
    expect(proseItem.salary_parsed).toBeNull();

    const bonusStore = newStore();
    await saveRecord(bonusStore, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    const bonusJob = await saveRecord(bonusStore, { type: "job", data: { company: "某科技", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/bonus-range", jd: "负责 Go 后端服务开发；薪资：底薪+奖金 15-25K；周末双休；2027届实习。" } }, ctx());
    const bonusReport = await runZeroTokenJobTriage(bonusStore, { today: "2026-12-25" });
    const bonusItem = [...bonusReport.focus_today, ...bonusReport.worth_eval, ...bonusReport.uncertain, ...bonusReport.low_priority].find((x) => x.job_id === bonusJob.record.id)!;
    expect(bonusItem.bucket).toBe("uncertain");
    expect(bonusItem.review_reasons).toContain("salary_ambiguous");

    const internStore = newStore();
    await saveRecord(internStore, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { max_intern_days_per_week: 3 } } }, ctx());
    const internJob = await saveRecord(internStore, { type: "job", data: { company: "某科技", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/intern-pref", jd: "负责 Go 后端服务开发；每周可出勤5天（优先考虑）；薪资：20-30K；周末双休；2027届实习。" } }, ctx());
    const internReport = await runZeroTokenJobTriage(internStore, { today: "2026-12-25" });
    const internItem = [...internReport.focus_today, ...internReport.worth_eval, ...internReport.uncertain, ...internReport.low_priority].find((x) => x.job_id === internJob.record.id)!;
    expect(internItem.bucket).not.toBe("low_priority");

    const parityStore = newStore();
    const parityApp = createApp({ store: parityStore, runtime: "node", storage: "sqlite" });
    await saveRecord(parityStore, { type: "profile", data: { target: "产品经理", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(parityStore, { type: "memory", data: { kind: "skill", title: "数据分析", tags: ["数据分析"], body: "数据分析与指标体系", confirmed: true } }, ctx());
    const parityJd = "某科技 数据分析师 北京 负责数据分析、数据看板与指标体系建设，支持增长与商业化决策，熟练使用 SQL 与 Python，2027届实习。https://jobs.bytedance.com/campus/1";
    const parityJob = await saveRecord(parityStore, { type: "job", data: { company: "某科技", title: "数据分析师", city: "北京", status: "saved", url: "https://jobs.bytedance.com/campus/parity-saved", jd: parityJd } }, ctx());
    const parityBatch = await runZeroTokenJobTriage(parityStore, { today: "2026-12-25" });
    const batchItem = [...parityBatch.focus_today, ...parityBatch.worth_eval, ...parityBatch.uncertain, ...parityBatch.low_priority].find((x) => x.job_id === parityJob.record.id)!;
    const parityInst = await (await parityApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: parityJd }),
    })).json() as any;
    expect(parityInst.bucket).toBe(batchItem.bucket);
    expect(["focus_today", "worth_eval"]).toContain(parityInst.bucket);
  });

  it("shared triage engine: identical JD + rules produce identical bucket, score and hard-rule results in batch and instant", async () => {
    const cases = [
      "某科技 后端开发实习生 北京 负责 Go 后端服务开发与高并发系统设计，2027届实习；薪资：8-12K；周末双休。",
      "某科技 后端开发实习生 北京 负责 Go 后端服务开发与高并发系统设计，2027届实习；薪资：15-25K；双休。",
      "某科技 后端开发实习生 北京 负责 Go 后端服务开发与接口优化，2027届实习；薪资：25-35K；周末双休。",
    ];
    const buckets: string[] = [];
    for (const text of cases) {
      const store = newStore();
      await saveRecord(store, {
        type: "profile",
        data: {
          target: "后端实习生",
          city: "北京",
          degree: "本科",
          grad_year: "2027",
          screening_rules: {
            min_monthly_salary: 20000,
            work_schedule: "require_double_rest",
            max_intern_days_per_week: 3,
            min_company_size: 500,
            excluded_terms: ["外包"],
          },
        },
      }, ctx());
      await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "负责 Go 后端服务开发与高并发接口优化", confirmed: true } }, ctx());
      const inst = await runInstantZeroTokenTriage(store, { text }, ctx());
      const saved = await saveRecord(store, {
        type: "job",
        data: {
          company: inst.company,
          title: inst.title,
          city: inst.city,
          url: inst.url,
          jd: text,
          status: "saved",
        },
      }, ctx());
      const report = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const batch = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority]
        .find((item) => item.job_id === saved.record.id)!;
      buckets.push(inst.bucket);
      expect(inst.signal_level, text).toBe(report.signal_level);
      expect(inst.bucket, text).toBe(batch.bucket);
      expect(inst.triage_score, text).toBe(batch.triage_score);
      expect(inst.risk_flags, text).toEqual(batch.risk_flags);
      expect(inst.review_reasons, text).toEqual(batch.review_reasons);
      expect(inst.expired, text).toBe(batch.expired);
      expect(inst.salary_parsed, text).toEqual(batch.salary_parsed);
      expect(inst.schedule_signal, text).toEqual(batch.schedule_signal);
    }
    expect(buckets).toEqual(["low_priority", "uncertain", "focus_today"]);

    const dateStore = newStore();
    await saveRecord(dateStore, { type: "profile", data: { target: "后端工程师", degree: "本科", grad_year: "2022" } }, ctx());
    const early = await runInstantZeroTokenTriage(dateStore, {
      text: "某公司 资深 AI 产品总监 北京 负责产品战略",
    }, { ...ctx(), today: "2021-01-01" });
    const late = await runInstantZeroTokenTriage(dateStore, {
      text: "某公司 资深 AI 产品总监 北京 负责产品战略",
    }, { ...ctx(), today: "2026-12-25" });
    expect(early.bucket).toBe("low_priority");
    expect(late.bucket).toBe("uncertain");
  });

  it("Round-13: English executive titles, company size bounds, intern preference variants and parser edges", async () => {
    for (const title of ["VP of Engineering", "CTO", "Head of Product", "Chief Scientist", "Director of Engineering"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责技术规划，2027届实习。`, "某科技"), title).toBe(title);
    }
    expect(isSeniorMismatch("Director of Internal Audit", "要求10年以上审计经验", true)).toBe(true);
    expect(isSeniorMismatch("Campus Director", "负责校园招聘", true)).toBe(true);
    expect(isSeniorMismatch("Director, Internship Program", "负责实习项目", true)).toBe(true);
    expect(isSeniorMismatch("VP of Internship Development", "负责实习发展", true)).toBe(true);

    expect(parseCompanyMaxSize("公司规模：100人以上")).toBeNull();
    expect(parseCompanyMaxSize("公司规模：100人及以上")).toBeNull();
    expect(parseCompanyMaxSize("公司规模：20人-99人")).toBe(99);
    expect(parseCompanyMaxSize("公司规模：20人至99人")).toBe(99);

    for (const jd of ["每周5天（为佳）", "每周5天到岗为佳", "每周5天，为佳", "每周5天非必须", "每周5天不强制"]) {
      expect(parseInternDaysPerWeek(jd), jd).toBeNull();
    }

    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：月薪+奖金 15-25K"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：工资+绩效奖金 15-25K"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：年终奖 2-3万，底薪 15-25K"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(matchesExcludedTermNonNegated("不会外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("不接受驻场外包", "驻场外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("非驻场外包", "驻场外包")).toBe(false);

    expect(isJobExpiredText("精选岗位 1. 产品经理 已招满").expired).toBe(false);
    expect(isJobExpiredText("部分城市岗位已招满").expired).toBe(false);
    expect(isJobExpiredText("部分业务线岗位已招满").expired).toBe(false);
    expect(isJobExpiredText("PS：相似职位 已招满\n1. 后端 已招满\n2. 产品 已招满").expired).toBe(false);

    expect(detectCompanySmart("【产品】甲科技 后端开发实习生", "")).toBe("甲科技");
    expect(detectCompanySmart("某科技（上海）有限公司 后端开发实习生", "")).toBe("某科技（上海）有限公司");
    expect(detectCompanySmart("Company Name: Acme\nBackend Intern", "")).toBe("Acme");
    expect(detectCompanySmart("北京 望京 后端开发实习生", "")).toBe("待确认公司");
    expect(detectCompanySmart("某公司", "https://jobs.zhiye.com/1")).not.toBe("JOBS");
    expect(detectCompanySmart("某公司", "https://jobs.mokahr.com/1")).not.toBe("JOBS");

    expect(normalizeCity("江苏 苏州")).toBe("苏州");
    expect(normalizeCity("浙江杭州")).toBe("杭州");
    expect(cityMatchesPreferred("浦东新区", ["上海"])).toBe(true);
    expect(extractPreferredCities("不限")).toEqual([]);
    expect(extractPreferredCities("全国")).toEqual([]);

    expect(detectTitleSmart("Director of Engineering", "")).toBe("Director of Engineering");
    expect(detectTitleSmart("Head of Engineering", "")).toBe("Head of Engineering");
    expect(detectTitleSmart("岗位名称：后端开发实习生 杭州/上海", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("后端开发实习生-北京朝阳", "")).toBe("后端开发实习生");
    expect(detectTitleSmart("Work closely with Engineering Manager", "")).not.toContain("Engineering Manager");
  });

  it("Round-13: instant executive titles reject and non-junior executive title still emits seniority risk", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "Go 后端", body: "Go Python 分布式系统与高并发服务设计", confirmed: true } }, ctx());
    const vp = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 VP of Engineering 北京 负责后端架构、团队管理与技术规划，熟悉 Go Python 分布式系统与高并发服务设计，具备跨团队协作与系统稳定性建设经验。" }),
    })).json() as any;
    expect(vp.title).toBe("VP of Engineering");
    expect(vp.bucket).toBe("low_priority");
    expect(vp.risk_flags.join("\n")).toContain("资历门槛明显高于当前校招/实习目标");

    const coldStore = newStore();
    const coldApp = createApp({ store: coldStore, runtime: "node", storage: "sqlite" });
    const coldVp = await (await coldApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 VP of Engineering 北京 负责技术规划与团队管理，熟悉 Go Python https://jobs.bytedance.com/campus/vp" }),
    })).json() as any;
    expect(coldVp.title).toBe("VP of Engineering");
    expect(coldVp.bucket).not.toBe("focus_today");
    expect(coldVp.triage_score).toBeLessThanOrEqual(35);

    const seniorStore = newStore();
    const seniorApp = createApp({ store: seniorStore, runtime: "node", storage: "sqlite" });
    await saveRecord(seniorStore, { type: "profile", data: { target: "后端工程师", city: "北京", degree: "本科", grad_year: "2018", stage: "社招" } }, ctx());
    const audit = await (await seniorApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某公司 Internal Audit Director 北京 负责内部审计与风险管理，要求10年以上经验。" }),
    })).json() as any;
    expect(audit.risk_flags.join("\n")).toContain("高管/总监级岗位");
  });

  it("Round-14: qualified executives, assistants and student-office titles extract and classify correctly", async () => {
    for (const title of [
      "Global Head of Product", "Regional Head of Sales", "Director of Product Management",
      "VP of Product Management", "Chief of Staff", "Chief Information Security Officer",
      "VP of Internship Development",
    ]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责团队管理。`, "某科技"), title).toBe(title);
    }
    expect(detectTitleSmart("某科技 CTO助理 北京", "某科技")).toBe("CTO助理");
    expect(detectTitleSmart("某科技 VP 助理实习生 北京", "某科技")).toBe("VP 助理实习生");
    expect(detectTitleSmart("Partner Solutions Engineer", "")).not.toBe("Partner");
    expect(detectTitleSmart("Partner Development Manager", "")).not.toBe("Partner");
    expect(detectTitleSmart("某科技 Content Creator 北京 负责短视频内容创作。\n汇报对象：VP of Marketing", "某科技")).toBe("Content Creator");
    expect(detectTitleSmart("Working closely with Engineering Manager", "")).not.toContain("Engineering Manager");
    expect(detectTitleSmart("You will partner with Product Manager", "")).not.toBe("partner");

    expect(isSeniorMismatch("Global Head of Product", "", true)).toBe(true);
    expect(isSeniorMismatch("CTO助理", "", true)).toBe(false);
    expect(isSeniorMismatch("CEO助理", "", true)).toBe(false);
    expect(isSeniorMismatch("VP 助理实习生", "", true)).toBe(false);
    expect(isSeniorMismatch("总裁办实习生", "", true)).toBe(false);
    expect(isSeniorMismatch("项目负责人实习生", "", true)).toBe(false);
    expect(isSeniorMismatch("Founder's Office Intern", "", true)).toBe(false);
    expect(isSeniorMismatch("Chief of Staff Intern", "", true)).toBe(false);
    expect(isSeniorMismatch("Campus Director", "", true)).toBe(true);
    expect(isSeniorMismatch("Director, Internship Program", "", true)).toBe(true);
    expect(isSeniorMismatch("VP of Internship Development", "", true)).toBe(true);

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "AI产品经理", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    const head = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 Global Head of Product 北京 负责产品战略与团队管理，熟悉 AI 产品需求分析、PRD 与商业化，具备跨团队协作经验。" }),
    })).json() as any;
    expect(head.title).toBe("Global Head of Product");
    expect(head.bucket).toBe("low_priority");
    expect(head.risk_flags.join("\n")).toContain("资历门槛明显高于当前校招/实习目标");

    const assistant = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 CTO助理 北京 负责会议协调、项目跟进与跨部门沟通，2027届实习。" }),
    })).json() as any;
    expect(assistant.title).toBe("CTO助理");
    expect(assistant.bucket).not.toBe("low_priority");

    const coldStore = newStore();
    const coldApp = createApp({ store: coldStore, runtime: "node", storage: "sqlite" });
    const coldHead = await (await coldApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 Global Head of Product 北京 https://jobs.bytedance.com/campus/gh 熟悉 Go Python AI Agent 高并发，负责产品战略与团队管理。" }),
    })).json() as any;
    expect(coldHead.title).toBe("Global Head of Product");
    expect(coldHead.bucket).not.toBe("focus_today");
    expect(coldHead.triage_score).toBeLessThanOrEqual(35);

    const seniorStore = newStore();
    const seniorApp = createApp({ store: seniorStore, runtime: "node", storage: "sqlite" });
    await saveRecord(seniorStore, { type: "profile", data: { target: "后端工程师", city: "北京", degree: "本科", grad_year: "2018", stage: "社招" } }, ctx());
    const vpInternship = await (await seniorApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 VP of Internship Development 北京 负责实习项目发展与团队管理，熟悉技术规划与跨部门协作。" }),
    })).json() as any;
    expect(vpInternship.risk_flags.join("\n")).toContain("高管/总监级岗位");
    expect(isExecutiveTitle("Campus Director")).toBe(true);
  });

  it("Round-14: salary allowance-before-noun, intern parens, company tags/landmarks, schedule, expiry, city and negation edges", () => {
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：提供 1500 元/月租房补贴，月薪 20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：提供 1000 元/月餐补，月薪 20000-30000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：团建经费 1000-2000元/年"))).toMatchObject({ unit: "unknown", minMonthly: null, maxMonthly: null });

    for (const jd of ["每周5天（到岗为佳）", "每周5天（优先，可议）", "最好每周5天", "每周5天（可协商）"]) {
      expect(parseInternDaysPerWeek(jd), jd).toBeNull();
    }
    expect(parseInternDaysPerWeek("每周4天（5天优先）")).toBe(4);

    for (const text of ["甲科技 后端开发实习生\n【六险一金】\n【弹性工作】", "【产品方向】甲科技 后端开发实习生", "【技术方向】甲科技 后端开发实习生", "【坐标北京】甲科技 后端开发实习生", "【带薪年假】甲科技 后端开发实习生"]) {
      expect(detectCompanySmart(text, ""), text).toBe("甲科技");
    }
    for (const text of ["北京 西二旗 后端开发实习生", "北京 上地 后端开发实习生", "深圳 科技园 后端开发实习生", "成都 天府三街 后端开发实习生"]) {
      expect(detectCompanySmart(text, ""), text).toBe("待确认公司");
    }
    expect(detectCompanySmart("Employer: Acme\nBackend Intern", "")).toBe("Acme");

    expect(parseWorkSchedule("双休但不保证双休").status).not.toBe("double_rest");
    expect(parseWorkSchedule("双休但不能保证双休").status).not.toBe("double_rest");
    expect(parseWorkSchedule("双休但不保证每周双休").status).not.toBe("double_rest");
    expect(parseWorkSchedule("双休（轮班）").status).toBe("shift_uncertain");
    expect(parseWorkSchedule("每周休2天")).toMatchObject({ status: "double_rest" });

    expect(isJobExpiredText("部分城市已招满，其他城市继续招聘").expired).toBe(false);
    expect(isJobExpiredText("个别城市已招满").expired).toBe(false);
    expect(isJobExpiredText("暂无停止招聘计划").expired).toBe(false);
    expect(isJobExpiredText("我们不需要停止招聘").expired).toBe(false);
    expect(isJobExpiredText("负责已下线产品的维护与数据迁移，2027届实习。").expired).toBe(false);
    expect(isJobExpiredText("Applications are now closed").expired).toBe(true);
    expect(isJobExpiredText("Applications have closed").expired).toBe(true);
    expect(isJobExpiredText("Applications for this position are now closed").expired).toBe(true);

    expect(extractPreferredCities("不限城市")).toEqual([]);
    expect(normalizeCity("中国香港")).toBe("香港");
    expect(cityMatchesPreferred("中国香港", ["香港"])).toBe(true);
    expect(cityMatchesPreferred("New York NY", ["纽约"])).toBe(true);
    expect(cityMatchesPreferred("San Francisco CA", ["旧金山"])).toBe(true);
    expect(cityMatchesPreferred("Los Angeles, CA", ["Los Angeles"])).toBe(true);

    expect(matchesExcludedTermNonNegated("不需外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("不得外包", "外包")).toBe(false);
    expect(matchesExcludedTermNonNegated("不打算外包", "外包")).toBe(false);
  });

  it("Round-15: region heads, possessive/office assistants, student office titles and salary/benefit boundaries", async () => {
    for (const title of ["APAC Head of Product", "US Head of Engineering", "EMEA Head of Product", "Greater China Head of Product", "International Head of Product"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责产品规划。`, "某科技"), title).toBe(title);
    }
    expect(isSeniorMismatch("Marketing Head", "", true)).toBe(true);
    expect(isSeniorMismatch("Regional Marketing Head", "", true)).toBe(true);
    for (const title of ["CTO Executive Assistant", "CTO's Assistant", "CTO办公室助理", "CEO办公室实习生"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责会议协调。`, "某科技"), title).toBe(title);
      expect(isSeniorMismatch(title, "", true), title).toBe(false);
    }
    for (const title of ["Founder's Office Summer Intern", "Founder's Office 实习生", "Founder's Office Associate", "Chief of Staff Intern"]) {
      expect(isSeniorMismatch(title, "", true), title).toBe(false);
    }
    expect(detectTitleSmart("Chief of Staff, Intern", "")).toBe("Chief of Staff Intern");
    expect(detectTitleSmart("Chief of Staff (Intern)", "")).toBe("Chief of Staff Intern");
    expect(detectTitleSmart("Founder's Office Summer Intern", "")).toBe("Founder's Office Summer Intern");
    expect(detectTitleSmart("某科技 产品负责人（实习） 北京", "某科技")).toContain("实习");

    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：15000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 15000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：15000元/月-25000元/月 六险一金"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪 20000-30000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 30000 });

    const appStore = newStore();
    const app = createApp({ store: appStore, runtime: "node", storage: "sqlite" });
    await saveRecord(appStore, { type: "profile", data: { target: "AI产品经理", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(appStore, { type: "memory", data: { kind: "project", title: "AI 产品项目", body: "负责产品需求分析与 PRD 撰写，熟悉 AI 产品设计", confirmed: true } }, ctx());
    const head = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 APAC Head of Product 北京 负责产品需求分析与 PRD 撰写，熟悉 AI 产品设计，2027届实习。" }),
    })).json() as any;
    expect(head.title).toBe("APAC Head of Product");
    expect(head.bucket).toBe("low_priority");
    expect(head.risk_flags.join("\n")).toContain("资历门槛明显高于当前校招/实习目标");

    for (const title of ["CTO Executive Assistant", "CTO's Assistant", "CTO办公室助理"]) {
      const res = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `某科技 ${title} 北京 负责会议协调、项目跟进与跨部门沟通，2027届实习。` }),
      })).json() as any;
      expect(res.title, title).toBe(title);
      expect(res.bucket, title).not.toBe("low_priority");
    }
    for (const title of ["产品负责人（实习）", "项目负责人（实习）", "市场负责人（校招）"]) {
      const res = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `某科技 ${title} 北京 负责 AI 产品需求分析、PRD 与产品设计，2027届实习。` }),
      })).json() as any;
      expect(res.bucket, title).not.toBe("low_priority");
    }

    const salaryStore = newStore();
    await saveRecord(salaryStore, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    const hardJob = await saveRecord(salaryStore, { type: "job", data: { company: "薪资公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/salary-no-comma", jd: "负责 Go 后端服务开发，熟悉 Python 分布式系统，2027届实习。薪资：15000元/月 五险一金" } }, ctx());
    const straddleJob = await saveRecord(salaryStore, { type: "job", data: { company: "区间公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/salary-straddle-space", jd: "负责 Go 后端服务开发，熟悉 Python 分布式系统，2027届实习。薪资：15000元/月-25000元/月 六险一金" } }, ctx());
    const salaryReport = await runZeroTokenJobTriage(salaryStore, { today: "2026-12-25" });
    const all = [...salaryReport.focus_today, ...salaryReport.worth_eval, ...salaryReport.uncertain, ...salaryReport.low_priority];
    const hardItem = all.find((x) => x.job_id === hardJob.record.id)!;
    expect(hardItem.bucket).toBe("low_priority");
    expect(hardItem.salary_parsed).toMatchObject({ minMonthly: 15000, maxMonthly: 15000 });
    const straddleItem = all.find((x) => x.job_id === straddleJob.record.id)!;
    expect(straddleItem.bucket).toBe("uncertain");
    expect(straddleItem.review_reasons).toContain("salary_ambiguous");
  });

  it("Round-15: Management Trainee parity, expiry/city/intern preference edges", async () => {
    expect(detectTitleSmart("某公司 Management Trainee 北京 负责后端服务端开发", "某公司")).toBe("Management Trainee");
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "后端项目", body: "Go Python 分布式系统与高并发设计", confirmed: true } }, ctx());
    const traineeText = "某公司 Management Trainee 北京 负责后端服务端开发，熟悉 Go Python 分布式系统与高并发设计，2027届实习。";
    const instantTrainee = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: traineeText }),
    })).json() as any;
    expect(instantTrainee.title).toBe("Management Trainee");
    expect(instantTrainee.bucket).toBe("uncertain");
    expect(instantTrainee.risk_flags.join("\n")).toContain("职级/方向表述宽泛");
    const newlineTrainee = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "某公司 Management Trainee\n北京\n负责后端服务端开发，熟悉 Go Python 分布式系统与高并发设计，2027届实习。" }),
    })).json() as any;
    expect(newlineTrainee.bucket).toBe("uncertain");

    expect(isJobExpiredText("某产品已下线，团队转向新业务，招聘后端开发实习生。").expired).toBe(false);
    expect(isJobExpiredText("无需停止招聘").expired).toBe(false);
    expect(isJobExpiredText("不存在停止招聘").expired).toBe(false);
    expect(isJobExpiredText("本岗位已招满，其余岗位继续招聘").expired).toBe(true);
    for (const jd of ["最好能每周5天", "每周5天但不强制", "每周5天最好", "每周5天可谈", "每周5天（可面议）"]) {
      expect(parseInternDaysPerWeek(jd), jd).toBeNull();
    }
    expect(detectCityFromText("Los Angeles, CA")).toBe("洛杉矶");
    expect(cityMatchesPreferred("Los Angeles, CA", ["洛杉矶"])).toBe(true);
    expect(normalizeCity("不限城市")).toBe("");
  });

  it("Round-15: malformed JSON bodies return 400 and multi-digit schedule focus clamps to 3", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    for (const endpoint of ["/api/agent/triage/preview", "/api/agent/triage/rules", "/api/agent/triage/instant", "/api/agent/ag-ui/stream", "/api/agent/schedules"]) {
      const res = await app.request(endpoint, {
        method: endpoint.endsWith("/rules") ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: "null",
      });
      expect(res.status, endpoint).toBe(400);
      expect((await res.json() as any).code).toBe("bad_request");
    }
    expect(parseScheduleInstruction("每天聚焦 12 个岗位", "2026-12-12T08:00:00").spec.daily_focus_limit).toBe(3);
  });

  it("Round-16: assistant-to-exec, function-qualified heads/directors, Chief of Staff and Founder's Office forms, common salary labels", async () => {
    for (const title of ["Marketing Head", "Regional Marketing Head", "Senior APAC Marketing Head", "Product Head", "Engineering Director", "Sales Director", "Marketing Director", "Product Director", "Marketing VP"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责相关工作。`, "某科技"), title).toBe(title);
    }
    for (const title of ["Executive Assistant to the CEO", "Assistant to the CEO", "Personal Assistant to the CEO", "Administrative Assistant to the CEO", "Executive Assistant to the CTO", "Assistant to the Director"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责协调。`, "某科技"), title).toBe(title);
      expect(isSeniorMismatch(title, "", true), title).toBe(false);
    }
    expect(isSeniorMismatch("首席科学家助理", "", true)).toBe(false);
    expect(isExecutiveTitle("首席科学家助理")).toBe(false);
    expect(isSeniorMismatch("首席运营官助理", "", true)).toBe(false);
    expect(detectTitleSmart("某科技 CTO的助理 北京", "某科技")).toBe("CTO的助理");
    expect(detectTitleSmart("某科技 首席科学家助理 北京", "某科技")).toBe("首席科学家助理");

    for (const form of ["Chief of Staff 实习生", "Chief of Staff（实习）", "Chief of Staff, 实习生", "Chief of Staff - Intern", "Chief of Staff (Intern)"]) {
      const title = detectTitleSmart(`某科技 ${form} 北京 负责会议协调。`, "某科技");
      expect(title, form).toContain("Chief of Staff");
      expect(isSeniorMismatch(title, "", true), form).toBe(false);
    }
    expect(isSeniorMismatch("Founder's Office", "", true)).toBe(false);
    expect(detectTitleSmart("Founder's Office - Intern", "")).toBe("Founder's Office Intern");
    expect(detectTitleSmart("Founder's Office 2027届实习", "")).toBe("Founder's Office 2027届实习");
    expect(detectTitleSmart("Founder's Office 2027 Summer Intern", "")).toBe("Founder's Office 2027 Summer Intern");
    expect(detectTitleSmart("Founder's Office Summer 2027 Intern", "")).toBe("Founder's Office Summer 2027 Intern");
    expect(isSeniorMismatch(detectTitleSmart("Founder's Office 2027 Summer Intern", ""), "", true)).toBe(false);

    expect(detectTitleSmart("AI 产品经理实习生", "")).toBe("AI 产品经理实习生");
    expect(detectTitleSmart("AI 工程师", "")).toBe("AI 工程师");
    expect(detectTitleSmart("大模型 算法工程师", "")).toBe("大模型 算法工程师");
    expect(detectTitleSmart("AI 销售赋能产品经理", "")).toBe("AI 销售赋能产品经理");

    for (const jd of ["薪资福利：15000元/月 五险一金", "薪资待遇：15000元/月 五险一金", "福利待遇：15000元/月 五险一金", "待遇：8000元/月 五险一金", "月薪待遇：8000元/月 五险一金", "薪酬待遇：8000元/月 五险一金", "工资待遇：8000元/月 五险一金", "薪资：税前8000元/月 五险一金", "底薪：8000元/月 五险一金"]) {
      const parsed = parseSalaryMonthlyRange(extractLabeledSalaryText("", jd));
      expect(parsed.unit, jd).toBe("monthly");
      expect(parsed.minMonthly, jd).toBeGreaterThanOrEqual(8000);
    }
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "实习补贴：200元/天 五险一金"))).toMatchObject({ unit: "daily", minDaily: 200, maxDaily: 200 });

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "AI产品经理", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    await saveRecord(store, { type: "memory", data: { kind: "project", title: "AI 产品项目", body: "负责产品需求分析与 PRD 撰写，熟悉 AI 产品设计", confirmed: true } }, ctx());
    for (const title of ["Executive Assistant to the CEO", "Chief of Staff 实习生", "Founder's Office", "Founder's Office 2027 Summer Intern"]) {
      const res = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `某科技 ${title} 北京 负责会议协调、项目跟进与跨部门沟通，2027届实习。` }),
      })).json() as any;
      expect(res.bucket, title).not.toBe("low_priority");
    }
    const headInstant = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 Marketing Head 北京 负责市场推广与品牌建设，2027届实习。" }),
    })).json() as any;
    expect(headInstant.title).toBe("Marketing Head");
    expect(headInstant.bucket).toBe("low_priority");

    const salaryStore = newStore();
    await saveRecord(salaryStore, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 15000 } } }, ctx());
    const below = await saveRecord(salaryStore, { type: "job", data: { company: "薪资福利公司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/salary-welfare-label", jd: "负责 Go 后端服务开发，熟悉 Python 分布式系统，2027届实习。周末双休。薪资：税前8000元/月 五险一金" } }, ctx());
    const report = await runZeroTokenJobTriage(salaryStore, { today: "2026-12-25" });
    const item = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority].find((x) => x.job_id === below.record.id)!;
    expect(item.bucket).toBe("low_priority");
    expect(item.salary_parsed).toMatchObject({ minMonthly: 8000, maxMonthly: 8000 });
  });

  it("Round-17: benefit-before-salary, compound welfare labels, standalone tax labels and titles", async () => {
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：五险一金 月薪 8000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 8000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "福利待遇：五险一金 月薪 15-25K"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：五险一金 月薪 20000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 20000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资福利：住宿补贴 1000元/月 薪资：20000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 20000, maxMonthly: 20000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪：餐补 1000元/月，基本工资 15000元/月"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 15000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪酬福利：8000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 8000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "工资福利：8000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 8000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资范围：8000-12000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "实习补贴：提供 200元/天 五险一金"))).toMatchObject({ unit: "daily", minDaily: 200, maxDaily: 200 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "税前 8000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 8000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "税后 8000元/月 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 8000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "税前 15-25K 五险一金"))).toMatchObject({ unit: "monthly", minMonthly: 15000, maxMonthly: 25000 });

    for (const title of ["Marketing Assistant", "Product Assistant", "Sales Assistant", "Research Assistant", "Legal Assistant", "Admin Assistant", "Assistant Product Manager", "Assistant Engineer", "Assistant Director of Marketing"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责相关工作。`, "某科技"), title).toBe(title);
    }
    expect(detectTitleSmart("某科技 VP Marketing 北京 负责市场。", "某科技")).toBe("VP Marketing");
    expect(detectTitleSmart("某科技 VP Engineering 北京 负责研发。", "某科技")).toBe("VP Engineering");
    expect(detectTitleSmart("某科技 Director, Marketing 北京 负责市场。", "某科技")).toBe("Director Marketing");
    expect(detectTitleSmart("某科技 Director, Engineering 北京 负责研发。", "某科技")).toBe("Director Engineering");

    for (const form of ["Chief of Staff 2027届实习", "Chief of Staff（2027届实习）", "Chief of Staff - Summer Intern", "Chief of Staff 2027 Summer Intern"]) {
      const title = detectTitleSmart(`某科技 ${form} 北京 负责会议协调。`, "某科技");
      expect(isSeniorMismatch(title, "", true), `${form} -> ${title}`).toBe(false);
      expect(isExecutiveTitle(title), `${form} -> ${title}`).toBe(false);
    }
    expect(isExecutiveTitle("Chief of Staff Intern")).toBe(false);
    expect(isSeniorMismatch("Marketing Director 实习生", "", true)).toBe(true);

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    for (const jd of ["薪资福利：五险一金 月薪 8000元/月", "薪酬福利：8000元/月 五险一金", "税前 8000元/月 五险一金"]) {
      const job = await saveRecord(store, { type: "job", data: { company: "S", title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/r17-${jobCounter++}`, jd: `负责 Go 后端服务开发，熟悉 Python 分布式系统，2027届实习。周末双休。${jd}` } }, ctx());
      const report = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const item = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, jd).toBe("low_priority");
    }

    const coldStore = newStore();
    const coldApp = createApp({ store: coldStore, runtime: "node", storage: "sqlite" });
    const chiefCold = await (await coldApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 Chief of Staff Intern 北京 https://jobs.bytedance.com/campus/cos 负责会议协调，熟悉 Go Python AI Agent 高并发，2027届实习。" }),
    })).json() as any;
    expect(chiefCold.bucket).toBe("focus_today");
    expect(chiefCold.risk_flags.join("\n")).not.toContain("高管/总监级岗位");

    const saveStore = newStore();
    const saveApp = createApp({ store: saveStore, runtime: "node", storage: "sqlite" });
    const firstSave = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Product Assistant 北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(firstSave.title).toBe("Product Assistant");
    const secondSave = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Marketing Assistant 北京 负责市场推广与活动策划，2027届实习。" }),
    })).json() as any;
    expect(secondSave.title).toBe("Marketing Assistant");
    expect(secondSave.duplicate_job_id).toBeNull();
  });

  it("Round-18: mixed manager intern titles, allowance boundaries, welfare labels, period suffix, curly apostrophe and qualifiers", async () => {
    for (const title of ["Product Manager 实习生", "Project Manager 实习生", "Marketing Manager 实习生", "Sales Manager 实习生", "Operations Manager 实习生", "Assistant Product Manager 实习生", "Marketing Director 实习生", "Product Director 实习生"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责相关工作。`, "某科技"), title).toBe(title);
    }
    expect(detectTitleSmart("某科技 CTO 实习生 北京", "某科技")).toBe("CTO 实习生");
    expect(isSeniorMismatch("CTO 实习生", "", true)).toBe(false);
    expect(detectTitleSmart("某科技 Director - Marketing 北京", "某科技")).toBe("Director Marketing");
    expect(detectTitleSmart("某科技 Senior Administrative Assistant 北京", "某科技")).toBe("Senior Administrative Assistant");
    expect(detectTitleSmart("Chief of Staff（2027届实习）", "")).toBe("Chief of Staff（2027届实习）");
    expect(detectTitleSmart("Chief of Staff/Intern", "")).toBe("Chief of Staff Intern");
    expect(detectTitleSmart("Chief of Staff-2027届实习", "")).toBe("Chief of Staff-2027届实习");
    expect(detectTitleSmart("Founder’s Office 2027届实习", "")).toBe("Founder’s Office 2027届实习");
    expect(detectTitleSmart("Founder’s Office", "")).toBe("Founder’s Office");
    expect(detectTitleSmart("Founder's Office 2027 届实习", "")).toBe("Founder's Office 2027 届实习");
    expect(isSeniorMismatch("Founder’s Office", "", true)).toBe(false);
    expect(isExecutiveTitle("Founder’s Office")).toBe(false);
    expect(detectCompanySmart("Regional Marketing Head 北京 负责市场推广。", "")).toBe("待确认公司");
    expect(detectCompanySmart("Engineering Director 北京 负责研发。", "")).toBe("待确认公司");
    expect(detectCompanySmart("Founder's Office 2027届实习 北京 负责协调。", "")).toBe("待确认公司");

    const cases: Array<[string, Record<string, unknown>]> = [
      ["薪资：20000元/月 餐补 1000元/月", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
      ["薪资：20000元/月 租房补贴 1500元/月", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
      ["实习补贴：200-300元/天 餐补 20元/天", { unit: "daily", minDaily: 200, maxDaily: 300 }],
      ["薪资：15-25K 带薪年假", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["薪资：底薪+补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资：基本工资+补贴 15000-25000元/月", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["薪资：底薪+餐补 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["福利待遇：五险一金 15-25K", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["福利待遇：五险一金 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资福利：五险一金 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["工资福利：五险一金 15-25K", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["薪资待遇：五险一金 7000元", { unit: "monthly", minMonthly: 7000, maxMonthly: 7000 }],
      ["福利待遇：五险一金，15-25K", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["薪资：月薪 20000元 年终奖 30000元", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
      ["月薪 20K 年终奖", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
      ["月薪 20-30K 年终奖", { unit: "monthly", minMonthly: 20000, maxMonthly: 30000 }],
      ["薪资：15-25K 年假10天", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["月薪：20000元 年底双薪", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
      ["薪资：20000元 年度体检", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
    ];
    for (const [jd, expected] of cases) {
      expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", jd)), jd).toMatchObject(expected);
    }
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：有竞争力"))).toMatchObject({ ambiguous: true });

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "产品经理", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    for (const [idx, jd] of ["薪资：底薪+补贴 8-12K", "福利待遇：五险一金 8-12K"].entries()) {
      const job = await saveRecord(store, { type: "job", data: { company: `低薪公司${idx}`, title: "产品经理实习生", city: "北京", status: "saved", url: `https://jobs.example.com/r18-salary-${idx}`, jd: `负责产品需求分析、PRD 撰写与产品设计，2027届实习。${jd}` } }, ctx());
      const report = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const item = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, jd).toBe("low_priority");
    }
    const pmJob = await saveRecord(store, { type: "job", data: { company: "同公司", title: "产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/r18-pm" } }, ctx());
    const projJob = await saveRecord(store, { type: "job", data: { company: "同公司", title: "项目经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/r18-proj" } }, ctx());
    expect(pmJob.record.id).not.toBe(projJob.record.id);

    const saveStore = newStore();
    const saveApp = createApp({ store: saveStore, runtime: "node", storage: "sqlite" });
    const first = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Product Manager 实习生 北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(first.title).toBe("Product Manager 实习生");
    const second = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Project Manager 实习生 北京 负责项目推进与跨部门沟通，2027届实习。" }),
    })).json() as any;
    expect(second.title).toBe("Project Manager 实习生");
    expect(second.duplicate_job_id).toBeNull();
    const ctoIntern = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 CTO 实习生 北京 负责会议协调与项目跟进，2027届实习。" }),
    })).json() as any;
    expect(ctoIntern.title).toBe("CTO 实习生");
    expect(ctoIntern.bucket).not.toBe("low_priority");
    const curlyFounder = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 Founder’s Office 2027届实习 北京 负责会议协调、项目跟进，2027届实习。" }),
    })).json() as any;
    expect(curlyFounder.title).toBe("Founder’s Office 2027届实习");
    expect(curlyFounder.bucket).not.toBe("low_priority");
  });

  it("Round-19: Manager/Director assistant titles, C-suite intern variants, markers, bonus/perk boundaries and company qualifiers", async () => {
    for (const title of ["Product Manager 助理", "Project Manager 助理", "Marketing Director 助理", "Product Manager Assistant", "Marketing Manager Assistant", "Back Office Assistant", "Front Office Assistant"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责相关工作。`, "某科技"), title).toBe(title);
    }
    for (const title of ["CTO Intern", "CTO Internship", "CEO Intern", "VP Intern", "CTO 2027届实习", "CTO（实习生）", "CTO/Intern", "CTO 暑期实习", "CTO Office Intern"]) {
      expect(isSeniorMismatch(title, "", true), title).toBe(false);
    }
    expect(detectTitleSmart("某科技 CTO 2027届实习 北京", "某科技")).toBe("CTO 2027届实习");
    expect(detectTitleSmart("某科技 CTO（实习生） 北京", "某科技")).toBe("CTO（实习生）");
    expect(detectTitleSmart("某科技 CTO/Intern 北京", "某科技")).toBe("CTO/Intern");
    expect(detectTitleSmart("某科技 CTO 暑期实习 北京", "某科技")).toBe("CTO 暑期实习");
    expect(detectTitleSmart("某科技 CTO Office Intern 北京", "某科技")).toBe("CTO Office Intern");
    expect(detectTitleSmart("Chief of Staff 2027暑期实习", "")).toBe("Chief of Staff 2027暑期实习");
    expect(detectTitleSmart("Chief of Staff（暑期实习）", "")).toBe("Chief of Staff（暑期实习）");

    for (const title of ["Product Manager 2027届实习", "Product Manager - Intern", "Product Manager（2027届实习）", "Product Manager 暑期实习", "产品经理（2027届实习）", "产品经理 实习生", "后端开发工程师 2027届实习"]) {
      expect(detectTitleSmart(`某科技 ${title} 北京 负责相关工作。`, "某科技"), title).toBe(title);
    }

    const salaryCases: Array<[string, Record<string, unknown>]> = [
      ["月薪：25000元/月 年终奖 10-15K", { unit: "monthly", minMonthly: 25000, maxMonthly: 25000 }],
      ["月薪：35000元/月 年终奖 2-3万", { unit: "monthly", minMonthly: 35000, maxMonthly: 35000 }],
      ["月薪 35000元/月 绩效奖金 8-12K", { unit: "monthly", minMonthly: 35000, maxMonthly: 35000 }],
      ["薪资：底薪加补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资：基本工资加补贴 15000-25000元/月", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
      ["薪资：底薪+各类补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资：底薪+福利补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资：底薪+餐补+补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["月薪：20000元/月+餐补1000元/月", { unit: "monthly", minMonthly: 20000, maxMonthly: 20000 }],
    ];
    for (const [jd, expected] of salaryCases) {
      expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", jd)), jd).toMatchObject(expected);
    }
    for (const jd of ["薪资福利：五险一金，期权价值 10-20万", "福利待遇：五险一金 年度体检 1000元", "福利待遇：年度旅游 2000元", "福利待遇：节日礼金 1000元", "福利待遇：加班费 2000元", "福利待遇：培训基金 1000元", "福利待遇：期权价值 10万"]) {
      const parsed = parseSalaryMonthlyRange(extractLabeledSalaryText("", jd));
      expect(parsed.minMonthly, jd).toBeNull();
      expect(parsed.minDaily, jd).toBeNull();
    }

    for (const line of ["Senior Administrative Assistant 北京 负责行政。", "APAC Head of Product 北京 负责产品规划。", "Vice President of Engineering 北京 负责研发。", "US Head of Engineering 北京 负责研发。", "EMEA Head of Product 北京 负责产品。", "International Head of Product 北京 负责产品。", "Greater China Head of Product 北京 负责产品。", "Deputy Managing Director 北京 负责管理。", "Information Security Officer 北京 负责安全。"]) {
      expect(detectCompanySmart(line, ""), line).toBe("待确认公司");
    }
    for (const text of ["岗位职责：负责相关工作。\n更多相似职位推荐\n1. 产品经理 已招满", "岗位职责：负责相关工作。\n为你推荐职位\n1. 产品经理 已招满", "岗位职责：负责相关工作。\n其他相似岗位\n1. 产品经理 已招满"]) {
      expect(isJobExpiredText(text).expired, text).toBe(false);
    }

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "产品经理", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    const salaryJob = await saveRecord(store, { type: "job", data: { company: "奖金公司", title: "产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/r19-bonus", jd: "负责产品需求分析、PRD 撰写与产品设计，2027届实习。月薪：25000元/月 年终奖 10-15K" } }, ctx());
    const perkJob = await saveRecord(store, { type: "job", data: { company: "福利公司", title: "产品经理实习生", city: "北京", status: "saved", url: "https://jobs.example.com/r19-perk", jd: "负责产品需求分析、PRD 撰写与产品设计，2027届实习。福利待遇：五险一金 年度体检 1000元" } }, ctx());
    const salaryReport = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const allItems = [...salaryReport.focus_today, ...salaryReport.worth_eval, ...salaryReport.uncertain, ...salaryReport.low_priority];
    const salaryItem = allItems.find((x) => x.job_id === salaryJob.record.id)!;
    expect(salaryItem.bucket).not.toBe("low_priority");
    expect(salaryItem.salary_parsed).toMatchObject({ minMonthly: 25000, maxMonthly: 25000 });
    const perkItem = allItems.find((x) => x.job_id === perkJob.record.id)!;
    expect(perkItem.bucket).not.toBe("low_priority");

    const saveStore = newStore();
    const saveApp = createApp({ store: saveStore, runtime: "node", storage: "sqlite" });
    const first = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Product Manager 助理 北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(first.title).toBe("Product Manager 助理");
    const second = await (await saveApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Project Manager 助理 北京 负责项目推进与跨部门沟通，2027届实习。" }),
    })).json() as any;
    expect(second.title).toBe("Project Manager 助理");
    expect(second.duplicate_job_id).toBeNull();

    const ftStore = newStore();
    const ftApp = createApp({ store: ftStore, runtime: "node", storage: "sqlite" });
    const ft = await (await ftApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 产品经理 北京 负责产品规划与需求分析，熟悉 AI 产品设计。" }),
    })).json() as any;
    expect(ft.title).toBe("产品经理");
    const intern = await (await ftApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 产品经理（2027届实习） 北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(intern.title).toBe("产品经理（2027届实习）");
    expect(intern.duplicate_job_id).toBeNull();
    for (const form of ["CTO Intern", "CTO 2027届实习", "CTO（实习生）", "CTO/Intern", "CTO 暑期实习"]) {
      const res = await (await ftApp.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `某科技 ${form} 北京 负责会议协调与项目跟进，2027届实习。` }),
      })).json() as any;
      expect(res.title, form).toBe(form);
      expect(res.bucket, form).not.toBe("low_priority");
    }
  });

  it("Round-13: schedules and tool schema honor saved daily_focus_limit; instant dedupe works without city", async () => {
    const store = newStore();
    await saveRecord(store, { type: "profile", data: { target: "后端实习生", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { daily_focus_limit: 1 } } }, ctx());
    for (let i = 1; i <= 3; i += 1) {
      await saveRecord(store, { type: "job", data: { company: `聚焦公司${i}`, title: "后端开发实习生", city: "北京", status: "saved", url: `https://jobs.example.com/sched-${i}`, jd: `负责 Go 后端服务开发，熟悉 Python 分布式系统与高并发，2027届实习。` } }, ctx());
    }
    const parsed = parseScheduleInstruction("每天早上 9 点做今日求职简报", "2026-12-12T08:00:00");
    expect(parsed.spec.daily_focus_limit).toBeUndefined();
    const created = await upsertCareerSchedule(store, { instruction: "每天早上 9 点做今日求职简报" }, { ...ctx(), now: "2026-12-12T08:00:00" });
    expect(created.schedule.spec.daily_focus_limit).toBeUndefined();
    const ran = await runCareerScheduleNow(store, created.schedule.id, { ...ctx(), now: "2026-12-12T09:00:00" });
    expect(ran.details.focus_count).toBe(1);

    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const tools = await (await app.request("/api/tools")).json() as { tools?: Array<{ name: string; input?: { properties?: { daily_focus_limit?: { default?: number } } }; inputSchema?: { properties?: { daily_focus_limit?: { default?: number } } } }> };
    const tool = (tools.tools ?? []).find((t) => t.name === "triage_jobs");
    const schema = tool?.input ?? tool?.inputSchema;
    expect(schema?.properties?.daily_focus_limit?.default).toBe(3);

    const saved = await saveRecord(store, { type: "job", data: { company: "某司", title: "后端开发实习生", city: "北京", status: "saved", url: "https://jobs.example.com/dedupe-city" } }, ctx());
    const instantNoCity = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某司 后端开发实习生 负责后端开发" }),
    })).json() as any;
    expect(instantNoCity.duplicate_job_id).toBe(saved.record.id);
  });

  it("Round-12: screening_rules are user-only via generic save and tools honor saved daily_focus_limit", async () => {
    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const agentRes = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-offeru-actor": "Agent" },
      body: JSON.stringify({ type: "profile", data: { screening_rules: { min_monthly_salary: 99999, excluded_terms: ["x"] } } }),
    });
    expect(agentRes.status).not.toBe(200);

    const saveRes = await app.request("/api/tools/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "profile", data: { target: "后端实习生", screening_rules: { daily_focus_limit: 3, min_monthly_salary: 12000 } } }),
    });
    expect(saveRes.status).toBe(200);
    const triageRes = await app.request("/api/tools/triage_jobs", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
    });
    const triage = await triageRes.json() as any;
    expect(triage.daily_focus_limit).toBe(3);
    const getRes = await app.request("/api/agent/triage");
    const getTriage = await getRes.json() as any;
    expect(getTriage.daily_focus_limit).toBe(3);
    expect(getTriage.screening_rules.min_monthly_salary).toBe(12000);
  });

  it("Round-20: C-suite intern forms, trailing markers, no-space assistants, footer headings and title tails", async () => {
    const csuiteForms = ["CTO Summer Intern", "CTO Office 2027届实习", "CEO Office 暑期实习", "CTO's Office Intern", "CTO Summer 2027 Intern"];
    for (const title of csuiteForms) {
      expect(isSeniorMismatch(title, "", true), title).toBe(false);
      expect(isExecutiveTitle(title), title).toBe(false);
      expect(detectTitleSmart(`某科技 ${title} 北京 负责会议协调与项目跟进，2027届实习。`, "某科技"), title).toBe(title);
    }
    expect(isSeniorMismatch("CTO 2027届实习-北京", "", true)).toBe(false);

    expect(detectTitleSmart("某科技 CTO 2027届实习-北京", "某科技")).toBe("CTO 2027届实习");
    expect(detectTitleSmart("某科技 产品经理 2027届实习-北京", "某科技")).toBe("产品经理 2027届实习");
    expect(detectTitleSmart("某科技 Product Manager 2027届实习-北京", "某科技")).toBe("Product Manager 2027届实习");
    expect(detectTitleSmart("某科技 Marketing Director助理 北京", "某科技")).toBe("Marketing Director助理");
    expect(isSeniorMismatch("Marketing Director助理", "", true)).toBe(false);
    expect(detectTitleSmart("某科技 Product Manager助理 北京", "某科技")).toBe("Product Manager助理");
    expect(detectTitleSmart("招聘岗位：后端开发工程师 2027届实习", "")).toBe("后端开发工程师 2027届实习");
    expect(detectTitleSmart("岗位：AI产品经理（2027届实习）", "")).toBe("AI产品经理（2027届实习）");
    expect(detectTitleSmart("产品经理 实习生 2027届", "")).toBe("产品经理 实习生 2027届");
    expect(detectTitleSmart("某科技 北京产品经理 2027届实习", "某科技")).toBe("产品经理 2027届实习");
    expect(detectTitleSmart("某科技 CTO Intern-北京", "某科技")).toBe("CTO Intern");
    expect(detectTitleSmart("某科技 产品经理（北京）2027届实习", "某科技")).toBe("产品经理 2027届实习");

    for (const heading of ["相关推荐岗位", "热门推荐职位", "为你推荐工作", "更多在招职位", "为您推荐", "更多热门职位", "更多热门岗位", "其他热门职位", "看了又看", "你可能喜欢", "热招职位", "other jobs", "people also viewed", "jobs for you"]) {
      expect(isJobExpiredText(`负责后端开发。\n${heading}\n1. 产品经理 已招满`).expired, heading).toBe(false);
    }

    for (const role of ["AI Native Builder", "Solutions Architect", "Account Executive, AI Sales", "Intern, Product Management", "Project Coordinator", "Growth Hacker", "UI/UX Designer", "Personal Assistant to CFO", "Customer Success Manager"]) {
      expect(detectCompanySmart(`${role} 北京 负责相关工作。`, ""), role).toBe("待确认公司");
    }

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    const full = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 产品经理 北京 负责产品规划与需求分析，熟悉 AI 产品设计。" }),
    })).json() as any;
    expect(full.title).toBe("产品经理");
    expect(full.saved_job_id).toBeTypeOf("number");
    const cohort = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 产品经理 2027届实习-北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(cohort.title).toBe("产品经理 2027届实习");
    expect(cohort.duplicate_job_id).toBeNull();
    expect(cohort.saved_job_id).toBeTypeOf("number");

    const pm = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Product Manager 北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(pm.title).toBe("Product Manager");
    const pmAssist = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "某科技 Product Manager助理 北京 负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(pmAssist.title).toBe("Product Manager助理");
    expect(pmAssist.duplicate_job_id).toBeNull();
    expect(pmAssist.saved_job_id).toBeTypeOf("number");
    const directorAssist = await (await app.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "某科技 Marketing Director助理 北京 负责市场推广与活动策划，2027届实习。" }),
    })).json() as any;
    expect(directorAssist.title).toBe("Marketing Director助理");
    expect(directorAssist.bucket).not.toBe("low_priority");
    expect(directorAssist.risk_flags.join("\n")).not.toContain("资历门槛明显高于");
  });

  it("Round-20: salary boundaries, preference years, intern-first dedupe, role-family head noun and remote days", async () => {
    for (const [jd, expected] of [
      ["月薪 25000元/月 绩效 10-15K", { unit: "monthly", minMonthly: 25000, maxMonthly: 25000 }],
      ["月薪 25000元/月 + 提成 8-12K", { unit: "monthly", minMonthly: 25000, maxMonthly: 25000 }],
      ["月薪 25000元/月 每年调薪 1-2K", { unit: "monthly", minMonthly: 25000, maxMonthly: 25000 }],
      ["薪资：25000元/月，绩效 10-15K", { unit: "monthly", minMonthly: 25000, maxMonthly: 25000 }],
      ["薪资：底薪以及补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资：底薪+提成+补贴 8-12K", { unit: "monthly", minMonthly: 8000, maxMonthly: 12000 }],
      ["薪资：培训 15-25K", { unit: "monthly", minMonthly: 15000, maxMonthly: 25000 }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", jd)), jd).toMatchObject(expected);
    }
    for (const jd of ["福利待遇：五险一金 生日福利 1000元", "薪资福利：五险一金，节日福利 1000元", "福利待遇：五险一金 安家费 5000元", "福利待遇：五险一金 过节费 2000元"]) {
      const parsed = parseSalaryMonthlyRange(extractLabeledSalaryText("", jd));
      expect(parsed.minMonthly, jd).toBeNull();
      expect(parsed.minDaily, jd).toBeNull();
    }

    for (const jd of ["有 5 年以上经验者优先", "面向 5 年以上经验的企业客户提供 SaaS 服务", "5+ years of experience preferred", "具备5年以上经验者优先", "5+ years of experience is a plus", "5+ years of experience, preferred", "5+ years experience preferred"]) {
      expect(isSeniorMismatch("产品经理", jd, true), jd).toBe(false);
    }
    expect(isSeniorMismatch("后端开发实习生", "要求5年以上相关工作经验。", true)).toBe(true);

    expect(detectTitleSmart("Intern, Product Management", "")).toBe("Product Management Intern");
    expect(detectTitleSmart("Intern - Product Manager", "")).toBe("Product Manager Intern");
    expect(detectTitleSmart("岗位：Intern, Product Management", "")).toBe("Product Management Intern");
    expect(detectTitleSmart("Acme\n2027 Summer Intern - Product Manager\nBeijing", "Acme")).toBe("Product Manager 2027 Summer Intern");
    expect(detectTitleSmart("Acme\n2027 Summer Intern - Software Engineer\nBeijing", "Acme")).toBe("Software Engineer 2027 Summer Intern");

    expect(classifyRoleFamily("销售运营实习生")).toBe("operations");
    expect(classifyRoleFamily("客服运营专员")).toBe("operations");
    expect(classifyRoleFamily("运营客服")).toBe("customer_service");
    expect(classifyRoleFamily("客服专员")).toBe("customer_service");
    expect(classifyRoleFamily("电话销售")).toBe("sales");
    expect(isUnrelatedRoleFamily("销售运营实习生", ["运营"])).toBe(false);
    expect(isUnrelatedRoleFamily("客服运营专员", ["运营"])).toBe(false);
    expect(matchRoleSignals(["运营"], "销售运营实习生", "负责销售运营数据分析、渠道运营与增长实验").titleHits).toContain("运营");
    expect(parseInternDaysPerWeek("支持每周 3 天远程办公")).toBeNull();
    expect(parseInternDaysPerWeek("要求每周到岗 3 天")).toBe(3);

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "产品经理", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    const jdBase = "负责产品需求分析、PRD 撰写与产品设计，推动跨团队协作，2027届实习。";
    const baseSalaryJds = ["月薪 25000元/月 绩效 10-15K", "月薪 25000元/月 + 提成 8-12K", "月薪 25000元/月 每年调薪 1-2K", "薪资：25000元/月，绩效 10-15K"];
    const welfareJds = ["福利待遇：五险一金 生日福利 1000元", "薪资福利：五险一金，节日福利 1000元", "福利待遇：五险一金 安家费 5000元"];
    const savedIds: number[] = [];
    for (const [i, jd] of [...baseSalaryJds, ...welfareJds].entries()) {
      const job = await saveRecord(store, { type: "job", data: { company: `薪资边界公司${i}`, title: "产品经理实习生", city: "北京", status: "saved", url: `https://jobs.example.com/r20-salary-${i}`, jd: `${jdBase}${jd}` } }, ctx());
      savedIds.push(job.record.id);
    }
    const report = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
    const all = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority];
    for (const [i, jd] of baseSalaryJds.entries()) {
      const item = all.find((x) => x.job_id === savedIds[i])!;
      expect(item.bucket, jd).not.toBe("low_priority");
      expect(item.salary_parsed, jd).toMatchObject({ minMonthly: 25000, maxMonthly: 25000 });
      const instant = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `${jdBase}${jd}` }),
      })).json() as any;
      expect(instant.bucket, jd).not.toBe("low_priority");
      expect(instant.risk_flags.join("\n"), jd).not.toContain("月薪上限");
    }
    for (const [i, jd] of welfareJds.entries()) {
      const item = all.find((x) => x.job_id === savedIds[baseSalaryJds.length + i])!;
      expect(item.bucket, jd).not.toBe("low_priority");
      expect(item.salary_parsed?.minMonthly ?? null, jd).toBeNull();
      expect(item.risk_flags.join("\n"), jd).not.toContain("月薪上限");
      const instant = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `${jdBase}${jd}` }),
      })).json() as any;
      expect(instant.bucket, jd).not.toBe("low_priority");
      expect(instant.risk_flags.join("\n"), jd).not.toContain("月薪上限");
    }

    for (const [i, tail] of ["有 5 年以上经验者优先", "面向 5 年以上经验的企业客户提供 SaaS 服务"].entries()) {
      const jd = `负责产品规划、需求分析与跨团队协作，推动产品落地。${tail}，2027届实习。`;
      const job = await saveRecord(store, { type: "job", data: { company: `年资公司${i}`, title: "产品经理", city: "北京", status: "saved", url: `https://jobs.example.com/r20-years-${i}`, jd } }, ctx());
      const report2 = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const item = [...report2.focus_today, ...report2.worth_eval, ...report2.uncertain, ...report2.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, tail).not.toBe("low_priority");
      expect(item.risk_flags.join("\n"), tail).not.toContain("资历门槛明显高于");
      const instant = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `产品经理 北京 ${jd}` }),
      })).json() as any;
      expect(instant.bucket, tail).not.toBe("low_priority");
      expect(instant.risk_flags.join("\n"), tail).not.toContain("资历门槛明显高于");
    }

    const internStore = newStore();
    const internApp = createApp({ store: internStore, runtime: "node", storage: "sqlite" });
    const internA = await (await internApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "Acme\n2027 Summer Intern - Product Manager\nBeijing\n负责产品需求分析与 PRD 撰写，2027届实习。" }),
    })).json() as any;
    expect(internA.title).toBe("Product Manager 2027 Summer Intern");
    expect(internA.saved_job_id).toBeTypeOf("number");
    const internB = await (await internApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ save: true, text: "Acme\n2027 Summer Intern - Software Engineer\nBeijing\n负责后端服务开发，熟悉 Go Python 分布式系统，2027届实习。" }),
    })).json() as any;
    expect(internB.title).toBe("Software Engineer 2027 Summer Intern");
    expect(internB.duplicate_job_id).toBeNull();
    expect(internB.saved_job_id).toBeTypeOf("number");

    const opsStore = newStore();
    const opsApp = createApp({ store: opsStore, runtime: "node", storage: "sqlite" });
    await saveRecord(opsStore, { type: "profile", data: { target: "运营", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    const opsJds = [
      ["销售运营实习生", "负责销售运营数据分析、渠道运营与增长实验，2027届实习。"],
      ["客服运营专员", "负责客服运营流程优化、数据复盘与跨部门协作，2027届实习。"],
    ] as Array<[string, string]>;
    for (const [i, [title, jd]] of opsJds.entries()) {
      const job = await saveRecord(opsStore, { type: "job", data: { company: `运营公司${i}`, title, city: "北京", status: "saved", url: `https://jobs.example.com/r20-ops-${i}`, jd } }, ctx());
      const opsReport = await runZeroTokenJobTriage(opsStore, { today: "2026-12-25" });
      const item = [...opsReport.focus_today, ...opsReport.worth_eval, ...opsReport.uncertain, ...opsReport.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, title).not.toBe("low_priority");
      expect(item.risk_flags.join("\n"), title).not.toContain("岗位职能与当前技术/产品目标明显不符");
      const instant = await (await opsApp.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `${title} 北京 ${jd}` }),
      })).json() as any;
      expect(instant.bucket, title).not.toBe("low_priority");
      expect(instant.risk_flags.join("\n"), title).not.toContain("岗位职能与当前技术/产品目标明显不符");
    }
  });

  it("Round-21: expiry guards/headers, title tails/qualifiers/intern-first, role family, seniority, company and remote days", async () => {
    for (const text of ["产品经理 已下线", "产品经理岗位已下线", "产品经理-已下线", "产品运营 岗位已下线", "职位名称：产品经理，状态：已下线"]) {
      expect(isJobExpiredText(text).expired, text).toBe(true);
    }
    expect(isJobExpiredText("某产品已下线，团队转向新业务，招聘后端开发实习生。").expired).toBe(false);

    for (const header of ["热招职位：产品经理", "在招职位：后端开发", "更多职位：产品经理"]) {
      expect(isJobExpiredText(`${header}\n岗位职责：负责产品规划\n本职位已下线`).expired, header).toBe(true);
      expect(isJobExpiredText(`${header}\n岗位职责：负责产品规划\n本职位已关闭`).expired, header).toBe(true);
    }
    for (const heading of ["最新招聘职位", "热门招聘职位", "更多招聘职位", "校园招聘职位", "招聘职位", "你可能还喜欢", "大家都在看", "推荐阅读", "相关文章"]) {
      expect(isJobExpiredText(`负责后端开发。\n${heading}\n1. 产品经理 已招满`).expired, heading).toBe(false);
    }
    expect(isJobExpiredText("热招职位 已招满").expired).toBe(true);

    expect(detectTitleSmart("某科技 Marketing Director助理-北京", "某科技")).toBe("Marketing Director助理");
    expect(detectTitleSmart("某科技 Marketing Director助理（北京）", "某科技")).toBe("Marketing Director助理");
    expect(detectTitleSmart("某科技 Product Manager助理-北京", "某科技")).toBe("Product Manager助理");
    expect(detectTitleSmart("某科技 Product Manager助理（北京）", "某科技")).toBe("Product Manager助理");
    expect(detectTitleSmart("某科技 Product Manager, Intern 北京", "某科技")).toBe("Product Manager Intern");
    expect(detectTitleSmart("某科技 产品经理，2027届实习 北京", "某科技")).toBe("产品经理 2027届实习");
    expect(detectTitleSmart("某科技 产品经理 2027届实习（北京）", "某科技")).toBe("产品经理 2027届实习");
    expect(detectTitleSmart("某科技 产品经理 2027届实习(北京)", "某科技")).toBe("产品经理 2027届实习");
    expect(detectTitleSmart("某科技 产品经理（AI方向）2027届实习", "某科技")).toBe("产品经理（AI方向）2027届实习");
    expect(detectTitleSmart("某科技 产品经理（可转正）2027届实习", "某科技")).toBe("产品经理（可转正）2027届实习");
    expect(detectTitleSmart("某科技 AI产品经理（AI方向）2027届实习", "某科技")).toBe("AI产品经理（AI方向）2027届实习");
    expect(detectTitleSmart("某科技 服务端研发实习生（Golang） 北京", "某科技")).toBe("服务端研发实习生（Golang）");
    expect(detectTitleSmart("某科技 服务端研发实习生（Java） 北京", "某科技")).toBe("服务端研发实习生（Java）");
    expect(detectTitleSmart("Intern, Product Manager, Growth", "")).toBe("Product Manager (Growth) Intern");
    expect(detectTitleSmart("Intern, Software Engineer, Backend", "")).toBe("Software Engineer (Backend) Intern");
    expect(detectTitleSmart("Intern, Product Management, Beijing", "")).toBe("Product Management Intern");
    expect(detectTitleSmart("Intern - Product Manager, Beijing", "")).toBe("Product Manager Intern");
    expect(detectTitleSmart("2027 Summer Intern - Product Manager, Growth", "")).toBe("Product Manager (Growth) 2027 Summer Intern");
    for (const prose of [
      "Acme\nIntern, assist the product team with user research and PRD writing\nAbout Acme",
      "Acme\nIntern, participating in backend development and testing\nAbout Acme",
      "Acme\nIntern, coordinate weekly reports and team meetings\nAbout Acme",
    ]) {
      const title = detectTitleSmart(prose, "Acme");
      expect(title, prose).not.toMatch(/assist|participating|coordinate/i);
    }

    expect(classifyRoleFamily("Sales Operations Manager")).toBe("operations");
    expect(classifyRoleFamily("Sales Operations Specialist")).toBe("operations");
    expect(classifyRoleFamily("Sales Operations Director")).toBe("operations");
    expect(isUnrelatedRoleFamily("Sales Operations Manager", ["运营"])).toBe(false);
    expect(isUnrelatedRoleFamily("Sales Operations Manager", ["Operations"])).toBe(false);

    for (const jd of ["5 年以上工作经验（优先）", "5 年以上工作经验，优先考虑", "5 年以上经验，加分", "5 年以上经验者将优先考虑", "5年以上相关经验，优先考虑，2027届实习。", "帮助 5 年以上经验的工程师提升效率，2027届实习。"]) {
      expect(isSeniorMismatch("产品经理", jd, true), jd).toBe(false);
    }

    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪 25000元/月 绩效工资 10-15K"))).toMatchObject({ unit: "monthly", minMonthly: 25000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "月薪 25000元/月 绩效薪资 10-15K"))).toMatchObject({ unit: "monthly", minMonthly: 25000, maxMonthly: 25000 });
    expect(parseSalaryMonthlyRange(extractLabeledSalaryText("", "薪资：底薪加上补贴 8-12K"))).toMatchObject({ unit: "monthly", minMonthly: 8000, maxMonthly: 12000 });
    expect(parseInternDaysPerWeek("远程办公：每周到岗 5 天")).toBe(5);
    expect(parseInternDaysPerWeek("支持远程办公：每周到岗 5 天")).toBe(5);
    expect(parseInternDaysPerWeek("支持每周 3 天远程办公")).toBeNull();

    expect(detectCompanySmart("北京某科技有限公司 后端开发实习生 北京 负责研发。", "")).toBe("北京某科技有限公司");
    expect(detectCompanySmart("深圳市腾讯计算机系统有限公司 后端开发实习生", "")).toBe("深圳市腾讯计算机系统有限公司");
    expect(detectCompanySmart("北京字节跳动 后端开发实习生", "")).toBe("字节跳动");
    expect(detectCompanySmart("【31-99人】某科技 后端开发实习生 北京", "")).toBe("某科技");
    expect(isExecutiveTitle("总裁办实习生")).toBe(false);

    const store = newStore();
    const app = createApp({ store, runtime: "node", storage: "sqlite" });
    await saveRecord(store, { type: "profile", data: { target: "产品经理", city: "北京", degree: "本科", grad_year: "2027", screening_rules: { min_monthly_salary: 20000 } } }, ctx());
    const jdBase = "负责产品需求分析、PRD 撰写与产品设计，推动跨团队协作，2027届实习。";
    for (const [i, tag] of ["绩效工资", "绩效薪资"].entries()) {
      const jd = `${jdBase}月薪 25000元/月 ${tag} 10-15K`;
      const job = await saveRecord(store, { type: "job", data: { company: `绩效工资公司${i}`, title: "产品经理实习生", city: "北京", status: "saved", url: `https://jobs.example.com/r21-salary-${i}`, jd } }, ctx());
      const report = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const item = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, tag).not.toBe("low_priority");
      expect(item.salary_parsed, tag).toMatchObject({ minMonthly: 25000, maxMonthly: 25000 });
      const instant = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: jd }),
      })).json() as any;
      expect(instant.bucket, tag).not.toBe("low_priority");
    }
    for (const jd of ["5 年以上工作经验（优先）", "5 年以上工作经验，优先考虑", "5 年以上经验，加分", "5 年以上经验者将优先考虑", "帮助 5 年以上经验的工程师提升效率，2027届实习。"]) {
      const job = await saveRecord(store, { type: "job", data: { company: `优先经验公司${jobCounter}`, title: "产品经理", city: "北京", status: "saved", url: `https://jobs.example.com/r21-years-${jobCounter++}`, jd: `${jdBase}${jd}` } }, ctx());
      const report = await runZeroTokenJobTriage(store, { today: "2026-12-25" });
      const item = [...report.focus_today, ...report.worth_eval, ...report.uncertain, ...report.low_priority].find((x) => x.job_id === job.record.id)!;
      expect(item.bucket, jd).not.toBe("low_priority");
      const instant = await (await app.request("/api/agent/triage/instant", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `产品经理 北京 ${jdBase}${jd}` }),
      })).json() as any;
      expect(instant.bucket, jd).not.toBe("low_priority");
    }

    const dedupeStore = newStore();
    const dedupeApp = createApp({ store: dedupeStore, runtime: "node", storage: "sqlite" });
    const save = async (text: string) => (await (await dedupeApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ save: true, text }),
    })).json()) as any;
    const pmFull = await save("某科技 Product Manager 北京 负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(pmFull.title).toBe("Product Manager");
    const pmIntern = await save("某科技 Product Manager, Intern 北京 负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(pmIntern.title).toBe("Product Manager Intern");
    expect(pmIntern.duplicate_job_id).toBeNull();
    const cnFull = await save("某科技 产品经理 北京 负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(cnFull.title).toBe("产品经理");
    const cnComma = await save("某科技 产品经理，2027届实习 北京 负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(cnComma.title).toBe("产品经理 2027届实习");
    expect(cnComma.duplicate_job_id).toBeNull();
    const aiFull = await save("某科技 AI产品经理 北京 负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(aiFull.title).toBe("AI产品经理");
    const aiQual = await save("某科技 AI产品经理（AI方向）2027届实习 北京 负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(aiQual.title).toBe("AI产品经理（AI方向）2027届实习");
    expect(aiQual.duplicate_job_id).toBeNull();
    const rpcGolang = await save("某科技 服务端研发实习生（Golang） 北京 负责后端服务开发，熟悉 Go Python 分布式系统，2027届实习。");
    const rpcJava = await save("某科技 服务端研发实习生（Java） 北京 负责后端服务开发，熟悉 Java 分布式系统，2027届实习。");
    expect(rpcJava.duplicate_job_id).toBeNull();
    const internPm = await save("Acme\nIntern, Product Management, Beijing\n负责产品需求分析与 PRD 撰写，2027届实习。");
    expect(internPm.title).toBe("Product Management Intern");
    const internDesign = await save("Acme\nIntern, Product Design, Beijing\n负责产品交互设计与原型制作，2027届实习。");
    expect(internDesign.duplicate_job_id).toBeNull();
    const internGrowth = await save("Acme\nIntern, Product Manager, Growth\nBeijing\n负责增长实验与产品需求分析，2027届实习。");
    expect(internGrowth.title).toBe("Product Manager (Growth) Intern");
    const internMarketplace = await save("Acme\nIntern, Product Manager, Marketplace\nBeijing\n负责平台产品需求分析与产品设计，2027届实习。");
    expect(internMarketplace.title).toBe("Product Manager (Marketplace) Intern");
    expect(internMarketplace.duplicate_job_id).toBeNull();
    const assistDir = await save("某科技 Marketing Director助理-北京 北京 负责市场推广与活动策划，2027届实习。");
    expect(assistDir.title).toBe("Marketing Director助理");
    expect(assistDir.bucket).not.toBe("low_priority");

    const opsStore = newStore();
    const opsApp = createApp({ store: opsStore, runtime: "node", storage: "sqlite" });
    await saveRecord(opsStore, { type: "profile", data: { target: "运营", city: "北京", degree: "本科", grad_year: "2027" } }, ctx());
    const salesOpsJob = await saveRecord(opsStore, { type: "job", data: { company: "销售运营公司", title: "Sales Operations Manager", city: "北京", status: "saved", url: "https://jobs.example.com/r21-sales-ops", jd: jdBase } }, ctx());
    const opsReport = await runZeroTokenJobTriage(opsStore, { today: "2026-12-25" });
    const salesOpsItem = [...opsReport.focus_today, ...opsReport.worth_eval, ...opsReport.uncertain, ...opsReport.low_priority].find((x) => x.job_id === salesOpsJob.record.id)!;
    expect(salesOpsItem.bucket).not.toBe("low_priority");
    const opsInstant = await (await opsApp.request("/api/agent/triage/instant", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `Sales Operations Manager 北京 ${jdBase}` }),
    })).json() as any;
    expect(opsInstant.bucket).not.toBe("low_priority");

    const rulesStore = newStore();
    await saveRecord(rulesStore, { type: "profile", data: { target: "产品经理", screening_rules: { min_monthly_salary: 15000 } } }, ctx());
    const rulesApp = createApp({ store: rulesStore, runtime: "node", storage: "sqlite" });
    for (const malformed of ["bad", [], null]) {
      for (const [endpoint, method] of [["/api/agent/triage/preview", "POST"], ["/api/agent/triage/rules", "PUT"]] as const) {
        const res = await rulesApp.request(endpoint, {
          method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ screening_rules: malformed }),
        });
        expect(res.status, `${method} ${endpoint} ${JSON.stringify(malformed)}`).toBe(400);
      }
    }
    const storedProfile = await rulesStore.first("profile");
    expect(storedProfile?.screening_rules).toMatchObject({ min_monthly_salary: 15000 });
    const zeroLimit = await (await rulesApp.request("/api/agent/triage?daily_focus_limit=0")).json() as any;
    expect(zeroLimit.daily_focus_limit).toBe(1);
  });

  it("Round-20 property: generated intern/footer/salary variants preserve invariants", () => {
    const exec = fc.constantFrom("CEO", "CFO", "COO", "CIO", "CTO", "VP", "SVP", "EVP", "总监", "总裁");
    const modifier = fc.constantFrom("Summer", "Winter", "Fall", "Spring", "Office", "2027", "2027届", "暑期", "寒假", "日常");
    const internMarker = fc.constantFrom("Intern", "Internship", "实习生", "实习");
    fc.assert(fc.property(
      exec,
      fc.array(modifier, { minLength: 0, maxLength: 3 }),
      internMarker,
      (e, mods, marker) => {
        const title = [e, ...mods, marker].join(" ");
        expect(isSeniorMismatch(title, "", true), title).toBe(false);
        expect(isExecutiveTitle(title), title).toBe(false);
      },
    ), { numRuns: 120 });

    const footerPrefix = fc.array(fc.constantFrom("更多", "相关", "热门", "精选", "其他", "相似", "为你", "为您", "在招", "热招", "推荐"), { minLength: 1, maxLength: 3 });
    const footerSuffix = fc.constantFrom("职位", "岗位", "工作", "职位推荐", "岗位推荐", "工作推荐", "推荐");
    fc.assert(fc.property(footerPrefix, footerSuffix, (parts, suffix) => {
      const heading = `${parts.join("")}${suffix}`;
      expect(isJobExpiredText(`负责后端开发。\n${heading}\n1. 产品经理 已招满`).expired, heading).toBe(false);
    }), { numRuns: 80 });

    const salaryBase = fc.constantFrom(20000, 25000, 35000);
    const bonusNoun = fc.constantFrom("绩效", "提成", "调薪", "年终奖", "绩效奖金", "季度奖金", "年度奖金");
    const bonusRange = fc.constantFrom("10-15K", "8-12K", "1-2K", "2-3万", "30000元");
    const connector = fc.constantFrom(" ", " + ", "，", " 每年");
    fc.assert(fc.property(salaryBase, bonusNoun, bonusRange, connector, (base, noun, range, sep) => {
      const jd = `月薪 ${base}元/月${sep}${noun} ${range}`;
      const parsed = parseSalaryMonthlyRange(extractLabeledSalaryText("", jd));
      expect(parsed, jd).toMatchObject({ unit: "monthly", minMonthly: base, maxMonthly: base });
    }), { numRuns: 80 });
  });
});
