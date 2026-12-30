// doc.style：校验（tools.check_style）、模板默认值和合并（resume.resolve_style）、CSS 变量（resume.style_vars）。

import { CoreError } from "../types";

export const RESUME_TEMPLATE = { classic: "经典", notion: "扁平 Tag", clear: "清晰", kami: "留白", compact: "紧凑" } as const;
export const RESUME_FONT = { sans: "黑体", serif: "宋体", kai: "楷体" } as const;
export const RESUME_ACCENTS = ["#141413", "#1D4ED8", "#1B365D", "#2F5D50", "#7A2E2E", "#4B3F72"] as const;
export const LOGO_POSITIONS = ["left", "right"] as const;
export const PHOTO_SHAPES = ["rect", "rounded", "circle"] as const;
export const LINK_STYLES = ["pill", "underline", "plain"] as const;
export type ResumeTemplate = keyof typeof RESUME_TEMPLATE;
export type ResumeFont = keyof typeof RESUME_FONT;
export type LogoPosition = (typeof LOGO_POSITIONS)[number];
export type PhotoShape = (typeof PHOTO_SHAPES)[number];
export type LinkStyle = (typeof LINK_STYLES)[number];
export type MarginSide = "top" | "right" | "bottom" | "left";
export type ResumeStyle = {
  template: ResumeTemplate; font: ResumeFont; bodySize: number; lineHeight: number; sectionGap: number; itemGap: number;
  margin: Record<MarginSide, number>; accent: string; photo: boolean; logo: string | null;
  logoPosition?: LogoPosition; logoHeight?: number; photoShape?: PhotoShape; photoWidth?: number; linkStyle?: LinkStyle;
  /** Per-doc photo snapshot used by the "save as copy" path so the master's global profile photo stays untouched. */
  photoFile?: string | null;
};

/** Old docs carry doc.template; resolveStyle reads it as style. */
export const LEGACY_TEMPLATE: Record<string, Record<string, unknown>> = {
  single: { template: "clear" }, compact: { template: "compact" }, photo: { template: "clear", photo: true },
};
export const STYLE_RANGE = { bodySize: [8, 14], lineHeight: [1.0, 2.0], sectionGap: [0, 30], itemGap: [0, 20] } as const;
export const MEDIA_RANGE = { logoHeight: [8, 28], photoWidth: [16, 34] } as const;
export const MARGIN_RANGE = [3, 30] as const;
export const STYLE_KEYS = [
  "template", "font", ...Object.keys(STYLE_RANGE), "margin", "accent", "photo", "logo",
  "logoPosition", "logoHeight", "photoShape", "photoWidth", "linkStyle",
] as const;
const SIDES: MarginSide[] = ["top", "right", "bottom", "left"];

// 导出 PDF 时伴侣注入内置 Noto Sans SC 子集（OFL 1.1）；网页预览/打印找不到时按系统字体回退。
// 只给 sans 接内置黑体；serif（kami 默认）和 kai 保持系统宋体/楷体。
export const FONTS: Record<ResumeFont, string> = {
  sans: '"OfferU Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", "Noto Sans CJK SC", system-ui, sans-serif',
  serif: '"Source Han Serif SC", "Noto Serif SC", "Noto Serif CJK SC", "Songti SC", "STSong", "SimSun", Georgia, serif',
  kai: '"Kaiti SC", "STKaiti", "KaiTi", "Noto Serif SC", serif',
};

