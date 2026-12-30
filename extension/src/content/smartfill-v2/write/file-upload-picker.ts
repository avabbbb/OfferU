// Choose the resume/CV file input when an ATS form has several upload controls.
// A resume label always wins; otherwise prefer the first input that is clearly not
// a cover letter / portfolio / transcript / photo upload, then fall back to the first.

export interface UploadFieldLike {
  label?: string;
  semanticLabel?: string;
  nearbyText?: string;
  moduleName?: string;
  level1Title?: string;
  level2Title?: string;
  placeholder?: string;
  name?: string;
  element?: HTMLElement | null;
}

const RESUME_UPLOAD_RE = /简历|resume|curriculum\s*vitae|(?:^|[^a-z])cv(?:[^a-z]|$)/i;
const OTHER_UPLOAD_RE = /求职信|cover\s*letter|作品集|portfolio|成绩单|transcript|照片|photo|avatar|证书|certificate|推荐信|reference\s*letter/i;

function uploadFieldText(field: UploadFieldLike): string {
  const element = field.element ?? null;
  return [
    field.label,
    field.semanticLabel,
    field.moduleName,
    field.level1Title,
    field.level2Title,
    field.placeholder,
    field.name,
    element?.getAttribute("id") || "",
    element?.getAttribute("aria-label") || "",
    field.nearbyText,
  ].filter(Boolean).join(" ");
}

export function pickResumeUploadField<T extends UploadFieldLike>(fields: readonly T[]): T | null {
  if (!fields.length) return null;
  const labeled = fields.map((field) => ({ field, text: uploadFieldText(field) }));
  const resume = labeled.find(({ text }) => RESUME_UPLOAD_RE.test(text));
  if (resume) return resume.field;
  const fallback = labeled.find(({ text }) => !OTHER_UPLOAD_RE.test(text));
  return (fallback ?? labeled[0]).field;
}
