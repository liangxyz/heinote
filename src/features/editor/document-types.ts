import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import type { Block, BlockTree, InlineContent } from "../../core/types";
import type { BlockActions } from "./BlockRow";
import { blockDefinition } from "./block-registry";
import type { MountHandle } from "./editor-state";

export interface StandaloneEditorOptions {
  onTreeChange(nextTree: BlockTree): void;
  autoFocus?: boolean;
  compact?: boolean;
  ariaLabel?: string;
  focusRequest?: { nonce: number; blockId?: string };
  onBlurOutside?(): void;
  onShortcut?(event: ReactKeyboardEvent): boolean;
  onFollowLink?(pageId: string, full: boolean): void;
  onUploadingChange?(uploading: boolean): void;
}

export interface SubtreeEditorOptions {
  rootId: string;
  autoFocus?: boolean;
  onExit?(): void;
}

/** The page menu open, and what it was opened from: a page drawn here as a
 *  block, this page's own frame when it is shown whole in another, a
 *  sub-page's row (or a folded database's), a line that is nothing but a
 *  page's link, or a database shown here. */
export type PageMenuOpen =
  | { from: "block"; id: string; anchor: AnchorRect }
  | { from: "frame"; anchor: AnchorRect }
  | { from: "link"; blockId: string; anchor: AnchorRect }
  | { from: "database" | "app"; key: string; pageId: string; anchor: AnchorRect; mount: MountHandle };

/** The picker open: a page's icon (this page's, or a block's — a block is a
 *  page), this page's cover, or a callout's emoji. */
export type PickerOpen =
  | { kind: "icon"; pageId: string; anchor: AnchorRect }
  | { kind: "cover"; anchor: AnchorRect }
  | { kind: "callout"; blockId: string; anchor: AnchorRect };

export type LinkedPickState = {
  blockId: string;
  stripped: InlineContent;
  pick: (databaseId: string, viewId: string) => void;
  anchor: AnchorRect | null;
};

export type SelectedToken =
  | { kind: "image"; blockId: string; offset: number; token: HTMLElement }
  | { kind: "file"; blockId: string; offset: number; token: HTMLElement }
  | { kind: "link"; blockId: string; href: string; anchor: HTMLAnchorElement }
  | { kind: "page"; blockId: string; offset: number; pageId: string; token: HTMLElement };

export type PictureMenuState = { blockId: string; offset: number; anchor: AnchorRect; inViewer?: boolean };
export type FileMenuState = { blockId: string; offset: number; anchor: AnchorRect };
export type QuotePopoverState = { blockId: string; anchor: AnchorRect; focusedMessageId?: string | null };
export type ReadOnlyQuoteState = { blockId: string; preview: string; anchor: AnchorRect };

/** Where the one link of a line that is nothing but a link sits among its
 *  characters. */
export function soleLinkOffset(content: InlineContent): number {
  const at = content.findIndex((run) => run.mention);
  return content.slice(0, Math.max(0, at)).reduce((sum, run) => sum + run.text.length, 0);
}

/** What a row does, by name: each forwarded to the editor's handlers as
 *  they were drawn last (all but those with an answer of their own). */
export const ROW_ACTIONS: Record<Exclude<keyof BlockActions, "describeMention" | "showFile" | "writeTable">, true> = {
  add: true, dragOver: true, drop: true, toggleCheck: true, openBacklinks: true,
  toggleLink: true, openLinkMenu: true, rowDragStart: true, rowDragEnd: true, openBlockMenu: true,
  openLinkedPage: true, openQuoteBadge: true, hoverQuoteBadge: true, setLanguage: true, formatCodeJson: true, copyCode: true, editEquation: true, change: true, keyDown: true, beforeInput: true, compositionCommit: true, paste: true, pickIcon: true,
  pickFile: true, downloadFile: true, previewFile: true, fileStreamUrl: true, deleteFileBlock: true, resizeCard: true,
  retryUpload: true, cancelUpload: true, leaveTable: true, selectTable: true, readEmbed: true,
};

/** Where blocks let go over `target`'s row land: above it or below it — or
 *  inside it, past its middle and in from its left, when it holds blocks.
 *  A folded block takes what is dropped beside it, never into it, where it
 *  would vanish from sight. */
export function dropEdge(target: Block, bounds: DOMRect, x: number, y: number): "above" | "below" | "inside" {
  const past = y > bounds.top + bounds.height / 2;
  const nested = past && blockDefinition(target.kind).canHaveChildren && target.kind !== "page" && x > bounds.left + 48;
  return nested ? "inside" : past ? "below" : "above";
}

/** A function for each of `names` calling `latest`'s of that name: the same
 *  functions however often `latest` is drawn again, so a row is drawn again
 *  only when it changes. */
export function forwarded<T>(latest: RefObject<T | null>, names: Partial<Record<keyof T, true>>): T {
  return Object.fromEntries(Object.keys(names).map((name) => [
    name,
    (...args: unknown[]) => (latest.current?.[name as keyof T] as ((...given: unknown[]) => unknown) | undefined)?.(...args),
  ])) as T;
}
