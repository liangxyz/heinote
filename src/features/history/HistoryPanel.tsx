import "./history.css";
import { LocateFixed, Pin, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { PINNED_VERSION_LIMIT } from "../../../schema";
import { BottomSheet } from "../../components/BottomSheet";
import { Modal } from "../../components/Modal";
import { useLayer } from "../../components/layer-stack";
import { useFold } from "../../hooks/useFold";
import { useMountTransition } from "../../hooks/useMountTransition";
import { imeComposing } from "../../core/keyboard";
import { inTrash } from "../../core/page-tree";
import type { NotePage, PageEvent, PageVersion } from "../../core/types";
import { useWorkspace } from "../../app/workspace-context";
import { useUi } from "../../app/ui-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { isCurrent, versionList } from "../../core/versions";
import { LAND_EVENT, requestLanding } from "../editor/landing";
import { personName } from "../../components/ProfileAvatar";
import { AuthorAvatar } from "../../components/AgentMark";

const PANEL_EXIT_MS = 320;

/** What a checkpoint says of itself, when it says more than that the page
 *  was edited — which every one of them was. */
const PLAIN_SUMMARY = "Edited page";

/** How long the flash over the place an event touched stays. */
const FLASH_MS = 1600;

function time(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function pinnedTime(value: string): string {
  const date = new Date(value);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function dayGroup(value: string): string {
  const date = new Date(value);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric" }).format(date);
}

/** The timeline's two kinds of entries: a checkpoint you can preview and
 *  restore, and a committed edit you can locate on the page. */
type Entry =
  | { kind: "version"; at: string; version: PageVersion }
  | { kind: "event"; at: string; event: PageEvent };

/** Where an event's target is drawn: a block's caret host, a static row
 *  name, or — for the page itself — its title field. */
function targetElement(pageId: string, target: string): HTMLElement | null {
  const selector = target === pageId
    ? `[data-block-id="${CSS.escape(target)}"]`
    : `[data-block-id="${CSS.escape(target)}"], [data-block-name="${CSS.escape(target)}"]`;
  return document.querySelector<HTMLElement>(selector);
}

/** A page's history, as one list: the page as it is now on top, then its
 *  committed edits and checkpoints interleaved by time, each saying who
 *  made it. Picking a checkpoint shows it in the page; picking an edit
 *  flashes where it landed. A checkpoint that is the page now is the
 *  current version, not a row of its own. */
export function HistoryPanel({
  pageId,
  open,
  onClose,
  onPreview,
}: {
  /** The page whose history it is: the page open, if there is one. */
  pageId: string | null;
  open: boolean;
  onClose(): void;
  onPreview(page: NotePage | null): void;
}) {
  const { restoreVersion, savePinnedVersion, deleteVersion, canDeleteVersion, canEdit, rosters, loadHistory } = useWorkspace();
  const { toast, historyTarget, clearHistoryTarget } = useUi();
  const mobile = useFold();
  const active = open && Boolean(pageId);
  const { mounted, shown } = useMountTransition(active && !mobile, PANEL_EXIT_MS);
  const page = useWorkspaceState((state) => (pageId ? state.pages[pageId] : undefined));
  const pageInTrash = useWorkspaceState((state) => (pageId ? inTrash(state.pages, pageId) : false));
  const stored = useWorkspaceState((state) => (pageId ? state.versions[pageId] : undefined));
  const events = useWorkspaceState((state) => (pageId ? state.pageEvents[pageId] : undefined));
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [naming, setNaming] = useState(false);
  const [versionName, setVersionName] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PageVersion | null>(null);
  const [deleting, setDeleting] = useState(false);
  const allVersions = useMemo(() => versionList(stored), [stored]);
  const pinnedVersions = useMemo(
    () => allVersions.filter((version) => version.pinned).reverse(),
    [allVersions],
  );
  const versions = useMemo(() => {
    const auto = allVersions.filter((version) => !version.pinned);
    const latest = auto.at(-1);
    return latest && page && isCurrent(latest, page) ? auto.slice(0, -1) : auto;
  }, [allVersions, page]);
  /* The checkpoint picked, or "" for the page as it is. */
  const [selectedId, setSelectedId] = useState("");
  const selected = useMemo(
    () => [...pinnedVersions, ...versions].find((version) => version.id === selectedId),
    [pinnedVersions, selectedId, versions],
  );
  const editable = Boolean(pageId && canEdit(pageId) && !pageInTrash);
  const atPinnedLimit = pinnedVersions.length >= PINNED_VERSION_LIMIT;

  const historyTargetRef = useRef(historyTarget);
  historyTargetRef.current = historyTarget;

  // Pull this page's history on demand and reset transient UI when opened or switched.
  useEffect(() => {
    if (!open || !pageId) {
      setLoadingHistory(false);
      setNaming(false);
      setVersionName("");
      setDeleteTarget(null);
      return;
    }
    const target = historyTargetRef.current;
    setSelectedId(target && target.pageId === pageId ? target.versionId : "");
    setNaming(false);
    setVersionName("");
    setDeleteTarget(null);
    setLoadingHistory(true);
    let alive = true;
    void loadHistory([pageId]).finally(() => { if (alive) setLoadingHistory(false); });
    return () => { alive = false; };
  }, [loadHistory, open, pageId]);

  // Apply explicit version preview jump (e.g. from a chat quote whose block was edited/deleted).
  useEffect(() => {
    if (!open || !pageId || !historyTarget || historyTarget.pageId !== pageId) return;
    if (selectedId !== historyTarget.versionId) {
      setSelectedId(historyTarget.versionId);
      return;
    }
    if (!selected || selected.id !== historyTarget.versionId) {
      if (!loadingHistory && stored !== undefined) clearHistoryTarget();
      return;
    }
    if (historyTarget.blockId) {
      requestLanding(pageId, historyTarget.blockId, historyTarget.query);
      window.setTimeout(() => {
        window.dispatchEvent(new Event(LAND_EVENT));
      }, 60);
    }
    clearHistoryTarget();
  }, [clearHistoryTarget, historyTarget, loadingHistory, open, pageId, selected, selectedId, stored]);

  useEffect(() => {
    onPreview(open ? selected?.snapshot ?? null : null);
  }, [onPreview, open, selected]);

  /** The flash over where an edit landed. An event picked over a preview
   *  drops the preview first — the place it names is on the live page. */
  const locate = (event: PageEvent) => {
    if (!pageId) return;
    setSelectedId("");
    window.setTimeout(() => {
      for (const target of event.targets) {
        const element = targetElement(pageId, target);
        if (!element) continue;
        element.scrollIntoView({ block: "center", behavior: "smooth" });
        element.classList.add("history-flash");
        window.setTimeout(() => element.classList.remove("history-flash"), FLASH_MS);
        return;
      }
      toast("那次编辑的位置已不在页面上。", "info");
    }, 80);
  };

  const groups = useMemo(() => {
    const entries: Entry[] = [
      ...versions.map((version) => ({ kind: "version" as const, at: version.created_at, version })),
      ...Object.values(events ?? {}).map((event) => ({ kind: "event" as const, at: event.created_at, event })),
    ].sort((a, b) => b.at.localeCompare(a.at));
    const result = new Map<string, Entry[]>();
    for (const entry of entries) {
      const key = dayGroup(entry.at);
      result.set(key, [...(result.get(key) ?? []), entry]);
    }
    return [...result.entries()];
  }, [versions, events]);

  const member = (userId: string) => Object.values(rosters).flatMap((space) => space.members).find((item) => item.id === userId);

  useLayer(active && !mobile && !naming && !deleteTarget, onClose, { phase: "capture" });
  useLayer(active && !mobile && naming && !deleteTarget, () => setNaming(false), { phase: "capture" });

  if (!pageId) return null;

  const handleSavePinned = async () => {
    if (saving || atPinnedLimit) return;
    setSaving(true);
    try {
      await savePinnedVersion(pageId, versionName);
      setNaming(false);
      setVersionName("");
      toast("已保存固定版本", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存版本失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    const targetId = deleteTarget.id;
    try {
      await deleteVersion(pageId, targetId);
      if (selectedId === targetId) setSelectedId("");
      setDeleteTarget(null);
      toast("已删除固定版本", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "删除版本失败", "error");
    } finally {
      setDeleting(false);
    }
  };

  const authorOf = (authorId: string, name: string, avatarUrl: string | null | undefined) => {
    const author = member(authorId);
    return {
      name: name || (author ? personName(author) : "未知"),
      avatar: avatarUrl || author?.avatarUrl,
    };
  };

  const saveBar = editable ? (
    naming ? (
      <form
        className="history-actions history-save-form"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSavePinned();
        }}
      >
        <input
          type="text"
          className="history-save-form__input"
          maxLength={200}
          placeholder="版本名称（留空默认「手动保存」）"
          aria-label="版本名称"
          value={versionName}
          autoFocus
          disabled={saving}
          onChange={(event) => setVersionName(event.target.value)}
          onKeyDown={(event) => {
            if (imeComposing(event)) {
              if (event.key === "Enter") event.preventDefault();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setNaming(false);
            }
          }}
        />
        <div className="history-save-form__actions">
          <button type="button" className="btn" disabled={saving} onClick={() => setNaming(false)}>取消</button>
          <button type="submit" className="btn btn--primary" disabled={saving}>{saving ? "保存中…" : "保存"}</button>
        </div>
      </form>
    ) : (
      <div className="history-actions">
        <button
          type="button"
          className="btn history-save-trigger"
          disabled={atPinnedLimit}
          onClick={() => {
            setVersionName("");
            setNaming(true);
          }}
        >
          <Pin size={14} aria-hidden="true" />
          <span>保存当前版本</span>
          <span className="history-save-count">{pinnedVersions.length}/{PINNED_VERSION_LIMIT}</span>
        </button>
        {atPinnedLimit ? (
          <p className="history-save-limit">已达 {PINNED_VERSION_LIMIT} 个固定版本上限，请先删除旧版本</p>
        ) : null}
      </div>
    )
  ) : null;

  const body = (
    <div className="panel__body scroller" role="listbox" aria-label="Versions">
      <button
        type="button"
        role="option"
        aria-selected={!selected}
        className={`history-item history-item--current ${selected ? "" : "is-selected"}`}
        onClick={() => setSelectedId("")}
      >
        <span className="history-item__time">Current version</span>
      </button>
      {pinnedVersions.length > 0 ? (
        <section className="history-group history-group--pinned" aria-label="已保存版本">
          <h3>已保存版本 ({pinnedVersions.length}/{PINNED_VERSION_LIMIT})</h3>
          {pinnedVersions.map((version) => (
            <PinnedVersionItem
              key={`p-${version.id}`}
              version={version}
              selected={selected?.id === version.id}
              canDelete={canDeleteVersion(pageId, version)}
              author={authorOf(version.author_id, version.author_name, version.author_avatar_url)}
              onPick={() => setSelectedId(version.id)}
              onDelete={() => setDeleteTarget(version)}
            />
          ))}
        </section>
      ) : null}
      {loadingHistory && !groups.length && !pinnedVersions.length ? (
        <div className="page-loading" aria-busy="true"><span className="page-loading__line" /><span className="page-loading__line" /></div>
      ) : null}
      {groups.map(([group, items]) => (
        <section className="history-group" key={group}>
          <h3>{group}</h3>
          {items.map((entry) => entry.kind === "version" ? (
            <VersionItem
              key={`v-${entry.version.id}`}
              version={entry.version}
              selected={selected?.id === entry.version.id}
              author={authorOf(entry.version.author_id, entry.version.author_name, entry.version.author_avatar_url)}
              onPick={() => setSelectedId(entry.version.id)}
            />
          ) : (
            <EventItem
              key={`e-${entry.event.id}`}
              event={entry.event}
              author={authorOf(entry.event.author_id, entry.event.author_name, entry.event.author_avatar_url)}
              onPick={() => locate(entry.event)}
            />
          ))}
        </section>
      ))}
    </div>
  );

  const foot = (
    <footer className="panel__foot">
      <button
        type="button"
        className="btn btn--primary"
        disabled={!selected}
        onClick={() => {
          if (!selected) return;
          restoreVersion(pageId, selected);
          toast("Version restored", "success");
          onClose();
        }}
      >
        <RotateCcw size={15} />Restore
      </button>
    </footer>
  );

  const deleteModal = (
    <Modal
      open={Boolean(deleteTarget)}
      label="删除固定版本"
      className="confirm"
      onClose={() => { if (!deleting) setDeleteTarget(null); }}
    >
      <h2>删除固定版本？</h2>
      <p>确定删除「{deleteTarget?.summary || "手动保存"}」吗？删除后无法恢复。</p>
      <div className="confirm__actions">
        <button type="button" className="btn" disabled={deleting} onClick={() => setDeleteTarget(null)}>取消</button>
        <button type="button" className="btn btn--danger" disabled={deleting} onClick={() => void handleConfirmDelete()}>
          {deleting ? "删除中…" : "删除"}
        </button>
      </div>
    </Modal>
  );

  if (mobile) {
    return (
      <>
        <BottomSheet
          open={active}
          label="Page history"
          title="Page history"
          size="peek"
          scrimLabel="Close page history"
          onClose={onClose}
        >
          {saveBar}
          {body}
          {foot}
        </BottomSheet>
        {deleteModal}
      </>
    );
  }

  if (!mounted) return deleteModal;

  return (
    <>
      <button className={`panel__scrim ${shown ? "is-shown" : ""}`} aria-label="Close page history" onClick={onClose} />
      <aside className={`panel ${shown ? "is-shown" : ""}`} aria-label="Page history">
        <header className="panel__head">
          <h2>Page history</h2>
          <button type="button" className="icon-btn" aria-label="Close page history" onClick={onClose}>
            <X size={17} />
          </button>
        </header>
        {saveBar}
        {body}
        {foot}
      </aside>
      {deleteModal}
    </>
  );
}

function PinnedVersionItem({ version, selected, canDelete, author, onPick, onDelete }: {
  version: PageVersion;
  selected: boolean;
  canDelete: boolean;
  author: { name: string; avatar?: string | null };
  onPick(): void;
  onDelete(): void;
}) {
  const title = version.summary || "手动保存";
  return (
    <div className={`history-item-row ${selected ? "is-selected" : ""}`}>
      <button
        type="button"
        role="option"
        aria-selected={selected}
        className={`history-item history-item--pinned ${selected ? "is-selected" : ""}`}
        onClick={onPick}
      >
        <span className="history-item__title">
          <Pin size={12} aria-hidden="true" />
          <span>{title}</span>
        </span>
        <span className="history-item__meta">
          <span className="history-item__time-sm">{pinnedTime(version.created_at)}</span>
          <span className="history-item__author">
            <AuthorAvatar src={author.avatar} name={author.name} size={15} />
            <span>{author.name}</span>
          </span>
        </span>
      </button>
      {canDelete ? (
        <button
          type="button"
          className="icon-btn history-item__delete"
          aria-label={`删除版本 ${title}`}
          title="删除此固定版本"
          onClick={onDelete}
        >
          <Trash2 size={14} />
        </button>
      ) : null}
    </div>
  );
}

function VersionItem({ version, selected, author, onPick }: {
  version: PageVersion;
  selected: boolean;
  author: { name: string; avatar?: string | null };
  onPick(): void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      className={`history-item ${selected ? "is-selected" : ""}`}
      onClick={onPick}
    >
      <span className="history-item__line">
        <span className="history-item__time">{time(version.created_at)}</span>
        <span className="history-item__author">
          <AuthorAvatar src={author.avatar} name={author.name} size={16} />
          <span>{author.name}</span>
        </span>
      </span>
      {version.summary && version.summary !== PLAIN_SUMMARY ? (
        <small className="history-item__summary">{version.summary}</small>
      ) : null}
    </button>
  );
}

/** One committed edit: not an option — it previews nothing, it locates. */
function EventItem({ event, author, onPick }: {
  event: PageEvent;
  author: { name: string; avatar?: string | null };
  onPick(): void;
}) {
  return (
    <button type="button" className="history-item history-item--event" onClick={onPick}>
      <span className="history-item__line">
        <span className="history-item__time">{time(event.created_at)}</span>
        <span className="history-item__author">
          <AuthorAvatar src={author.avatar} name={author.name} size={16} />
          <span>{author.name}</span>
        </span>
      </span>
      <small className="history-item__summary history-item__label">
        <LocateFixed size={11} />
        {event.label}
        {event.merged > 1 ? ` · 合并了 ${event.merged} 次编辑` : null}
      </small>
    </button>
  );
}
