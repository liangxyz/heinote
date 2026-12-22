import { installTextLookup } from "./binding";
import { parseFieldKey } from "./ot/page";
import { collabState, sessionForPage } from "./client-state";
import { registeredField } from "./client-session-ops";
// Side-effect import ensures WebSocket connection hook is wired before any page opens.
import "./client-socket";

installTextLookup((pageId, key) => {
  const session = collabState.sessionsByPage.get(pageId);
  return session ? registeredField(session, key) : null;
});

declare global {
  interface Window {
    __collabSession?: (pageId: string) => boolean;
  }
}
if (typeof window !== "undefined") {
  window.__collabSession = (pageId) => Boolean(sessionForPage(pageId));
}

export type { LocalPageChange, SemanticLocalOpInput } from "./client-state";

export {
  collaborationAccount,
  collaborationVersion,
  hasPendingRawPageWrites,
  installPendingWriteChecker,
  installRecordReader,
  installRecordRefresh,
  installSnapshotConsumer,
  installUndoSubmitter,
  isCollaborationConnected,
  onCollaborationConnection,
  subscribeCollaboration,
} from "./client-state";

export {
  collaborationFieldTick,
  consumePendingCaretOps,
  readSessionField,
} from "./client-session-ops";

export {
  activeSessionPageIds,
  activeSessionRecords,
  applyAcceptedRawRecord,
  awaitCollaborativeBasis,
  closeCollaborativePage,
  collaborativePageOpening,
  connectedPage,
  hasActiveSession,
  hasEditableSession,
  openCollaborativePage,
  openWhenDocument,
  pageBasis,
  refreshCollaborativePage,
  resetRefusedPage,
  syncPageGap,
} from "./client-sync";

export {
  closeCollaboration,
  configureCollaboration,
  disconnectRemoteCollaboration,
  onScopeChange,
  sendSpacePresence,
  subscribeAuthRequests,
  subscribeChatEvents,
  subscribeDesktopNavigate,
  subscribeImportUpdates,
  subscribeJoinRequests,
  subscribeJoinResolved,
  subscribeSpaceDelta,
  subscribeSpacePresence,
  subscribeSpacesChanged,
} from "./client-socket";

export {
  canTextHistory,
  discardTextRedo,
  latestTextHistory,
  pagePresenceAnchor,
  projectRemotePresence,
  replayTextHistory,
  setTextHistoryView,
  stopTextHistory,
  textHistoryTime,
  withStructureText,
} from "./client-history";

export {
  acknowledgePageBatch,
  bindPendingRequest,
  coalescePageOps,
  failPageBatch,
  preparePendingSubmissions,
  rebasePendingPageBatch,
  recordLocalSemanticOps,
  recordLocalTextEdit,
  recordTextManaged,
  restoreJournalPageBatches,
  restoreJournalPageOps,
} from "./client-edits";

/** Expose `parseFieldKey` convenience for UI layers. */
export { parseFieldKey };