type Typography = Omit<ResumeStyle, "template" | "photo" | "logo" | "logoPosition" | "logoHeight" | "photoShape" | "photoWidth" | "linkStyle">;
// classic 照用户留档简历量；notion 对标现代扁平 Tag 科技简历；clear 对标超级简历；kami 沿用 Kami 版式；compact 给内容多的人。
export const STYLE_DEFAULTS: Record<ResumeTemplate, Typography> = {
  classic: { font: "sans", bodySize: 10.5, lineHeight: 1.3, sectionGap: 10, itemGap: 3, margin: { top: 7, right: 8, bottom: 7, left: 8 }, accent: "#000000" },
  notion: { font: "sans", bodySize: 9.4, lineHeight: 1.4, sectionGap: 8.5, itemGap: 4.5, margin: { top: 8, right: 11, bottom: 8, left: 11 }, accent: "#1D4ED8" },
  clear: { font: "sans", bodySize: 9.5, lineHeight: 1.45, sectionGap: 9, itemGap: 4.5, margin: { top: 11, right: 13, bottom: 11, left: 13 }, accent: "#141413" },
  kami: { font: "serif", bodySize: 9.2, lineHeight: 1.42, sectionGap: 16, itemGap: 7, margin: { top: 11, right: 13, bottom: 11, left: 13 }, accent: "#1B365D" },
  compact: { font: "sans", bodySize: 9.2, lineHeight: 1.4, sectionGap: 7, itemGap: 3, margin: { top: 10, right: 12, bottom: 10, left: 12 }, accent: "#1D1D1F" },
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** doc.style: unknown keys and out-of-range values are errors, never clamped. */
export function checkStyle(style: unknown): void {
  if (!isObject(style)) throw new CoreError("doc.style 要是对象");
  // photoFile is an internal per-doc snapshot written by the save-as-copy path; it is not part
  // of the public style surface, so keep it out of STYLE_KEYS (and the Python-parity error list).
  const unknown = Object.keys(style).filter((k) => k !== "photoFile" && !(STYLE_KEYS as readonly string[]).includes(k)).sort();
  if (unknown.length) throw new CoreError(`doc.style 没有 ${unknown.join(", ")}；可用：${STYLE_KEYS.join(", ")}`);
  const number = (key: string, value: unknown, low: number, high: number): void => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < low || value > high) {
      throw new CoreError(`doc.style.${key} 要在 ${RANGE_TEXT[key] ?? `${low}–${high}`} 之间`);
    }
  };
  for (const [key, value] of Object.entries(style)) {
    if (value === null || value === undefined) continue;
    if (key === "template" && !(typeof value === "string" && Object.hasOwn(RESUME_TEMPLATE, value))) {
      throw new CoreError(`doc.style.template 只能是 ${Object.keys(RESUME_TEMPLATE).join(", ")}`);
    }
    if (key === "font" && !(typeof value === "string" && Object.hasOwn(RESUME_FONT, value))) {
      throw new CoreError(`doc.style.font 只能是 ${Object.keys(RESUME_FONT).join(", ")}`);
    }
    if (key in STYLE_RANGE) {
      const [low, high] = STYLE_RANGE[key as keyof typeof STYLE_RANGE];
      number(key, value, low, high);
    }
    if (key in MEDIA_RANGE) {
      const [low, high] = MEDIA_RANGE[key as keyof typeof MEDIA_RANGE];
      number(key, value, low, high);
    }
    if (key === "margin") {
      if (!isObject(value) || Object.keys(value).some((side) => !(SIDES as string[]).includes(side))) {
        throw new CoreError("doc.style.margin 是 {top, right, bottom, left}，单位 mm");
      }
      for (const [side, mm] of Object.entries(value)) number(`margin.${side}`, mm, ...MARGIN_RANGE);
    }
    if (key === "accent" && !(typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value))) {
      throw new CoreError("doc.style.accent 要是 #RRGGBB");
    }
    if (key === "photo" && typeof value !== "boolean") throw new CoreError("doc.style.photo 是 true / false");
    if (key === "logo" && !(typeof value === "string" && value && baseName(value) === value)) {
      throw new CoreError("doc.style.logo 是上传（POST /api/files）返回的文件名");
    }
    if (key === "photoFile" && !(typeof value === "string" && value && baseName(value) === value)) {
      throw new CoreError("doc.style.photoFile 是上传（POST /api/files）返回的文件名");
    }
    if (key === "logoPosition" && !(typeof value === "string" && (LOGO_POSITIONS as readonly string[]).includes(value))) {
      throw new CoreError(`doc.style.logoPosition 只能是 ${LOGO_POSITIONS.join(", ")}`);
    }
    if (key === "photoShape" && !(typeof value === "string" && (PHOTO_SHAPES as readonly string[]).includes(value))) {
      throw new CoreError(`doc.style.photoShape 只能是 ${PHOTO_SHAPES.join(", ")}`);
    }
    if (key === "linkStyle" && !(typeof value === "string" && (LINK_STYLES as readonly string[]).includes(value))) {
      throw new CoreError(`doc.style.linkStyle 只能是 ${LINK_STYLES.join(", ")}`);
    }
  }
}

/** Bounds as Python prints them (lineHeight's are floats: 1.0–2.0). */
const RANGE_TEXT: Record<string, string> = { lineHeight: "1.0–2.0" };

