import { useEffect, useRef, type RefObject } from "react";
import { MENTION_CHAR, mentionFromAttributes } from "../../core/inline-content";
import type { Mention, StoredFile } from "../../core/types";
import { naturalSize, type ShownFile } from "./file-store";
import { landingAt, type Spot } from "./drop-spot";
import { carry } from "./carry";
import type { UploadState } from "./MediaBlocks";

/* Pictures among the words (a Mention of kind "image"). The text holds one
   invisible character for each, drawn as a token as wide as the picture is
   set; its bytes are painted in behind it here, outside React, since a
   block's words are its editable's own HTML. Each token holds its bytes on
   screen while it is drawn, and lets go once it is gone. */

type Picture = Extract<Mention, { kind: "image" }>;
type InlineFile = Extract<Mention, { kind: "file" }>;

const TOKEN = '.mention[data-mention="image"]';
const FILE_TOKEN = '.mention[data-mention="file"]';
/** A page mention whose icon is a picture — its file is an attribute, its
 *  bytes painted into the mention's mark as a picture's are into its box. */
const ICON_TOKEN = '.mention[data-mention="page"][data-icon-file]';
/** What a press carries: a picture, an inline file, or a link to a page — a
 *  sub-page's own line is nothing but one, and its mark at the start of the
 *  line carries it too. */
const CARRIED = '.mention:is([data-mention="image"], [data-mention="file"], [data-mention="page"])';
const LINE_MARK = ".is-link-line .block__page-toggle";
/** How near its left or right edge a press on a picture sizes it: the room
 *  its side bar stands in. */
const EDGE = 12;
const LEAST = 32;

/** The file a page mention's icon names, well-formed — its attribute is one
 *  another member's client wrote too, so it is read defensively. */
function iconFileOf(token: HTMLElement): StoredFile | null {
  const raw = token.getAttribute("data-icon-file");
  if (!raw) return null;
  try {
    const file = JSON.parse(raw) as StoredFile | null;
    return file && typeof file === "object" && typeof file.path === "string" && file.path ? file : null;
  } catch {
    return null;
  }
}

function pictureOf(token: HTMLElement): Picture | null {
  const mention = mentionFromAttributes((name) => token.getAttribute(`data-${name}`) ?? undefined);
  return mention?.kind === "image" ? mention : null;
}

function fileMentionOf(token: HTMLElement): InlineFile | null {
  const mention = mentionFromAttributes((name) => token.getAttribute(`data-${name}`) ?? undefined);
  return mention?.kind === "file" ? mention : null;
}

/** The side of a picture a point is on — where its bars stand, the handles
 *  that size it, as Notion's and a card's do — or null. A picture too narrow
 *  to keep a middle to carry it by between its two has none. */
function edgeAt(token: HTMLElement, x: number): "left" | "right" | null {
  const box = token.getBoundingClientRect();
  if (box.width < EDGE * 4) return null;
  if (x < box.left + EDGE) return "left";
  if (x > box.right - EDGE) return "right";
  return null;
}

