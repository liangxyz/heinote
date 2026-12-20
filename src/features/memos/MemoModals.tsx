import { Redo2, Search, Undo2, X, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import type { ActiveEditSurface } from "../../app/edit-surface";
import type { MemoQuickFilter } from "../../app/ui-context";
import { Modal } from "../../components/Modal";
import { memoSummaryTitle } from "../../core/memos";
import type { StoredFile } from "../../core/types";
import { memoFileUrl, type MemoCounts, type MemoDto } from "./memo-api";

export interface MemoTopBarProps {
  mobile: boolean;
  activeSurface: ActiveEditSurface | null;
  memoTagFilter: string | null;
  onResetFilters(): void;
  onClearTag(): void;
}

export function MemoTopBar({
  mobile,
  activeSurface,
  memoTagFilter,
  onResetFilters,
  onClearTag,
}: MemoTopBarProps) {
  const mobileEditingMain = mobile && activeSurface?.container === "main" && activeSurface.mode !== "selection";
  return (
    <header className={`topbar ${mobile ? "topbar--mobile" : ""}`}>
      {mobileEditingMain ? (
        <>
          <button
            type="button"
            className="btn topbar__done"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => activeSurface.done()}
          >
            完成
          </button>
          <div className="topbar__actions">
            <button
              type="button"
              className="icon-btn"
              aria-label="Undo"
              disabled={!activeSurface.canUndo}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => activeSurface.undo?.()}
            >
              <Undo2 size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Redo"
              disabled={!activeSurface.canRedo}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => activeSurface.redo?.()}
            >
              <Redo2 size={16} />
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="topbar__crumbs">
            <button
              type="button"
              className={`crumb ${!memoTagFilter ? "is-current" : ""}`}
              onClick={onResetFilters}
            >
              <span className="crumb__icon" aria-hidden="true"><Zap size={14} /></span>
              <span className="crumb__label">闪念</span>
            </button>
            {memoTagFilter ? (
              <>
                <span className="crumb__sep">/</span>
                <button
                  type="button"
                  className="crumb is-current"
                  title="清除标签筛选"
                  onClick={onClearTag}
                >
                  <span className="crumb__label">#{memoTagFilter}</span>
                  <X size={13} />
                </button>
              </>
            ) : null}
          </div>
          <div className="topbar__actions" />
        </>
      )}
    </header>
  );
}

export interface MemoFilterToolbarProps {
  counts: MemoCounts;
  memoQuickFilter: MemoQuickFilter;
  memoTagFilter: string | null;
  streamQuery: string;
  allTagPaths: readonly string[];
  onSelectQuickFilter(filter: MemoQuickFilter): void;
  onChangeQuery(query: string): void;
  onSelectTagFilter(tag: string | null): void;
}

export function MemoFilterToolbar({
  counts,
  memoQuickFilter,
  memoTagFilter,
  streamQuery,
  allTagPaths,
  onSelectQuickFilter,
  onChangeQuery,
  onSelectTagFilter,
}: MemoFilterToolbarProps) {
  const filterTabs: Array<{ id: MemoQuickFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: counts.all },
    { id: "pinned", label: "已置顶", count: counts.pinned },
    { id: "commented", label: "有批注", count: counts.commented },
    { id: "untagged", label: "无标签", count: counts.untagged },
  ];

  return (
    <>
      <div className="memo-toolbar" role="toolbar" aria-label="闪念筛选">
        <div className="memo-toolbar__tabs" role="tablist">
          {filterTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={memoQuickFilter === tab.id}
              className={`memo-tab ${memoQuickFilter === tab.id ? "is-active" : ""}`}
              onClick={() => onSelectQuickFilter(tab.id)}
            >
              <span>{tab.label}</span>
              {(tab.id === "all" || tab.count > 0) ? (
                <span className="memo-tab__num">{tab.count}</span>
              ) : null}
            </button>
          ))}
        </div>
        <div className="memo-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            value={streamQuery}
            placeholder="搜索闪念…"
            aria-label="过滤闪念"
            onChange={(event) => onChangeQuery(event.target.value)}
          />
          {streamQuery ? (
            <button type="button" className="icon-btn icon-btn--sm" aria-label="清除搜索" onClick={() => onChangeQuery("")}>
              <X size={12} />
            </button>
          ) : null}
        </div>
      </div>

      {allTagPaths.length ? (
        <div className="memo-mobile-tags" aria-label="移动端标签筛选">
          <button
            type="button"
            className={`memo-mobile-tag-pill ${!memoTagFilter ? "is-active" : ""}`}
            onClick={() => onSelectTagFilter(null)}
          >
            全部标签
          </button>
          {allTagPaths.map((path) => (
            <button
              key={path}
              type="button"
              className={`memo-mobile-tag-pill ${memoTagFilter === path ? "is-active" : ""}`}
              onClick={() => onSelectTagFilter(memoTagFilter === path ? null : path)}
            >
              #{path}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

export interface MemoPromoteModalProps {
  target: MemoDto | null;
  onClose(): void;
  onConfirm(target: MemoDto, title: string): Promise<void>;
}

export function MemoPromoteModal({ target, onClose, onConfirm }: MemoPromoteModalProps) {
  const [title, setTitle] = useState("");
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    if (!target) {
      setPromoting(false);
      return;
    }
    setTitle(target.summary || memoSummaryTitle(target.text));
    setPromoting(false);
  }, [target]);

  const submit = async () => {
    if (!target || promoting) return;
    setPromoting(true);
    try {
      await onConfirm(target, title.trim());
    } finally {
      setPromoting(false);
    }
  };

  return (
    <Modal open={Boolean(target)} label="转为正式页面" onClose={onClose} className="memo-modal">
      <h2>转为正式页面</h2>
      <input
        className="memo-modal__input"
        autoFocus
        aria-label="正式页面标题"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="memo-modal__note">
        <div>• 原记录 ID 保持不变，既有页面引用不断链。</div>
        <div>• 转正后将移入「全部页面」并参与关系图谱连线。</div>
        {target?.commentCount ? (
          <div>• 卡片下 {target.commentCount} 条批注将按时间线附入新页面正文末尾。</div>
        ) : null}
      </div>
      <div className="memo-modal__actions">
        <button type="button" className="btn" onClick={onClose}>取消</button>
        <button type="button" className="btn btn--primary" disabled={promoting} onClick={() => void submit()}>
          确认转正
        </button>
      </div>
    </Modal>
  );
}

export function MemoImageLightbox({ file, onClose }: { file: StoredFile | null; onClose(): void }) {
  return (
    <Modal open={Boolean(file)} label="图片预览" onClose={onClose} className="memo-lightbox">
      {file ? <img src={memoFileUrl(file)} alt={file.name} /> : null}
    </Modal>
  );
}
