// Workday ATS adapter (clean-room, English field aliases)
import type { AtsAdapter, IntentAliasMap, DetectionSignalTemplate } from "./adapter.interface.js";
import type { AtsCapabilities } from "../../core/types.js";
import { atsRegistry } from "../registry.js";

const DETECTION_SIGNALS: DetectionSignalTemplate[] = [
  { type: "url-pattern", value: "myworkdayjobs\\.com|myworkday\\.com|workday\\.com", weight: 0.75 },
  { type: "css-class", value: "[data-ats='workday'], .workday-application", weight: 0.35 },
  { type: "css-class", value: "[data-automation-id='applicationForm']", weight: 0.4 },
  { type: "css-class", value: "[data-automation-id='applyFlowPage']", weight: 0.3 },
  { type: "page-title", value: "workday", weight: 0.15 },
];

const INTENT_ALIASES: IntentAliasMap = {
  "姓名": "full_name", "名字": "full_name", "中文名": "full_name",
  "full name": "full_name", "fullname": "full_name", "name": "full_name",
  "first name": "full_name", "firstname": "full_name", "given name": "full_name",
  "legal name first name": "full_name", "legal name": "full_name",
  "last name": "last_name", "lastname": "last_name", "surname": "last_name",
  "family name": "last_name", "legal name last name": "last_name",
  "邮箱": "email", "电子邮箱": "email", "email": "email", "e-mail": "email", "email address": "email",
  "手机号": "phone", "手机": "phone", "手机号码": "phone", "联系电话": "phone", "电话": "phone",
  "phone": "phone", "phone number": "phone", "mobile": "phone", "mobile phone": "phone",
  "所在城市": "city", "城市": "city", "现居地": "city", "location": "city", "city": "city",
  "current city": "city", "current location": "city", "address city": "city",
  "地址": "address", "address": "address", "mailing address": "address", "address line 1": "address",
  "个人网站": "website", "website": "website", "portfolio": "website", "web address": "website",
  "github": "github", "github url": "github",
  "linkedin": "linkedin", "linkedin profile": "linkedin", "linkedin url": "linkedin",
  "linkedin profile url": "linkedin",
  "学校名称": "school_name", "学校": "school_name", "毕业院校": "school_name", "院校": "school_name",
  "school": "school_name", "university": "school_name", "university name": "school_name", "college": "school_name", "college name": "school_name",
  "school name": "school_name", "institution": "school_name",
  "专业": "major", "专业名称": "major", "major": "major", "major name": "major", "field of study": "major",
  "学历": "education_level", "最高学历": "education_level", "education": "education_level",
  "education level": "education_level", "highest education": "education_level",
  "学位": "education_level", "degree": "education_level", "degree name": "education_level", "degree type": "education_level",
  "毕业时间": "graduation_date", "毕业年份": "graduation_date",
  "graduation year": "graduation_date", "graduation date": "graduation_date",
  "expected graduation": "graduation_date", "expected graduation date": "graduation_date",
  "gpa": "gpa",
  "公司": "experience_company", "公司名称": "experience_company", "工作单位": "experience_company",
  "current company": "experience_company", "company name": "experience_company", "company": "experience_company", "employer": "experience_company",
  "职位": "experience_position", "职位名称": "experience_position", "job title": "experience_position",
  "position": "experience_position", "position title": "experience_position", "title": "experience_position",
  "开始时间": "start_date", "start date": "start_date", "结束时间": "end_date", "end date": "end_date",
  "自我评价": "summary", "个人简介": "summary", "summary": "summary",
  "cover letter": "cover_letter",
  "技能": "skill_text", "skills": "skill_text", "技能特长": "skill_text",
  "来源渠道": "source_channel", "how did you hear about us": "source_channel",
  "期望职位": "expected_position", "expected position": "expected_position",
};

const CAPABILITIES: AtsCapabilities = {
  enableCssPathRecovery: true,
  enableMetadataRefind: true,
  enableEditScopeRecovery: false,
  enableSpecializedControlRetry: true,
  supportedFrameworks: ["native"],
  datePickerInteraction: false,
  cascaderInteraction: false,
  fileUploadAutomation: false,
  enableDynamicSectionExpansion: true,
  sectionExpandSelectors: {},
  forceNativeWrite: false,
  prototypeWritePreferred: true,
  verificationDelayMs: 30,
  useCustomVerifier: false,
};

const workdayAdapter: AtsAdapter = {
  id: "workday",
  name: "Workday",
  displayName: "Workday",
  getDetectionSignals() { return DETECTION_SIGNALS; },
  getIntentAliases() { return INTENT_ALIASES; },
  getCapabilities() { return CAPABILITIES; },
  getFrameworkHints() { return ["native"]; },
  getSelectorOverrides() {
    return {
      labelSelector: "label, [data-automation-id='formField-label'], [data-automation-id*='label']",
      containerSelector: "[data-automation-id='formField'], .form-item, .field",
      sectionSelector: "section, fieldset, [data-automation-id='applyFlowPage']",
      repeatItemSelector: "[data-automation-id*='experience'], .experience-item, .education-item",
      pageStructure: {
        level1Selector: "h1, h2, h3, legend, [data-automation-id='section-title'], .section-title",
        level2Selector: "label, [data-automation-id='formField-label'], .field-label",
        groupSelector: "[data-automation-id*='experience'], .experience-item, .education-item",
        customControlSelectors: [],
      },
    };
  },
  getSectionExpandInstructions() {
    return [];
  },
};

atsRegistry.register(workdayAdapter);
