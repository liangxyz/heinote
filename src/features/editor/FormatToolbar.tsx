import { Baseline, Braces, Link2, MessageSquareQuote, Sigma } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "../../components/Popover";
import { imeComposing } from "../../core/keyboard";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { findAddresses } from "../../core/autolink";
import { isExternalLink, MENTION_CHAR, type ToggleableMark } from "../../core/inline-content";
import type { BlockKind, ContentColor, NotePage } from "../../core/types";
import { PageIcon } from "./block-registry";
import { ColorMenu } from "./ColorMenu";
import { MARKS } from "./marks";
import { MentionMenu } from "./MentionMenu";
import { mentionItems, type MentionItem } from "./mentions";

export interface FormatState {
  anchor: AnchorRect;
  blockId: string;
  kind: BlockKind;
  ranges: Array<{ blockId: string; start: number; end: number }>;
  marks: Record<ToggleableMark, boolean>;
  link?: string;
  /** The colour the whole selection shares, if it shares one. */
  color?: ContentColor;
  /** The selected words, when they are in one paragraph. */
  text?: string;
  /** True when the single-paragraph selection parses as a JSON object/array. */
  canFormatJson?: boolean;
  /** ⌘K: the toolbar comes with its Link box open. */
  linkRequested?: boolean;
}

/** The selected words when they are one web address — a link pasted as
 *  words, selected to be made a link: the box opens holding it, so Link (or
 *  Enter) is all that is left to do. */
export function selectedAddress(text: string | undefined): string | undefined {
  const words = text?.trim();
  if (!words) return undefined;
  const found = findAddresses(words);
  return found.length === 1 && found[0].start === 0 && found[0].end === words.length ? found[0].href : undefined;
}

/** What the Link box's words make: nothing (the link taken off), or an
 *  address — `https://` put in front of one typed without it. */
export function linkHref(value: string): string | undefined {
  const words = value.trim();
  return words ? (isExternalLink(words) ? words : `https://${words}`) : undefined;
}

/** The Link box: the address typed or pasted, Link (Update when the words
 *  have one), and Remove. The same box for words in a page and a page's
 *  name. */
export function LinkForm({
  value,
  linked,
  onValue,
  onSubmit,
  onRemove,
}: {
  value: string;
  /** The words have a link already. */
  linked: boolean;
  onValue(next: string): void;
  onSubmit(): void;
  onRemove(): void;
}) {
  return (
    <div className="link-editor">
      <input
        autoFocus
        value={value}
        placeholder="Paste a link…"
        onChange={(event) => onValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !imeComposing(event)) { event.preventDefault(); onSubmit(); }
        }}
      />
      <button type="button" className="btn btn--primary" onMouseDown={(event) => event.preventDefault()} onClick={onSubmit}>
        {linked ? "Update" : "Link"}
      </button>
      {linked ? (
        <button type="button" className="btn btn--danger" onMouseDown={(event) => event.preventDefault()} onClick={onRemove}>
          Remove
        </button>
      ) : null}
    </div>
  );
}

/** The bar that meets a text selection. It never touches the DOM directly:
 *  every action hands a mark, link, equation, or page mention back to the
 *  editor, which rewrites the paragraph's inline runs and keeps selection. */
