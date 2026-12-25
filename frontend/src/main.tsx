import { isTauri } from "@tauri-apps/api/core";
import { createRoot } from "react-dom/client";
import { HashRouter, Route, Routes } from "react-router-dom";
import { lazy, Suspense } from "react";

import "@/app/globals.css";
import { Providers } from "@/app/providers";
import { WorkbenchShell } from "@/components/workbench/WorkbenchShell";
import { OfferURoutes } from "@/vite/OfferURoutes";
import { AppErrorBoundary } from "@/components/layout/AppErrorBoundary";
import { installStaleChunkReload } from "@/lib/chunkReload";
import { LOCAL_WEB, probeCompanionServedRuntime, setCompanionServedRuntime } from "@/lib/local/mode";

installStaleChunkReload();

const PairPage = lazy(() => import("@/vite/PairPage"));
const SyncPairPage = lazy(() => import("@/vite/SyncPairPage"));

// Runtime detection on loopback (both standard `npm run build` and `VITE_OFFERU_MODE=local-web`):
// - Outside Tauri, probe same-origin GET /api/health strictly (`runtime === "node" && storage === "sqlite"`).
//   If confirmed, talk straight to same-origin SQLite (even on custom ports like :18768) and skip IndexedDB.
// - If not companion-served (e.g. Vite dev :7410/:5173 returns HTML), standard builds stay pointed at :8766;
//   local-web builds install the in-page IndexedDB backend and restore any paired bridge.
if (!isTauri() && await probeCompanionServedRuntime()) {
  setCompanionServedRuntime(true);
} else if (LOCAL_WEB) {
  const [{ installLocalBackend }, { restoreLocalBridge }] = await Promise.all([
    import("@/lib/local/backend"),
    import("@/lib/bridge"),
  ]);
  installLocalBackend();
  await restoreLocalBridge();
}

const root = document.getElementById("root");
if (!root) throw new Error("OfferU root element was not found");

document.body.className =
  "offeru-viewport-min-height overflow-hidden text-[var(--foreground)] antialiased";

createRoot(root).render(
  <AppErrorBoundary>
  <HashRouter>
    <Routes>
      <Route path="/pair/:code" element={<Suspense fallback={null}><PairPage /></Suspense>} />
      {/* `offeru sync pair` link: one passphrase field, outside the workbench shell. */}
      <Route path="/sync/pair" element={<Suspense fallback={null}><SyncPairPage /></Suspense>} />
      <Route path="*" element={
        <Providers>
          <WorkbenchShell>
            <OfferURoutes />
          </WorkbenchShell>
        </Providers>
      } />
    </Routes>
  </HashRouter>
  </AppErrorBoundary>,
);
