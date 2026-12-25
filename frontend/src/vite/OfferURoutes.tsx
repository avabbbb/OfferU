import { lazy, Suspense, useEffect } from "react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router-dom";

import { AppErrorBoundary } from "@/components/layout/AppErrorBoundary";
import { PageLoading } from "@/components/layout/PageState";
import { openAgentDialog, type AgentDialogKind } from "@/lib/agentDialogBus";

const TodayPage = lazy(() => import("@/app/page"));
const JobsPage = lazy(() => import("@/app/jobs/page"));
const JobDetailPage = lazy(() => import("@/app/jobs/[id]/page"));
const ResumePage = lazy(() => import("@/app/resume/page"));
const ProfilePage = lazy(() => import("@/app/profile/page"));
const InterviewPage = lazy(() => import("@/app/interview/page"));
const InterviewReviewPage = lazy(() => import("@/app/interview/review/page"));
const AIInterviewPage = lazy(() => import("@/app/interview/ai/page"));
const PoseInterviewPage = lazy(() => import("@/app/interview/pose/page"));
const SettingsPage = lazy(() => import("@/app/settings/page"));
function AgentDialogRoute({
  kind,
  title,
  description,
  actionLabel,
  testId,
}: {
  kind: AgentDialogKind;
  title: string;
  description: string;
  actionLabel: string;
  testId: string;
}) {
  useEffect(() => {
    openAgentDialog(kind);
  }, [kind]);

  return (
    <section
      className="ou-page ou-page-reading space-y-4"
      data-testid={testId}
      aria-label={title}
    >
      <div className="ou-sheet space-y-3 p-6">
        <h1 className="text-[length:var(--ou-type-section)] font-semibold text-[var(--ou-text-primary)]">
          {title}
        </h1>
        <p className="text-[length:var(--ou-type-body)] text-[var(--ou-text-secondary)]">
          {description}
        </p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            className="ou-button ou-button-primary ou-button-sm"
            onClick={() => openAgentDialog(kind)}
          >
            {actionLabel}
          </button>
          <Link to="/" className="ou-button ou-button-secondary ou-button-sm no-underline">
            返回今天
          </Link>
        </div>
      </div>
    </section>
  );
}

function RouteFallback() {
  return <PageLoading label="正在打开工作区…" />;
}

export function OfferURoutes() {
  const { pathname } = useLocation();
  return (
    <AppErrorBoundary scope="route" resetKey={pathname}>
    <Suspense fallback={<RouteFallback />}>
      <Routes>
        <Route path="/" element={<TodayPage />} />
        <Route path="/jobs" element={<JobsPage />} />
        <Route path="/jobs/:id" element={<JobDetailPage />} />
        <Route path="/resume" element={<ResumePage />} />
        <Route path="/resume/:id" element={<ResumePage />} />
        <Route path="/optimize" element={<Navigate replace to="/resume" />} />
        <Route path="/applications" element={<Navigate replace to="/jobs" />} />
        <Route path="/interview" element={<InterviewPage />} />
        <Route path="/interview/review" element={<InterviewReviewPage />} />
        <Route path="/interview/ai" element={<AIInterviewPage />} />
        <Route path="/interview/pose" element={<PoseInterviewPage />} />
        <Route path="/calendar" element={<Navigate replace to="/jobs?view=calendar" />} />
        <Route
          path="/memory"
          element={
            <AgentDialogRoute
              kind="memory"
              title="记忆与偏好"
              description="查看、确认待生效经历、添加偏好规则，或随时忘记某条长期记忆（所有改动可撤销）。"
              actionLabel="打开记忆与偏好"
              testId="memory-route-page"
            />
          }
        />
        <Route
          path="/skills"
          element={
            <AgentDialogRoute
              kind="skills"
              title="Skill Hub · 技能与进化"
              description="查看内置方法与个人沉淀的专属 Skill、切换执行权限，或从反馈提炼可验证的新技能。"
              actionLabel="打开 Skill Hub"
              testId="skills-route-page"
            />
          }
        />
        <Route path="/profile" element={<ProfilePage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/analytics" element={<Navigate replace to="/" />} />
        <Route path="/scraper" element={<Navigate replace to="/jobs" />} />
        <Route path="*" element={<Navigate replace to="/" />} />
      </Routes>
    </Suspense>
    </AppErrorBoundary>
  );
}
