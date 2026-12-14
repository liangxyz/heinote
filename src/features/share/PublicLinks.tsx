import "./share.css";
import { Copy, ExternalLink, Link, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { useUi } from "../../app/ui-context";
import { copyText } from "../../core/clipboard";
import { buildShareUrl, isLoopbackOnlyShareOrigin } from "../../core/share-origin";
import { api, errorMessage } from "../account/api";
import { useSession } from "../account/AuthGate";
import { ListStatus } from "../account/ListStatus";
import { formatDate, useAccountList } from "../account/useAccountList";
import { notifyPublicLinksChanged } from "./usePublicLinks";
import type { ChatMode } from "../../core/page-chat";
import type { SharePresentation } from "./PublicJoinModal";

interface PublicLink {
  id: string;
  token?: string;
  slug?: string | null;
  url: string;
  createdAt: string;
  allowJoin: boolean;
  chatMode: ChatMode;
  presentation?: SharePresentation;
  isSiteHome?: boolean;
}

const CHAT_MODE_OPTIONS: Array<{ value: ChatMode; label: string }> = [
  { value: "open", label: "公开讨论（登录可发言）" },
  { value: "readonly", label: "仅公开查看" },
  { value: "hidden", label: "隐藏聊天室" },
];

const PRESENTATION_OPTIONS: Array<{ value: SharePresentation; label: string }> = [
  { value: "share", label: "公开分享（默认）" },
  { value: "site", label: "网站模式（官网 / 文档站）" },
];

export function PublicLinks({ pageId }: { pageId: string }) {
  const { items, setItems, loading, error, setError, retry } = useAccountList<PublicLink>(`/api/shares?pageId=${encodeURIComponent(pageId)}`);
  const { toast } = useUi();
  const { user } = useSession();
  const isAdmin = user?.siteRole === "admin";
  const [pending, setPending] = useState("");
  const [confirming, setConfirming] = useState("");
  const [slugDrafts, setSlugDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    setSlugDrafts((current) => {
      const next: Record<string, string> = {};
      for (const item of items) {
        next[item.id] = item.id in current ? current[item.id] : (item.slug ?? "");
      }
      return next;
    });
  }, [items]);

  const create = async () => {
    if (pending) return;
    setPending("create");
    setError("");
    try {
      const link = await api<PublicLink>("/api/shares", { method: "POST", body: JSON.stringify({ pageId }) });
      setItems((current) => [...current, link]);
      notifyPublicLinksChanged();
      toast("公开链接已创建", "success");
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(""); }
  };

  const toggleAllowJoin = async (link: PublicLink) => {
    if (pending) return;
    const next = !link.allowJoin;
    setPending(`toggle:${link.id}`);
    setError("");
    setItems((current) => current.map((item) => (item.id === link.id ? { ...item, allowJoin: next } : item)));
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ allowJoin: next }),
      });
      setItems((current) => current.map((item) => (item.id === link.id ? updated : item)));
      notifyPublicLinksChanged();
      toast(next ? "已开启读者申请加入共建" : "已关闭读者申请加入共建", "info");
    } catch (reason) {
      setItems((current) => current.map((item) => (item.id === link.id ? { ...item, allowJoin: link.allowJoin } : item)));
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };

  const updateChatMode = async (link: PublicLink, next: ChatMode) => {
    if (pending || link.chatMode === next) return;
    setPending(`chat:${link.id}`);
    setError("");
    setItems((current) => current.map((item) => (item.id === link.id ? { ...item, chatMode: next } : item)));
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ chatMode: next }),
      });
      setItems((current) => current.map((item) => (item.id === link.id ? updated : item)));
      notifyPublicLinksChanged();
      const labels: Record<ChatMode, string> = {
        open: "已设为公开讨论（读者登录后可发言）",
        readonly: "已设为仅公开查看聊天记录",
        hidden: "已在该公开链接隐藏聊天室",
      };
      toast(labels[next], "info");
    } catch (reason) {
      setItems((current) => current.map((item) => (item.id === link.id ? { ...item, chatMode: link.chatMode } : item)));
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };

  const updatePresentation = async (link: PublicLink, next: SharePresentation) => {
    const currentMode = link.presentation ?? "share";
    if (pending || currentMode === next) return;
    setPending(`presentation:${link.id}`);
    setError("");
    setItems((current) => current.map((item) => (item.id === link.id ? { ...item, presentation: next } : item)));
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ presentation: next }),
      });
      setItems((current) => current.map((item) => (item.id === link.id ? updated : item)));
      notifyPublicLinksChanged();
      toast(next === "site" ? "已切换为网站模式（隐藏公开阅读与共建入口）" : "已切换为公开分享模式", "info");
    } catch (reason) {
      setItems((current) => current.map((item) => (item.id === link.id ? { ...item, presentation: currentMode } : item)));
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };

  const saveSlug = async (link: PublicLink) => {
    if (pending) return;
    const draft = (slugDrafts[link.id] ?? "").trim().toLowerCase();
    const currentSlug = link.slug ?? "";
    if (draft === currentSlug) return;
    setPending(`slug:${link.id}`);
    setError("");
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ slug: draft || null }),
      });
      setItems((current) => current.map((item) => (item.id === link.id ? updated : item)));
      setSlugDrafts((current) => ({ ...current, [link.id]: updated.slug ?? "" }));
      notifyPublicLinksChanged();
      toast(updated.slug ? `自定义短链已更新为 /s/${updated.slug}` : "已清除自定义短链", "success");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };

  const toggleSiteHome = async (link: PublicLink) => {
    if (pending || !isAdmin) return;
    const next = !link.isSiteHome;
    setPending(`home:${link.id}`);
    setError("");
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ isSiteHome: next }),
      });
      setItems((current) => current.map((item) => (
        item.id === link.id
          ? updated
          : (next ? { ...item, isSiteHome: false } : item)
      )));
      notifyPublicLinksChanged();
      toast(next ? "已设为站点公开首页（未登录访问 / 将直接展示）" : "已取消站点公开首页", "info");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };

  const revoke = async (link: PublicLink) => {
    if (pending) return;
    setPending(link.id);
    setError("");
    try {
      await api(`/api/shares/${encodeURIComponent(link.id)}`, { method: "DELETE" });
      setItems((current) => current.filter((item) => item.id !== link.id));
      setConfirming("");
      notifyPublicLinksChanged();
      toast("公开链接已撤销", "success");
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(""); }
  };

  const copy = async (url: string) => {
    const absolute = buildShareUrl(url);
    try {
      await copyText(absolute);
      toast(isLoopbackOnlyShareOrigin() ? "链接已复制（当前仅本机可访问，联网后将自动使用局域网地址）" : "链接已复制", "success");
    }
    catch { toast("复制失败，请选中地址手动复制", "error"); }
  };

  return <section className="share-section public-links" aria-label="公开只读链接" aria-busy={loading || Boolean(pending)}>
    <div className="share-section__head">
      <div>
        <h2><Link size={15} aria-hidden="true" />公开只读链接</h2>
        <p>获得链接的人无需账号即可阅读此页及子页；可切换为网站模式并配置自定义短链。</p>
      </div>
      <button type="button" className="btn share-section__action" disabled={loading || Boolean(pending)} onClick={() => void create()}>
        <Plus size={14} aria-hidden="true" />{pending === "create" ? "创建中…" : "创建链接"}
      </button>
    </div>
    <ListStatus loading={loading} error={error} retry={retry} empty={!items.length} emptyText="暂无公开链接" />
    <ul className="public-links__list" aria-label="此页的公开链接">
      {items.map((item) => {
        const absolute = buildShareUrl(item.url);
        const presentation = item.presentation ?? "share";
        const slugValue = slugDrafts[item.id] ?? (item.slug ?? "");
        const slugDirty = slugValue.trim().toLowerCase() !== (item.slug ?? "");
        return <li className="public-links__item" key={item.id}>
          <div className="public-links__address">
            <input className="public-links__input" aria-label="公开链接地址" title={absolute} value={absolute} readOnly onFocus={(event) => event.target.select()} />
            <a className="icon-btn public-links__url" href={absolute} target="_blank" rel="noopener noreferrer" aria-label={`打开公开链接 ${absolute}`} title="在新标签页打开"><ExternalLink size={14} aria-hidden="true" /></a>
            <button type="button" className="btn public-links__copy" disabled={Boolean(pending)} aria-label={`复制公开链接 ${item.url}`} onClick={() => void copy(absolute)}><Copy size={14} aria-hidden="true" />复制</button>
          </div>
          <div className="public-links__row public-links__slug-row">
            <span className="public-links__chat-label">自定义短链</span>
            <div className="public-links__slug-box">
              <span className="public-links__slug-prefix" aria-hidden="true">/s/</span>
              <input
                type="text"
                className="public-links__slug-input"
                value={slugValue}
                disabled={Boolean(pending)}
                placeholder="可选，如 home"
                aria-label={`公开链接 ${item.url} 的自定义短链`}
                onChange={(event) => setSlugDrafts((current) => ({ ...current, [item.id]: event.target.value }))}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && slugDirty) {
                    event.preventDefault();
                    void saveSlug(item);
                  }
                }}
              />
              <button
                type="button"
                className="btn public-links__slug-save"
                disabled={Boolean(pending) || !slugDirty}
                onClick={() => void saveSlug(item)}
              >
                {pending === `slug:${item.id}` ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
          <div className="public-links__row">
            <span className="public-links__chat-label">展示模式</span>
            <select
              value={presentation}
              disabled={Boolean(pending)}
              aria-label={`公开链接 ${item.url} 的展示模式`}
              onChange={(event) => void updatePresentation(item, event.target.value as SharePresentation)}
            >
              {PRESENTATION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          <div className="public-links__row public-links__chat-mode">
            <span className="public-links__chat-label">页面聊天室</span>
            <select
              value={item.chatMode ?? "open"}
              disabled={Boolean(pending)}
              aria-label={`公开链接 ${item.url} 的聊天室权限`}
              onChange={(event) => void updateChatMode(item, event.target.value as ChatMode)}
            >
              {CHAT_MODE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          {presentation !== "site" ? (
            <label className="public-links__toggle">
              <input
                type="checkbox"
                checked={item.allowJoin}
                disabled={Boolean(pending)}
                aria-label={`允许读者通过 ${item.url} 申请加入共建`}
                onChange={() => void toggleAllowJoin(item)}
              />
              <span>允许读者申请加入共建</span>
            </label>
          ) : null}
          {isAdmin ? (
            <div className="public-links__home-wrap">
              <label className="public-links__toggle">
                <input
                  type="checkbox"
                  checked={Boolean(item.isSiteHome)}
                  disabled={Boolean(pending)}
                  aria-label={`将 ${item.url} 设为站点公开首页`}
                  onChange={() => void toggleSiteHome(item)}
                />
                <span>设为站点公开首页（<code>/</code>）</span>
              </label>
              {item.isSiteHome ? (
                <p className="public-links__hint">未登录访问 <code>/</code> 将直接展示此页面，管理登录请走 <code>/login</code>。</p>
              ) : null}
            </div>
          ) : null}
          <div className="public-links__meta">
            <small>创建于 {formatDate(item.createdAt)}</small>
            {confirming !== item.id ? <button type="button" className="btn public-links__revoke" disabled={Boolean(pending)} aria-label={`撤销公开链接 ${item.url}`} onClick={() => setConfirming(item.id)}>撤销</button> : null}
          </div>
          {confirming === item.id ? <div className="public-links__confirm">
            <p>撤销后，原链接将无法访问。</p>
            <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => setConfirming("")}>取消</button>
            <button type="button" className="btn btn--danger" aria-label={`确认撤销公开链接 ${item.url}`} disabled={Boolean(pending)} onClick={() => void revoke(item)}>{pending === item.id ? "撤销中…" : "确认撤销"}</button>
          </div> : null}
        </li>;
      })}
    </ul>
  </section>;
}
