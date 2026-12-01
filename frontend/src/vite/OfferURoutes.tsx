import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";

import { AppErrorBoundary } from "@/components/layout/AppErrorBoundary";
import { PageLoading } from "@/components/layout/PageState";

const TodayPage = lazy(() => import("@/app/page"));
const ChatPage = lazy(() => import("@/app/chat/page"));
const CanvasPage = lazy(() => import("@/app/canvas/page"));
const JobsPage = lazy(() => import("@/app/jobs/page"));
const JobDetailPage = lazy(() => import("@/app/jobs/[id]/page"));
const ResumePage = lazy(() => import("@/app/resume/page"));
const ProfilePage = lazy(() => import("@/app/profile/page"));
const InterviewPage = lazy(() => import("@/app/interview/page"));
const InterviewReviewPage = lazy(() => import("@/app/interview/review/page"));
const AIInterviewPage = lazy(() => import("@/app/interview/ai/page"));
const PoseInterviewPage = lazy(() => import("@/app/interview/pose/page"));
const SettingsPage = lazy(() => import("@/app/settings/page"));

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
        <Route path="/chat" element={<ChatPage />} />
        <Route path="/canvas" element={<CanvasPage />} />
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
        
        <Route path="/profile" element={<ProfilePage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/agent" element={<Navigate replace to="/chat" />} />
        <Route path="/analytics" element={<Navigate replace to="/" />} />
        <Route path="/scraper" element={<Navigate replace to="/jobs" />} />
        <Route path="*" element={<Navigate replace to="/" />} />
      </Routes>
    </Suspense>
    </AppErrorBoundary>
  );
}
