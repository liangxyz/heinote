import { useCallback, useEffect, useMemo } from "react";
import { hasCjkItalic } from "../../core/inline-content";
import { normalizeStoredFile } from "../../core/files";
import { spaceOfPage } from "../../core/page-tree";
import { pageTitleContent } from "../../core/title";
import type { BlockTree, NotePage } from "../../core/types";
import type { ToastTone } from "../../components/Toast";
import type { PlatformClient } from "../../platform/client";
import { loadPageFonts } from "../../platform/fonts";
import type { WorkspaceDocument, WorkspaceMutation } from "../../platform/workspace-document";
import { settleCover, useHomedCovers } from "./CoverImage";
import { rememberIconFile, settleIcon, useHomedIcons } from "./PageIcon";
import { isImageType, refuseFiles, stageFile, type StagedFile } from "./file-store";
import { pageCover, pageFont, pageIcon } from "./page-decoration";
import type { EmbedOptions } from "./editor-state";
import type { StandaloneEditorOptions } from "./document-types";

interface PageDecorationParams {
  page: NotePage;
  pages: Record<string, NotePage>;
  embed: EmbedOptions | undefined;
  readOnly: boolean;
  standalone: StandaloneEditorOptions | undefined;
  subtreeRootId: string | undefined;
  tree: BlockTree;
  platform: PlatformClient | null;
  workspace: WorkspaceDocument | null;
  commitWrites(mutations: readonly WorkspaceMutation[], record?: boolean): void;
  updatePage(pageId: string, patch: Partial<NotePage>): void;
  toast(message: string, tone?: ToastTone): void;
}

async function stageDecorationImage(
  source: File,
  kind: "cover" | "icon",
  pageId: string,
  pages: Record<string, NotePage>,
  platform: PlatformClient,
  toast: (message: string, tone?: ToastTone) => void,
): Promise<StagedFile | null> {
  if (!isImageType(source.type)) {
    toast(
      kind === "cover"
        ? "A cover is a picture — PNG, JPEG, GIF or WebP."
        : "An icon is a picture — PNG, JPEG, GIF or WebP.",
      "error",
    );
    return null;
  }
  const refusal = refuseFiles([source]);
  if (refusal) {
    toast(refusal, "error");
    return null;
  }
  try {
    return await stageFile(platform.files, source, {
      pageId,
      owner: platform.bootstrap.user.id,
      space: spaceOfPage(pages, pageId),
    });
  } catch {
    toast("Could not read that picture", "error");
    return null;
  }
}

export function usePageDecoration({
  page,
  pages,
  embed,
  readOnly,
  standalone,
  subtreeRootId,
  tree,
  platform,
  workspace,
  commitWrites,
  updatePage,
  toast,
}: PageDecorationParams) {
  const cover = useMemo(() => pageCover({ cover: page.cover, cover_image: page.cover_image }), [page.cover, page.cover_image]);
  const titleContent = useMemo(() => pageTitleContent({ title: page.title, title_content: page.title_content }), [page.title, page.title_content]);
  const icon = useMemo(() => pageIcon({ icon: page.icon, icon_image: page.icon_image }), [page.icon, page.icon_image]);
  const font = pageFont(page);

  const uploadCover = useCallback(async (source: File) => {
    if (!platform || readOnly) return;
    const pageId = page.id;
    const before = { cover: page.cover, cover_image: page.cover_image };
    const staged = await stageDecorationImage(source, "cover", pageId, pages, platform, toast);
    if (!staged) return;
    updatePage(pageId, { cover_image: staged.file, cover: undefined });
    try {
      const stored = await staged.transfer();
      if (stored.preview) settleCover({ document: workspace, commitWrites }, pageId, staged.file.path, stored);
    } catch {
      const current = workspace?.state.pages[pageId];
      if (current && normalizeStoredFile(current.cover_image)?.path === staged.file.path) {
        commitWrites((["cover", "cover_image"] as const).map((key) => (before[key] === undefined
          ? { type: "delete" as const, path: ["pages", pageId, key] }
          : { type: "set" as const, path: ["pages", pageId, key], value: before[key] })), false);
      }
      toast("Could not upload that picture", "error");
    }
  }, [commitWrites, page.cover, page.cover_image, page.id, pages, platform, readOnly, toast, updatePage, workspace]);

  const uploadIcon = useCallback(async (source: File, pageId: string) => {
    if (!platform || readOnly) return;
    const before = { icon: pages[pageId]?.icon, icon_image: pages[pageId]?.icon_image };
    const staged = await stageDecorationImage(source, "icon", pageId, pages, platform, toast);
    if (!staged) return;
    updatePage(pageId, { icon_image: staged.file });
    try {
      const stored = await staged.transfer();
      if (stored.preview) settleIcon({ document: workspace, commitWrites }, pageId, staged.file.path, stored);
      rememberIconFile(platform.bootstrap.user.id, stored);
    } catch {
      const current = workspace?.state.pages[pageId];
      if (current && normalizeStoredFile(current.icon_image)?.path === staged.file.path) {
        commitWrites((["icon", "icon_image"] as const).map((key) => (before[key] === undefined
          ? { type: "delete" as const, path: ["pages", pageId, key] }
          : { type: "set" as const, path: ["pages", pageId, key], value: before[key] })), false);
      }
      toast("Could not upload that picture", "error");
    }
  }, [commitWrites, pages, platform, readOnly, toast, updatePage, workspace]);

  useHomedCovers(embed || readOnly || standalone || subtreeRootId ? [] : [page], spaceOfPage(pages, page.id));
  useHomedIcons(embed || readOnly || standalone || subtreeRootId ? [] : [page], spaceOfPage(pages, page.id));

  const setIn = embed ? pageFont(pages[embed.topPageId] ?? page) : font;
  const cjkItalic = useMemo(() => Object.values(tree.by_id).some((block) => hasCjkItalic(block.content)), [tree]);
  useEffect(() => loadPageFonts(setIn, cjkItalic), [cjkItalic, setIn]);

  return { cover, titleContent, icon, font, uploadCover, uploadIcon };
}
