import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { NotebookPen } from "lucide-react";
import { ErrorBoundary } from "./app/ErrorBoundary";
import { DesktopFallbackChrome } from "./components/DesktopWindowControls";
import { initDesktopShell } from "./platform/desktop-shell";
import {
  initPwaInstallListeners,
  installStandaloneExternalLinkHandler,
  registerPwaServiceWorker,
} from "./platform/pwa";
import "./styles/index.css";
import "./styles/standalone.css";
import "./components/desktop-chrome.css";

initDesktopShell();
initPwaInstallListeners();
installStandaloneExternalLinkHandler();

const bootPublicShare = document.querySelector<HTMLMetaElement>('meta[name="heinote-public-share"]')?.content?.trim() || "";
const isPublicShare = window.location.pathname.startsWith("/s/") || Boolean(bootPublicShare);
const isRemoteMountLanding = window.location.pathname.startsWith("/m/");
const PublicShare = lazy(() => import("./features/share/PublicShare").then((module) => ({ default: module.PublicShare })));
const RemoteMountLanding = lazy(() => import("./features/share/RemoteMountLanding").then((module) => ({ default: module.RemoteMountLanding })));
const AuthGate = lazy(() => import("./features/account/AuthGate").then((module) => ({ default: module.AuthGate })));
const WorkspaceShell = lazy(() => import("./app/WorkspaceShell").then((module) => ({ default: module.WorkspaceShell })));

const loadingScreen = (
  <div className="state-screen state-screen--loading" role="status" aria-label="正在打开小黑笔记">
    <span className="state-screen__mark"><NotebookPen size={20} /></span>
    <p>正在打开小黑笔记…</p>
  </div>
);

/* Two boundaries, so a render error never leaves a blank window. One inside
   the workspace, around what draws it: the workspace stays open behind the
   message and goes on saving what was written. One outside everything, for
   an error in the workspace itself: Try again opens it afresh. */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DesktopFallbackChrome />
    <ErrorBoundary>
      {isRemoteMountLanding ? (
        <Suspense fallback={loadingScreen}><RemoteMountLanding /></Suspense>
      ) : isPublicShare ? (
        <Suspense fallback={loadingScreen}><PublicShare token={bootPublicShare || undefined} siteRoot={Boolean(bootPublicShare)} /></Suspense>
      ) : (
        <Suspense fallback={loadingScreen}>
          <AuthGate>
            <Suspense fallback={loadingScreen}>
              <WorkspaceShell />
            </Suspense>
          </AuthGate>
        </Suspense>
      )}
    </ErrorBoundary>
  </StrictMode>,
);

/* Load Noto Sans SC Variable and Noto Sans Mono Variable asynchronously after
   first paint so initial CSS stays render-unblocked (UC-56), then all
   platforms — Windows and macOS alike — render CJK and monospace consistently
   with continuous 100–900 weights instead of platform fallbacks. */
queueMicrotask(() => {
  void import("./styles/noto-sans");
  void registerPwaServiceWorker();
});
