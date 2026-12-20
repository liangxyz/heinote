import { descendantPageIds, inTrash, isPurging, isShelved, normalizeMovedPageIds, pageAncestry, shelvedRoot } from "../../core/page-tree";
import type { NotePage, SpaceMember, SpaceSummary } from "../../core/types";
import type { ImportJobDto } from "../account/useImports";
import { partitionGroupIntoDatabase } from "../database/page-convert";
import type { BatchCapabilities } from "./BatchSelectionBar";
import { partitionBatchRoots, resolveSelectedSubtrees } from "./selection";

export interface SpaceImportsSummary {
  rootImports: ImportJobDto[];
  importsByParent: Map<string, ImportJobDto[]>;
  extraImportCounts: Map<string, number>;
}

export function collectSpaceImports(params: {
  importJobs: readonly ImportJobDto[];
  inLibrary: boolean;
  activeSpaceId: string;
  kbHomeId: string | undefined;
  pages: Readonly<Record<string, NotePage>>;
  spaces: Readonly<Record<string, SpaceSummary>>;
}): SpaceImportsSummary {
  const { importJobs, inLibrary, activeSpaceId, kbHomeId, pages, spaces } = params;
  const rootImports: ImportJobDto[] = [];
  const importsByParent = new Map<string, ImportJobDto[]>();
  const extraImportCounts = new Map<string, number>();
  for (const job of importJobs) {
    if (job.status === "done") continue;
    const inCurrentSpace = inLibrary
      ? job.targetScope === activeSpaceId
      : job.targetScope === "personal" || Boolean(spaces[job.targetScope] && !spaces[job.targetScope].knowledgeBase);
    if (!inCurrentSpace) continue;
    if (job.parentId && job.parentId !== kbHomeId && pages[job.parentId] && !inTrash(pages, job.parentId)) {
      const list = importsByParent.get(job.parentId) ?? [];
      list.push(job);
      importsByParent.set(job.parentId, list);
      extraImportCounts.set(job.parentId, list.length);
    } else {
      rootImports.push(job);
    }
  }
  return { rootImports, importsByParent, extraImportCounts };
}

export function computeDeletableTrash(
  pages: Readonly<Record<string, NotePage>>,
  trashed: readonly NotePage[],
  canDeletePage: (id: string) => boolean,
): { topTargets: NotePage[]; totalCount: number } {
  const candidates = trashed.filter((page) => canDeletePage(page.id));
  const candidateIds = new Set(candidates.map((page) => page.id));
  const topTargets = candidates.filter((page) => !pageAncestry(pages, page.id).slice(0, -1).some((ancestor) => candidateIds.has(ancestor.id)));
  const affected = new Set<string>();
  for (const target of topTargets) {
    affected.add(target.id);
    for (const descendantId of descendantPageIds(pages, target.id)) {
      if (!isPurging(pages, descendantId)) affected.add(descendantId);
    }
  }
  return { topTargets, totalCount: affected.size };
}

export function isPageOwnedByMe(
  page: NotePage,
  me: string | undefined,
  spaces: Readonly<Record<string, SpaceSummary>>,
  rosters: Readonly<Record<string, { members: SpaceMember[] }>>,
): boolean {
  const spaceId = page.share_space_id;
  if (!spaceId) return true;
  const role = spaces[spaceId]?.role;
  if (role) return role === "owner";
  const owner = rosters[spaceId]?.members.find((member) => member.role === "owner");
  return owner ? owner.id === me : true;
}

export function filterActiveMultiSelected(
  multiSelectedIds: ReadonlySet<string>,
  pages: Readonly<Record<string, NotePage>>,
  selectionRegion: "active" | "shelved",
): ReadonlySet<string> {
  if (!multiSelectedIds.size) return multiSelectedIds;
  const next = new Set<string>();
  for (const id of multiSelectedIds) {
    if (!pages[id] || inTrash(pages, id)) continue;
    if (selectionRegion === "shelved" ? isShelved(pages, id) : !isShelved(pages, id)) next.add(id);
  }
  return next.size === multiSelectedIds.size ? multiSelectedIds : next;
}

export function computeOrderedSelectedIds(
  activeMultiSelected: ReadonlySet<string>,
  regionVisibleOrder: readonly string[],
): string[] {
  if (!activeMultiSelected.size) return [];
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of regionVisibleOrder) {
    if (activeMultiSelected.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  for (const id of activeMultiSelected) {
    if (!seen.has(id)) ordered.push(id);
  }
  return ordered;
}

export function computeBatchCapabilities(params: {
  activeMultiSelected: ReadonlySet<string>;
  orderedSelectedIds: readonly string[];
  regionVisibleOrder: readonly string[];
  selectionRegion: "active" | "shelved";
  mobile: boolean;
  mobileSelectMode: boolean;
  pages: Readonly<Record<string, NotePage>>;
  spaces: Readonly<Record<string, SpaceSummary>>;
  kbHomeId: string | undefined;
  canEdit(id: string): boolean;
  canMovePage(id: string, parentId: string | null | undefined): boolean;
  canTrashPage(id: string): boolean;
  canShelvePage(id: string): boolean;
  isFavorite(id: string): boolean;
}): {
  selectedSummary: ReturnType<typeof resolveSelectedSubtrees>;
  batchCapabilities: BatchCapabilities | null;
} {
  const { activeMultiSelected, orderedSelectedIds, regionVisibleOrder, selectionRegion, mobile, mobileSelectMode, pages, spaces, kbHomeId, canEdit, canMovePage, canTrashPage, canShelvePage, isFavorite } = params;
  const selectedSummary = resolveSelectedSubtrees(pages, regionVisibleOrder, activeMultiSelected);
  if (!activeMultiSelected.size && !(mobile && mobileSelectMode)) {
    return { selectedSummary, batchCapabilities: null };
  }
  const roots = selectedSummary.roots;
  const part = partitionGroupIntoDatabase(pages, spaces, orderedSelectedIds);
  const batchCapabilities: BatchCapabilities = {
    selectedCount: activeMultiSelected.size,
    rootCount: roots.length,
    descendantCount: selectedSummary.descendantCount,
    totalAffected: selectedSummary.totalAffected,
    region: selectionRegion,
    movable: partitionBatchRoots(pages, orderedSelectedIds, (id) => canMovePage(id, undefined)),
    convertibleToDb: { eligible: part.eligible, skipped: part.skipped, eligibleAffected: part.eligibleAffected },
    trashable: partitionBatchRoots(pages, orderedSelectedIds, (id) => canTrashPage(id)),
    shelvable: partitionBatchRoots(pages, orderedSelectedIds, (id) => {
      const targetId = selectionRegion === "shelved" ? (shelvedRoot(pages, id)?.id ?? id) : id;
      return canShelvePage(targetId);
    }),
    duplicableCount: normalizeMovedPageIds(pages, orderedSelectedIds.filter((id) => canEdit(id) && id !== kbHomeId)).length,
    allFavorited: roots.length > 0 && roots.every((id) => isFavorite(id)),
  };
  return { selectedSummary, batchCapabilities };
}
