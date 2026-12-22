import { useCallback, useEffect, useRef } from "react";
import { isLoadedPage } from "../core/block-tree";
import type { BlockMutation, NotePage, PageVersion } from "../core/types";
import { canRestorePage as canRestorePageIn, descendantPageIds } from "../core/page-tree";
import {
  runApplyBlockMutations,
  runCopyPageTo,
  runCreatePage,
  runDuplicateNow,
  runMovePages,
  runUpdatePage,
  type CreatePageOptions,
  type MovePageOptions,
  type MovePagesOptions,
  type PageOpsDeps,
  type PagePatch,
} from "./workspace-page-ops-tree";
import {
  checkCanDeleteVersion,
  runArchivePages,
  runCheckpointPage,
  runConvertDatabaseToDocument,
  runConvertDocumentToDatabase,
  runDeletePage,
  runDeletePages,
  runDeleteVersion,
  runGroupPagesIntoDatabase,
  runRestorePages,
  runRestoreVersion,
  runSavePinnedVersion,
  runSetPagesShelved,
} from "./workspace-page-ops-lifecycle";

export type { CreatePageOptions, MovePageOptions, MovePagesOptions, PageOpsDeps, PagePatch } from "./workspace-page-ops-tree";

export function useWorkspacePageOps({
  document,
  platform,
  activeSpaceId,
  selectedPageId,
  selectedRef,
  spaces,
  spacesRef,
  commit,
  selectPage,
  setSelectedPageId,
  setEmptySpaceId,
}: PageOpsDeps) {
  /* Leaving a page checkpoints it. Without this, page history only ever holds
     renames, and the panel has nothing worth restoring. `checkpointPage`
     discards a snapshot identical to the last one, so simply walking the tree
     records nothing. */
  const previousPageId = useRef("");

  const createPage = useCallback(
    (parentId: string | null = null, kind: NotePage["kind"] = "document", options: CreatePageOptions = {}) =>
      runCreatePage({ document, platform, activeSpaceId, spacesRef, commit, selectPage }, parentId, kind, options),
    [commit, document, platform, activeSpaceId, spacesRef, selectPage],
  );
  const updatePage = useCallback((pageId: string, patch: PagePatch) => runUpdatePage({ document, platform, commit }, pageId, patch), [commit, document, platform]);
  const duplicateNow = useCallback(
    (pageId: string, options: { block?: boolean; sameTitle?: boolean; toPersonal?: boolean } = {}) =>
      runDuplicateNow({ document, platform, spacesRef, commit }, pageId, options),
    [commit, document, platform, spacesRef],
  );
  const duplicatePage = useCallback((pageId: string, options: { block?: boolean; sameTitle?: boolean; toPersonal?: boolean } = {}) => {
    if (!document || !platform) return null;
    const needed = [pageId, ...descendantPageIds(document.state.pages, pageId)];
    const missing = needed.filter((id) => !isLoadedPage(document.state.pages[id]));
    if (missing.length) {
      void document.loadPages(missing).then(() => duplicateNow(pageId, options)).catch(() => undefined);
      return null;
    }
    return duplicateNow(pageId, options);
  }, [document, platform, duplicateNow]);
  const copyPageTo = useCallback((pageId: string, parentId: string | null) => runCopyPageTo({ document, platform }, pageId, parentId), [document, platform]);
  const movePages = useCallback(
    (pageIds: readonly string[], parentId: string | null, options: MovePagesOptions = {}) =>
      runMovePages({ document, platform, spacesRef, commit }, pageIds, parentId, options),
    [commit, document, platform, spacesRef],
  );
  const movePage = useCallback((pageId: string, parentId: string | null, options: MovePageOptions = {}) => {
    movePages([pageId], parentId, {
      ...(options.sidebarOrder !== undefined ? { sidebarOrders: { [pageId]: options.sidebarOrder } } : {}),
      ...(options.rewriteOrders ? { rewriteOrders: options.rewriteOrders } : {}),
    });
  }, [movePages]);
  const applyBlockMutations = useCallback((pageId: string, mutations: BlockMutation[]) => runApplyBlockMutations({ document, platform, commit }, pageId, mutations), [commit, document, platform]);
  const checkpointPage = useCallback((pageId: string, summary: string) => runCheckpointPage({ document, platform, spaces }, pageId, summary), [document, platform, spaces]);

  useEffect(() => {
    const leaving = previousPageId.current;
    previousPageId.current = selectedPageId;
    if (leaving && leaving !== selectedPageId) checkpointPage(leaving, "Edited page");
  }, [checkpointPage, selectedPageId]);

  const setPagesShelved = useCallback((pageIds: readonly string[], shelved: boolean) => runSetPagesShelved({ document, platform, spacesRef, commit }, pageIds, shelved), [commit, document, platform, spacesRef]);
  const setPageShelved = useCallback((pageId: string, shelved: boolean) => { setPagesShelved([pageId], shelved); }, [setPagesShelved]);
  const archivePages = useCallback((pageIds: readonly string[]) => runArchivePages({ document, selectedRef, spacesRef, commit, setEmptySpaceId, setSelectedPageId }, pageIds), [commit, document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId]);
  const archivePage = useCallback((pageId: string) => { archivePages([pageId]); }, [archivePages]);
  const restorePages = useCallback((pageIds: readonly string[], options: { select?: boolean } = {}) => runRestorePages({ document, spacesRef, commit, selectPage }, pageIds, options), [commit, document, selectPage, spacesRef]);
  const restorePage = useCallback((pageId: string, options: { select?: boolean } = {}) => {
    if (!document || !canRestorePageIn(document.state.pages, spacesRef.current, pageId)) return;
    const result = restorePages([pageId], { select: false });
    if (result.restored.length && options.select !== false) selectPage(pageId);
  }, [document, restorePages, selectPage, spacesRef]);
  const deletePages = useCallback((pageIds: readonly string[]) => runDeletePages({ document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId }, pageIds), [document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId]);
  const deletePage = useCallback((pageId: string) => runDeletePage({ document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId }, pageId), [document, selectedRef, spacesRef, setEmptySpaceId, setSelectedPageId]);
  const restoreVersion = useCallback((pageId: string, version: PageVersion) => runRestoreVersion({ document, platform }, pageId, version), [document, platform]);
  const savePinnedVersion = useCallback((pageId: string, summary?: string) => runSavePinnedVersion({ document, platform }, pageId, summary), [document, platform]);
  const deleteVersion = useCallback((pageId: string, versionId: string) => runDeleteVersion({ document, platform }, pageId, versionId), [document, platform]);
  const canDeleteVersion = useCallback((pageId: string, version: PageVersion) => checkCanDeleteVersion({ document, platform, spaces }, pageId, version), [document, platform, spaces]);
  const groupPagesIntoDatabase = useCallback((pageIds: readonly string[]) => runGroupPagesIntoDatabase({ document, platform, spacesRef, commit, selectPage }, pageIds), [commit, document, platform, selectPage, spacesRef]);
  const convertDocumentToDatabase = useCallback((pageId: string) => runConvertDocumentToDatabase({ document, platform, spacesRef, commit }, pageId), [commit, document, platform, spacesRef]);
  const convertDatabaseToDocument = useCallback((databaseId: string) => runConvertDatabaseToDocument({ document, platform, spacesRef, commit }, databaseId), [commit, document, platform, spacesRef]);

  return {
    createPage, updatePage, duplicatePage, copyPageTo, movePage, movePages,
    groupPagesIntoDatabase, convertDocumentToDatabase, convertDatabaseToDocument,
    applyBlockMutations, checkpointPage, setPageShelved, setPagesShelved,
    archivePage, archivePages, restorePage, restorePages, deletePage, deletePages,
    restoreVersion, savePinnedVersion, deleteVersion, canDeleteVersion,
  };
}