/** Path(name).name: last component, either separator (the Windows-safe reading). */
export const baseName = (name: string): string => name.split(/[\\/]/).pop() ?? "";

/** Template defaults < old doc.template < doc.style. Always returns every core key; optional media/link overrides preserved when provided. */
export function resolveStyle(style?: unknown, legacyTemplate?: unknown): ResumeStyle {
  const legacy = typeof legacyTemplate === "string" && Object.hasOwn(LEGACY_TEMPLATE, legacyTemplate)
    ? LEGACY_TEMPLATE[legacyTemplate]
    : undefined;
  const given: Record<string, unknown> = { ...legacy };
  if (isObject(style)) for (const [k, v] of Object.entries(style)) if (v !== null && v !== undefined) given[k] = v;
  const template: ResumeTemplate = typeof given.template === "string" && Object.hasOwn(RESUME_TEMPLATE, given.template)
    ? given.template as ResumeTemplate
    : "classic";
  const base = STYLE_DEFAULTS[template];
  const margin = { ...base.margin, ...(isObject(given.margin) ? given.margin : {}) } as Record<MarginSide, number>;
  return { ...base, photo: false, logo: null, ...given, template, margin } as ResumeStyle;
}

export function styleVars(style: ResumeStyle): string {
  const margin = SIDES.map((side) => `--margin-${side}: ${style.margin[side]}mm;`).join(" ");
  let css = `.resume { --font: ${FONTS[style.font]}; --body-size: ${style.bodySize}pt; `
    + `--line-height: ${style.lineHeight}; --section-gap: ${style.sectionGap}pt; `
    + `--item-gap: ${style.itemGap}pt; --accent: ${style.accent}; ${margin} }`;
  const overrides: string[] = [];
  if (typeof style.logoHeight === "number") {
    overrides.push(`.resume .logo { height: ${style.logoHeight}mm; max-width: ${Math.round(style.logoHeight * 3.8)}mm; }`);
  }
  if (typeof style.photoWidth === "number") {
    overrides.push(`.resume .photo { width: ${style.photoWidth}mm; height: ${Math.round(style.photoWidth * 1.32)}mm; }`);
    overrides.push(`.resume.ou-photo-circle .photo { height: ${style.photoWidth}mm; }`);
  }
  if (style.logoPosition === "left") {
    overrides.push(`.resume.ou-logo-left .logo { float: left; margin: 0 4.5mm 2.5mm 0; } .resume.ou-logo-left.logo-on h1, .resume.ou-logo-left.logo-on p.contact { text-align: right; }`);
  } else if (style.logoPosition === "right") {
    overrides.push(`.resume.ou-logo-right .logo { float: right; margin: 0 0 2.5mm 4.5mm; } .resume.ou-logo-right.logo-on h1, .resume.ou-logo-right.logo-on p.contact { text-align: left; }`);
  }
  if (style.photoShape === "rect") overrides.push(`.resume.ou-photo-rect .photo { border-radius: 0; }`);
  if (style.photoShape === "rounded") overrides.push(`.resume.ou-photo-rounded .photo { border-radius: 2mm; }`);
  if (style.photoShape === "circle") overrides.push(`.resume.ou-photo-circle .photo { border-radius: 50%; object-fit: cover; height: ${style.photoWidth ?? 25}mm; }`);
  if (style.linkStyle === "pill") {
    overrides.push(`.resume.ou-link-pill a { display: inline; padding: 0.25mm 1.8mm; margin: 0 0.5mm; border-radius: 1.1mm; background: #edf4ff; color: #2563eb; border: 0.22mm solid #d0e2ff; font-size: 0.88em; font-weight: 500; line-height: 1.32; text-decoration: none; white-space: normal; overflow-wrap: anywhere; word-break: break-word; max-width: 100%; vertical-align: baseline; -webkit-box-decoration-break: clone; box-decoration-break: clone; }`);
  } else if (style.linkStyle === "underline") {
    overrides.push(`.resume.ou-link-underline a { color: #2563eb; text-decoration: underline; text-underline-offset: 1.5px; white-space: normal; overflow-wrap: anywhere; word-break: break-word; -webkit-box-decoration-break: clone; box-decoration-break: clone; }`);
  } else if (style.linkStyle === "plain") {
    overrides.push(`.resume.ou-link-plain a { color: inherit; text-decoration: none; background: transparent; border: 0; padding: 0; margin: 0; }`);
  }
  if (overrides.length) css += "\n" + overrides.join("\n");
  return css;
}
