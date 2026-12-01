import type { InterviewReview, REVIEW_OUTCOMES, ReviewQuestion } from "@offeru/core";

import { request } from "@/lib/api";

export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];
export type { InterviewReview, ReviewQuestion };

export type ReviewDraft = Omit<InterviewReview, "id" | "created_at" | "updated_at">;

const BASE = "/api/interviews/reviews";
const json = (body: unknown) => ({ body: JSON.stringify(body) });
const draftOf = (r: InterviewReview): ReviewDraft => ({
  job_id: r.job_id,
  company: r.company,
  role: r.role,
  round_label: r.round_label,
  interviewed_on: r.interviewed_on,
  outcome: r.outcome,
  summary: r.summary,
  transcript: r.transcript,
  questions: r.questions.map(({ question, answer, reflection, reaction }) => ({ question, answer, reflection, reaction })),
});

export const emptyQuestion = (): ReviewQuestion => ({ question: "", answer: "", reflection: "", reaction: "" });

export const listReviews = () => request<{ items: InterviewReview[] }>(BASE).then((r) => r.items);
export const createReview = (draft: Partial<ReviewDraft>) => request<InterviewReview>(BASE, { method: "POST", ...json(draft) });
export const saveReview = (review: InterviewReview) =>
  request<InterviewReview>(`${BASE}/${review.id}`, { method: "PUT", ...json(draftOf(review)) });
export const deleteReview = (id: number) => request<{ deleted: number }>(`${BASE}/${id}`, { method: "DELETE" });
export const extractQuestions = (transcript: string) =>
  request<{ questions: ReviewQuestion[] }>(`${BASE}/extract`, { method: "POST", ...json({ transcript }) }).then((r) => r.questions);

export function transcribeAudio(file: Blob, name: string) {
  const form = new FormData();
  form.append("file", file, name);
  return request<{ transcript: string }>(`${BASE}/transcribe`, { method: "POST", body: form, headers: {} }).then((r) => r.transcript);
}
export interface WeakTopic {
  title: string;
  advice: string;
  /** "复盘id:题序" */
  refs: string[];
}
export interface WeakSpots {
  topics: WeakTopic[];
  grouped_at: string | null;
  /** 归类之后复盘里卡住的题改过了 */
  stale: boolean;
}
export const getWeakSpots = () => request<WeakSpots>(`${BASE}/weak-spots`);
export const groupWeakSpots = () => request<WeakSpots>(`${BASE}/weak-spots`, { method: "POST" });
export const markApplicationRejected = (id: number) => request<{ workspace_status: string }>(`${BASE}/${id}/mark-rejected`, { method: "POST" });
