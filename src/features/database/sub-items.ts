import type { DatabaseConfig, DatabaseProperty, NotePage } from "../../core/types";
import {
  availableName,
  insertProperty,
  relationIds,
  relationMirrorProperty,
  renameProperty,
} from "./database-model";

export interface ResolvedSubItems {
  parentProp: DatabaseProperty;
  subProp?: DatabaseProperty;
}

export interface SubItemTreeRow {
  row: NotePage;
  depth: number;
  parentId: string | null;
  childCount: number;
  hasChildren: boolean;
  collapsed: boolean;
}

/** Resolves active sub-item self-relation columns for `databaseId`, or null when
 *  sub-items are off or the referenced parent column was deleted/changed. */
export function resolveSubItems(
  config: DatabaseConfig | undefined,
  databaseId: string,
): ResolvedSubItems | null {
  const parentId = config?.sub_items_parent;
  if (!config || !parentId) return null;
  const parentProp = config.properties.find(
    (item) => item.id === parentId && item.type === "relation" && item.relation_database === databaseId && !item.relation_origin,
  );
  if (!parentProp) return null;
  const subProp = config.properties.find(
    (item) => item.type === "relation" && item.relation_origin === parentProp.id && item.relation_database === databaseId,
  );
  return { parentProp, subProp };
}

/** Enables sub-items on `config`. Reuses an existing single-parent two-way
 *  self-relation if one already exists (e.g. after toggling off and back on);
 *  otherwise creates a paired 母项目 (parent, limit 1) + 子项目 (mirror) relation. */
export function enableSubItems(
  config: DatabaseConfig,
  databaseId: string,
  newId: () => string,
): { config: DatabaseConfig; parentPropertyId: string } {
  const active = resolveSubItems(config, databaseId);
  if (active) return { config, parentPropertyId: active.parentProp.id };

  // Reuse an existing single-parent two-way self-relation rather than duplicating columns.
  const reusable = config.properties.find(
    (item) =>
      item.type === "relation"
      && !item.relation_origin
      && item.relation_database === databaseId
      && item.relation_limit === "1"
      && item.relation_two_way
      && config.properties.some((mirror) => mirror.type === "relation" && mirror.relation_origin === item.id),
  );
  if (reusable) {
    return {
      config: { ...config, sub_items_parent: reusable.id },
      parentPropertyId: reusable.id,
    };
  }

  const parentId = newId();
  const inserted = insertProperty(config, parentId, "relation", config.properties.length);
  const existingNames = config.properties.map((item) => item.name);
  const parentName = availableName(existingNames, "母项目");
  let next = renameProperty(inserted.config, parentId, parentName);
  const parentProp: DatabaseProperty = {
    ...next.properties.find((item) => item.id === parentId)!,
    relation_database: databaseId,
    relation_limit: "1",
    relation_two_way: true,
    relation_backlink_name: availableName([...existingNames, parentName], "子项目"),
  };
  next = {
    ...next,
    properties: next.properties.map((item) => (item.id === parentId ? parentProp : item)),
  };
  const mirror = relationMirrorProperty(
    parentProp,
    databaseId,
    parentProp.relation_backlink_name ?? "子项目",
    newId(),
    next.properties.map((item) => item.name),
  );
  return {
    config: {
      ...next,
      properties: [...next.properties, mirror],
      sub_items_parent: parentId,
    },
    parentPropertyId: parentId,
  };
}

/** Disables tree display while preserving the underlying relation columns and links. */
export function disableSubItems(config: DatabaseConfig): DatabaseConfig {
  if (!config.sub_items_parent) return config;
  const next: DatabaseConfig = { ...config };
  delete next.sub_items_parent;
  return next;
}

/** Returns the first parent row id stored on `row` for `parentPropId`, or null. */
export function rowParentId(row: NotePage, parentPropId: string): string | null {
  const ids = relationIds(row.properties?.[parentPropId] ?? "");
  return ids.length ? ids[0] : null;
}

/** Returns the set containing `rowId` and all of its descendants under `parentPropId`,
 *  safe against cyclic data. Used to prevent linking a row to itself or a descendant. */
export function subItemDescendants(
  rows: readonly NotePage[],
  rowId: string,
  parentPropId: string,
): ReadonlySet<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const row of rows) {
    const parent = rowParentId(row, parentPropId);
    if (!parent || parent === row.id) continue;
    const list = childrenByParent.get(parent);
    if (list) list.push(row.id);
    else childrenByParent.set(parent, [row.id]);
  }
  const blocked = new Set<string>([rowId]);
  const stack = [rowId];
  while (stack.length) {
    const current = stack.pop()!;
    const kids = childrenByParent.get(current);
    if (!kids) continue;
    for (const kid of kids) {
      if (blocked.has(kid)) continue;
      blocked.add(kid);
      stack.push(kid);
    }
  }
  return blocked;
}

/** Builds the visible depth-first row list for a flat row slice when sub-items are
 *  active. Guarantees every non-collapsed row appears once, promotes rows whose parent
 *  is outside `rows` (e.g. filtered out) to root level, and safely breaks cycles. */
export function buildSubItemRows(
  rows: readonly NotePage[],
  parentPropId: string,
  collapsedIds: ReadonlySet<string>,
): SubItemTreeRow[] {
  if (!rows.length) return [];
  const byId = new Map<string, NotePage>();
  for (const row of rows) byId.set(row.id, row);

  // Determine a valid, cycle-free parent within `rows` for each row.
  const validParent = new Map<string, string | null>();
  for (const row of rows) {
    const candidate = rowParentId(row, parentPropId);
    if (!candidate || candidate === row.id || !byId.has(candidate)) {
      validParent.set(row.id, null);
      continue;
    }
    // Walk up from candidate to ensure row.id is not an ancestor (cycle guard).
    const seen = new Set<string>([row.id]);
    let cursor: string | null = candidate;
    let cyclic = false;
    while (cursor) {
      if (seen.has(cursor)) {
        cyclic = true;
        break;
      }
      seen.add(cursor);
      const node = byId.get(cursor);
      const next = node ? rowParentId(node, parentPropId) : null;
      cursor = next && byId.has(next) ? next : null;
    }
    validParent.set(row.id, cyclic ? null : candidate);
  }

  const roots: NotePage[] = [];
  const childrenByParent = new Map<string, NotePage[]>();
  for (const row of rows) {
    const parent = validParent.get(row.id) ?? null;
    if (!parent) {
      roots.push(row);
    } else {
      const list = childrenByParent.get(parent);
      if (list) list.push(row);
      else childrenByParent.set(parent, [row]);
    }
  }

  const output: SubItemTreeRow[] = [];
  const emitted = new Set<string>();
  const visit = (row: NotePage, depth: number, parentId: string | null) => {
    if (emitted.has(row.id)) return;
    emitted.add(row.id);
    const children = childrenByParent.get(row.id) ?? [];
    const collapsed = children.length > 0 && collapsedIds.has(row.id);
    output.push({
      row,
      depth,
      parentId,
      childCount: children.length,
      hasChildren: children.length > 0,
      collapsed,
    });
    if (!collapsed) {
      for (const child of children) visit(child, depth + 1, row.id);
    }
  };

  for (const root of roots) visit(root, 0, null);
  return output;
}
