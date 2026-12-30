// One definition of the "original master resume" lock.
// A resume doc is the master only when it has no job binding AND is not itself a
// tailored/visual copy: copies keep job_id=null by design, so job_id alone is not enough.

export interface ResumeIdentityLike {
  kind?: unknown;
  job_id?: unknown;
  source_resume_id?: unknown;
  origin?: unknown;
}

export function isOriginalMasterResume(doc: ResumeIdentityLike | null | undefined): boolean {
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.kind !== "resume") return false;
  if (doc.job_id !== null && doc.job_id !== undefined) return false;
  if (typeof doc.source_resume_id === "number" && doc.source_resume_id > 0) return false;
  if (doc.origin === "tailored_copy") return false;
  return true;
}