export function FormatToolbar({
  state,
  pages,
  currentPageId,
  newPageHint,
  onToggleMark,
  onSetLink,
  onColor,
  onLinkPage,
  onCreateEquation,
  onQuoteInChat,
  onFormatJson,
  onClose,
  onReturn,
}: {
  state: FormatState;
  pages: Record<string, NotePage>;
  currentPageId: string;
  newPageHint?: string;
  onToggleMark(mark: ToggleableMark): void;
  onSetLink(href: string | undefined): void;
  onColor(color: ContentColor | undefined): void;
  onLinkPage?(item: MentionItem): void;
  onCreateEquation?(): void;
  onQuoteInChat?(): void;
  onFormatJson?(): void;
  onClose(): void;
  /** Puts the caret back on the words the toolbar was opened for — after
   *  a dialog (Link, Link to page), which took focus, is left with Escape. */
  onReturn(): void;
}) {
  const linkRef = useRef<HTMLButtonElement | null>(null);
  const colorRef = useRef<HTMLButtonElement | null>(null);
  const pageRef = useRef<HTMLButtonElement | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  const [pageOpen, setPageOpen] = useState(false);
  const [href, setHref] = useState(state.link ?? "");
  const [pageQuery, setPageQuery] = useState("");
  const [pageIndex, setPageIndex] = useState(0);

  /* ⌘K opens the Link box as pressing Link would. A frame later: a toolbar
     just shown for it is placed by then, and the box stands under its
     button rather than where the button was before. */
  const { link, text, linkRequested } = state;
  useEffect(() => {
    if (!linkRequested) return;
    const frame = requestAnimationFrame(() => {
      setColorOpen(false);
      setPageOpen(false);
      setHref(link ?? selectedAddress(text) ?? "");
      setLinkOpen(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [link, linkRequested, text]);

  const pageItems = useMemo(
    () => (pageOpen ? mentionItems(pageQuery, "[[", pages, currentPageId) : []),
    [pageOpen, pageQuery, pages, currentPageId],
  );
  const clampedPageIndex = pageItems.length ? Math.min(pageIndex, pageItems.length - 1) : 0;

  const submitLink = () => {
    onSetLink(linkHref(href));
    setLinkOpen(false);
  };

  const choosePage = (item: MentionItem) => {
    setPageOpen(false);
    onLinkPage?.(item);
  };

  const openPagePicker = () => {
    setLinkOpen(false);
    setColorOpen(false);
    if (!pageOpen) {
      setPageQuery((state.text ?? "").replaceAll(MENTION_CHAR, "").trim());
      setPageIndex(0);
    }
    setPageOpen((open) => !open);
  };

  return (
    <>
      <Popover
        open
        anchor={state.anchor}
        placement="top-start"
        gap={8}
        role="toolbar"
        label="Text formatting"
        group="format"
        onDismiss={onClose}
      >
        <div className="format-bar">
          <div className="format-bar__group">
            {MARKS.map(({ mark, label, icon: Icon }) => (
              <button
                type="button"
                key={mark}
                className={`icon-btn ${state.marks[mark] ? "is-on" : ""}`}
                aria-label={label}
                title={label}
                aria-pressed={state.marks[mark]}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onToggleMark(mark)}
              >
                <Icon size={15} />
              </button>
            ))}
          </div>
          <div className="format-bar__group">
            <button
              type="button"
              ref={linkRef}
              className={`icon-btn ${state.link ? "is-on" : ""}`}
              aria-label="Link"
              title="Link"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setColorOpen(false);
                setPageOpen(false);
                setHref(state.link ?? selectedAddress(state.text) ?? "");
                setLinkOpen((open) => !open);
              }}
            >
              <Link2 size={15} />
            </button>
            <button
              type="button"
              ref={colorRef}
              className={`icon-btn format-bar__color ${state.color ? "is-on" : ""}`}
              aria-label="Text color"
              title="Text color"
              data-color={state.color}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setLinkOpen(false);
                setPageOpen(false);
                setColorOpen((open) => !open);
              }}
            >
              <Baseline size={15} />
            </button>
          </div>
          {state.ranges.length === 1 && (onLinkPage || onCreateEquation) ? (
            <div className="format-bar__group">
              {onLinkPage ? (
                <button
                  type="button"
                  ref={pageRef}
                  className={`icon-btn ${pageOpen ? "is-on" : ""}`}
                  aria-label="Link to page"
                  title="Link or turn into page"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={openPagePicker}
                >
                  <PageIcon size={15} />
                </button>
              ) : null}
              {onCreateEquation ? (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Create equation"
                  title="Create equation"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onCreateEquation}
                >
                  <Sigma size={15} />
                </button>
              ) : null}
            </div>
          ) : null}
          {onQuoteInChat ? (
            <div className="format-bar__group">
              <button
                type="button"
                className="icon-btn"
                aria-label="引用到讨论"
                title="引用选中内容到页面讨论"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onQuoteInChat}
              >
                <MessageSquareQuote size={15} aria-hidden="true" />
              </button>
            </div>
          ) : null}
          {state.ranges.length === 1 && state.canFormatJson && onFormatJson ? (
            <div className="format-bar__group">
              <button
                type="button"
                className="format-bar__turn format-bar__json"
                aria-label="格式化 JSON"
                title="格式化并转为 JSON 代码块"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onFormatJson}
              >
                <Braces size={14} aria-hidden="true" />
                <span>格式化 JSON</span>
              </button>
            </div>
          ) : null}
        </div>
      </Popover>

      <Popover
        open={colorOpen}
        anchor={colorRef.current ? rectOf(colorRef.current) : null}
        placement="bottom-start"
        label="Text color"
        group="format"
        onDismiss={() => setColorOpen(false)}
        closeOnScroll={false}
      >
        <div onMouseDown={(event) => event.preventDefault()}>
          <ColorMenu current={state.color} autoFocus={false} onPick={(color) => { setColorOpen(false); onColor(color); }} />
        </div>
      </Popover>

      <Popover
        open={pageOpen && state.ranges.length === 1 && Boolean(onLinkPage)}
        anchor={pageRef.current ? rectOf(pageRef.current) : null}
        placement="bottom-start"
        role="dialog"
        label="Link to page"
        group="format"
        onDismiss={(reason) => {
          setPageOpen(false);
          if (reason === "escape") onReturn();
        }}
        closeOnScroll={false}
      >
        <div className="page-link-picker">
          <div className="page-link-picker__head">
            <input
              autoFocus
              className="move-to__search"
              value={pageQuery}
              placeholder="Search or create page…"
              aria-label="Search or create page"
              onChange={(event) => {
                setPageQuery(event.target.value);
                setPageIndex(0);
              }}
              onKeyDown={(event) => {
                if (imeComposing(event)) return;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  const delta = event.key === "ArrowDown" ? 1 : -1;
                  setPageIndex((index) => (index + delta + pageItems.length) % Math.max(1, pageItems.length));
                } else if (event.key === "Enter" && pageItems.length) {
                  event.preventDefault();
                  choosePage(pageItems[clampedPageIndex]);
                }
              }}
            />
          </div>
          <MentionMenu
            trigger="[["
            items={pageItems}
            activeIndex={clampedPageIndex}
            newPageHint={newPageHint}
            onSelect={choosePage}
          />
        </div>
      </Popover>

      <Popover
        open={linkOpen}
        anchor={linkRef.current ? rectOf(linkRef.current) : null}
        placement="bottom-start"
        role="dialog"
        label="Link"
        group="format"
        onDismiss={(reason) => {
          setLinkOpen(false);
          // Escape goes back to the words, still selected, as Notion's does;
          // a press elsewhere goes where it was pressed.
          if (reason === "escape") onReturn();
        }}
        closeOnScroll={false}
      >
        <LinkForm
          value={href}
          linked={Boolean(state.link)}
          onValue={setHref}
          onSubmit={submitLink}
          onRemove={() => { onSetLink(undefined); setLinkOpen(false); }}
        />
      </Popover>
    </>
  );
}