export function usePictures({ root, readOnly, uploads, progress, show, resize, resetWidth, move, hover, hoverFile }: {
  root: RefObject<HTMLElement | null>;
  readOnly: boolean;
  /** Pictures and inline files on their way up, by their file's path. */
  uploads: Readonly<Record<string, UploadState>>;
  /** Live percentage progress (0..100) by file path. */
  progress?: Readonly<Record<string, number>>;
  show(file: StoredFile): ShownFile;
  /** A picture let go at a new width: the editor writes it. */
  resize(token: HTMLElement, picture: Picture, width: number): void;
  /** Double-clicking a resize edge bar clears the custom width back to original. */
  resetWidth?(token: HTMLElement, picture: Picture): void;
  /** A picture, inline file, or link carried to where it lands: the editor moves it. */
  move(token: HTMLElement, mention: Mention, to: Spot): void;
  /** The picture the pointer is on, or null once it has left it: the
   *  editor shows its tools. */
  hover(token: HTMLElement | null): void;
  /** The inline file token the pointer is on, or null once it has left it. */
  hoverFile?(token: HTMLElement | null): void;
}) {
  const context = useRef({ show, resize, resetWidth, move, hover, hoverFile, readOnly, uploads, progress });
  const repaint = useRef<() => void>(() => {});
  useEffect(() => {
    context.current = { show, resize, resetWidth, move, hover, hoverFile, readOnly, uploads, progress };
  });
  // An upload's state or progress is drawn on its token: faded on its way,
  // marked when it failed (a click tries it again).
  useEffect(() => repaint.current(), [uploads, progress]);

  /* Paints every picture drawn under `root` — whenever the words are drawn
     again, which replaces the tokens — and lets go of the ones gone. */
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const shown = new Map<HTMLElement, { path: string; view: ShownFile }>();
    // Resizing replaces the token. Reuse measured ratios immediately so
    // the new token never jumps back to the placeholder shape.
    const measuredRatios = new Map<string, string>();
    const icons = new Map<HTMLElement, { path: string; view: ShownFile }>();
    const paint = () => {
      for (const [token, held] of shown) {
        if (token.isConnected && token.closest(TOKEN) === token && pictureOf(token)?.file.path === held.path) continue;
        held.view.release();
        shown.delete(token);
      }
      for (const token of element.querySelectorAll<HTMLElement>(TOKEN)) {
        // A page shown in place has an editor of its own, which paints it.
        if (token.closest(".blocks") !== element) continue;
        // Alone on its line, it stands where the line's words would start.
        const words = token.closest(".block__editable")?.textContent?.replace(MENTION_CHAR, "").trim();
        if (words) delete token.dataset.alone;
        else token.dataset.alone = "";
        const upload = context.current.uploads[pictureOf(token)?.file.path ?? ""];
        if (upload) token.dataset.upload = upload;
        else if (token.dataset.upload) delete token.dataset.upload;
        if (shown.has(token)) continue;
        const picture = pictureOf(token);
        if (!picture) continue;
        const { file } = picture;
        const measured = measuredRatios.get(file.path);
        if (measured) token.style.aspectRatio = measured;
        const view = context.current.show(file);
        shown.set(token, { path: file.path, view });
        view.ready
          .then(async (url) => {
            if (shown.get(token)?.view !== view) return;
            token.style.backgroundImage = `url("${url}")`;
            // Agent uploads and older files can lack dimensions. Keep the
            // chosen width and derive only the missing ratio from the bytes.
            if (measured || (file.width && file.height)) return;
            const { width, height } = await naturalSize(url);
            if (width && height && shown.get(token)?.view === view) {
              token.style.aspectRatio = `${width} / ${height}`;
              measuredRatios.set(file.path, token.style.aspectRatio);
            }
          })
          .catch(() => { token.dataset.state = "missing"; });
      }
      for (const token of element.querySelectorAll<HTMLElement>(FILE_TOKEN)) {
        if (token.closest(".blocks") !== element) continue;
        const editable = token.closest(".block__editable");
        const words = editable?.textContent?.replaceAll(MENTION_CHAR, "").trim();
        const siblingCount = editable?.querySelectorAll(".mention[data-mention]").length ?? 1;
        if (!words && siblingCount === 1) token.dataset.alone = "";
        else delete token.dataset.alone;
        const path = fileMentionOf(token)?.file.path ?? "";
        const upload = context.current.uploads[path];
        if (upload) token.dataset.upload = upload;
        else if (token.dataset.upload) delete token.dataset.upload;
        const pct = context.current.progress?.[path];
        if (upload === "uploading" && typeof pct === "number") token.dataset.progress = `${pct}%`;
        else if (token.dataset.progress) delete token.dataset.progress;
      }
      /* A page mention marked by a picture icon: the mark wears its file's
         bytes the same way, and lets them go once the icon is drawn another
         way or the mention is gone. */
      for (const [token, held] of icons) {
        if (token.isConnected && token.closest(ICON_TOKEN) === token && iconFileOf(token)?.path === held.path) continue;
        held.view.release();
        icons.delete(token);
        if (token.isConnected) {
          token.style.removeProperty("--mention-icon");
          delete token.dataset.iconPainted;
        }
      }
      for (const token of element.querySelectorAll<HTMLElement>(ICON_TOKEN)) {
        if (token.closest(".blocks") !== element || icons.has(token)) continue;
        const file = iconFileOf(token);
        if (!file) continue;
        const view = context.current.show(file);
        icons.set(token, { path: file.path, view });
        view.ready
          .then((url) => {
            token.style.setProperty("--mention-icon", `url("${url}")`);
            token.dataset.iconPainted = "";
          })
          .catch(() => { token.removeAttribute("data-icon-file"); icons.delete(token); view.release(); });
      }
    };
    paint();
    repaint.current = paint;
    const observer = new MutationObserver(paint);
    observer.observe(element, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const held of shown.values()) held.view.release();
      for (const held of icons.values()) held.view.release();
    };
  }, [root]);

  /* Its sides size it, from the bar under the pointer inside each edge, as
     Notion's picture and a card here are (Winston: the corner "is not
     intuitive"): drawn as the pointer moves, its shape kept, written once
     when it is let go. Centred on its line, it grows about its middle, as a
     card does; anywhere else, from the side held. */
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    let lastPointerType = "mouse";
    const over = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = event.target as Element | null;
      const pic = target?.closest<HTMLElement>(TOKEN);
      if (pic && pic.closest(".blocks") === element) {
        context.current.hover(pic);
        return;
      }
      const fileTok = target?.closest<HTMLElement>(FILE_TOKEN);
      if (fileTok && fileTok.closest(".blocks") === element) {
        context.current.hoverFile?.(fileTok);
      }
    };
    const out = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = event.target as Element | null;
      const related = event.relatedTarget as Element | null;
      const fromPic = target?.closest<HTMLElement>(TOKEN);
      const toPic = related?.closest?.(TOKEN);
      if (fromPic && !toPic) {
        context.current.hover(null);
        if (!fromPic.classList.contains("is-resizing")) sizing(fromPic, null);
      }
      const fromFile = target?.closest<HTMLElement>(FILE_TOKEN);
      const toFile = related?.closest?.(FILE_TOKEN);
      if (fromFile && !toFile) {
        context.current.hoverFile?.(null);
      }
    };
    /* The bar under the pointer answers it — and says which: the picture
       wears `is-sizing` (the arrow) and `is-sizing-left` or `-right` (that
       bar, lit). */
    const sizing = (token: HTMLElement, side: "left" | "right" | null) => {
      token.classList.toggle("is-sizing", side !== null);
      token.classList.toggle("is-sizing-left", side === "left");
      token.classList.toggle("is-sizing-right", side === "right");
    };
    const hover = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const token = (event.target as Element | null)?.closest<HTMLElement>(TOKEN);
      if (!token || token.classList.contains("is-resizing")) return;
      sizing(token, context.current.readOnly ? null : edgeAt(token, event.clientX));
    };
    const pressed = (event: MouseEvent): HTMLElement | null => {
      const target = event.target as Element | null;
      const mark = target?.closest(LINE_MARK);
      const token = mark
        ? mark.closest(".block")?.querySelector<HTMLElement>(`:scope > .block__content ${CARRIED}`)
        : target?.closest<HTMLElement>(CARRIED);
      return token && token.closest(".blocks") === element && event.button === 0 && !context.current.readOnly ? token : null;
    };
    // A press on a picture or a link neither takes the caret nor starts a
    // selection.
    const hold = (event: MouseEvent) => { if (pressed(event)) event.preventDefault(); };
    const press = (event: PointerEvent) => {
      lastPointerType = event.pointerType;
      if (event.pointerType === "touch") return;
      const token = pressed(event);
      if (!token) return;
      const side = token.matches(TOKEN) ? edgeAt(token, event.clientX) : null;
      if (!side) {
        carryFrom(token, event);
        return;
      }
      const picture = pictureOf(token);
      const column = token.closest<HTMLElement>(".block__editable");
      if (!picture || !column) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startWidth = token.getBoundingClientRect().width;
      const widest = column.getBoundingClientRect().width;
      // Each side moves by what is dragged: both, about the middle, when the
      // line centres it.
      const pull = (getComputedStyle(column).textAlign === "center" ? 2 : 1) * (side === "right" ? 1 : -1);
      let next = startWidth;
      token.classList.add("is-resizing");
      sizing(token, side);
      const move = (moving: PointerEvent) => {
        next = Math.round(Math.min(widest, Math.max(LEAST, startWidth + pull * (moving.clientX - startX))));
        token.style.width = `${next}px`;
      };
      const finish = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        token.classList.remove("is-resizing");
        sizing(token, null);
        if (Math.abs(next - startWidth) >= 1) context.current.resize(token, picture, next);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    };
    /* Anywhere else, a press that moves carries the picture — or the link to
       a page — (carry.ts): it waits faded where it is, a small copy of it is
       held where it was picked up, and a cursor marks where it would land. A
       press that does not move is a click, which opens it. */
    const carryFrom = (token: HTMLElement, start: PointerEvent) => {
      const mention = mentionFromAttributes((name) => token.getAttribute(`data-${name}`) ?? undefined);
      if (!mention) return;
      // Neither the editor's selection nor its block moves start from it.
      start.stopPropagation();
      const moving = (event: PointerEvent) => {
        if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 4) return;
        stop();
        context.current.hover(null);
        const box = token.getBoundingClientRect();
        carry({
          root: element,
          grab: { x: start.clientX, y: start.clientY },
          // A sub-page's line waits faded whole: its mark with its name.
          carried: [token, ...(token.closest(".is-link-line")?.querySelectorAll<HTMLElement>(".block__page-mark") ?? [])],
          width: Math.min(mention.kind === "image" ? 160 : 280, box.width),
          draw: (copy) => {
            if (mention.kind === "image") {
              copy.classList.add("carry-copy--picture");
              copy.style.backgroundImage = token.style.backgroundImage;
              copy.style.aspectRatio = `${box.width} / ${box.height}`;
              return;
            }
            // A link is carried as it reads: its mark and its name.
            copy.classList.add("carry-copy--link");
            copy.append(token.cloneNode(true));
          },
          spotAt: (x, y) => landingAt(element, x, y, true),
          land: (spot) => context.current.move(token, mention, spot),
        }, event);
      };
      const stop = () => {
        window.removeEventListener("pointermove", moving);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
      };
      window.addEventListener("pointermove", moving);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    };
    /* Pressing or dragging a resize edge bar must not also open the full-size
       viewer on click; double-clicking an edge bar resets the picture back to
       its original width. */
    const blockEdgeClick = (event: MouseEvent) => {
      if (lastPointerType === "touch" || context.current.readOnly || event.button !== 0) return;
      const token = (event.target as Element | null)?.closest<HTMLElement>(TOKEN);
      if (!token || token.closest(".blocks") !== element) return;
      if (edgeAt(token, event.clientX)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const resetOnEdgeDoubleClick = (event: MouseEvent) => {
      if (lastPointerType === "touch" || context.current.readOnly || event.button !== 0) return;
      const token = (event.target as Element | null)?.closest<HTMLElement>(TOKEN);
      if (!token || token.closest(".blocks") !== element || !edgeAt(token, event.clientX)) return;
      const picture = pictureOf(token);
      if (!picture || picture.width === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      token.style.width = picture.file.width ? `${picture.file.width}px` : "";
      context.current.resetWidth?.(token, picture);
    };
    element.addEventListener("pointermove", hover);
    element.addEventListener("pointerover", over);
    element.addEventListener("pointerout", out);
    // Before the editor's own presses: a side bar is never the start of a
    // selection.
    element.addEventListener("pointerdown", press, true);
    element.addEventListener("mousedown", hold, true);
    element.addEventListener("click", blockEdgeClick, true);
    element.addEventListener("dblclick", resetOnEdgeDoubleClick, true);
    return () => {
      element.removeEventListener("pointermove", hover);
      element.removeEventListener("pointerover", over);
      element.removeEventListener("pointerout", out);
      element.removeEventListener("pointerdown", press, true);
      element.removeEventListener("mousedown", hold, true);
      element.removeEventListener("click", blockEdgeClick, true);
      element.removeEventListener("dblclick", resetOnEdgeDoubleClick, true);
    };
  }, [root]);
}
