import { createId } from "../core/ids";
import { pageName } from "../core/block-tree";
import type { DatabaseConfig, DatabaseProperty, DatabaseView, FilterCondition, NotePage, ViewFilter } from "../core/types";
import {
  boardGroupableProperties,
  calcKinds,
  changePropertyType,
  changeViewKind,
  copiedColumn,
  createView,
  databaseRows,
  dateRange,
  defaultFilterOp,
  duplicateProperty,
  duplicateView,
  FILTER_OPS,
  filterable,
  filterNeedsValue,
  groupableProperties,
  insertProperty,
  isDay,
  isMetaType,
  MAX_ROW_IMAGES,
  propertyOptions,
  PROPERTY_LABELS,
  relationIds,
  relationMirrorProperty,
  relationPeerWrites,
  removeProperty,
  removeView,
  renameProperty,
  rowValues,
  sortable,
  statusOptions,
  TITLE_COLUMN,
  toMultiValue,
  withSorts,
  withView,
} from "../features/database/database-model";
import { validateFormula } from "../features/database/formula";
import type { WorkspaceMutation } from "../platform/workspace-document";
import {
  change,
  databasePage,
  describe,
  fileOf,
  pageMutations,
  pagesOf,
  propertyIn,
  refuse,
  relationTargetPage,
  viewIn,
  withOptionColors,
  withOptions,
  writablePage,
  type CommandHost,
  type HeiNoteCommands,
  type OpenedHost,
} from "./commands-shared";

type DatabaseCommandKeys =
  | "createProperty"
  | "updateProperty"
  | "deleteProperty"
  | "setRowProperty"
  | "createView"
  | "updateView"
  | "deleteView";

type DatabaseCommands = Pick<HeiNoteCommands, DatabaseCommandKeys>;

function commitDatabaseConfigs(
  h: CommandHost,
  pageId: string,
  next: DatabaseConfig,
  peerTarget: NotePage | null,
  peerConfig: DatabaseConfig | null,
): void {
  if (peerTarget && peerConfig) {
    h.workspace.commitWrites([
      ...pageMutations(h, pageId, { database: next }),
      ...pageMutations(h, peerTarget.id, { database: peerConfig }),
    ]);
  } else {
    h.workspace.updatePage(pageId, { database: next });
  }
}

function parseMultiList(value: string): string[] {
  let items: string[] | null = null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) items = parsed;
  } catch { /* not JSON: a comma-separated list */ }
  items ??= value.split(",").map((item) => item.trim()).filter(Boolean);
  return [...new Set(items)];
}

async function handleCreateProperty(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["createProperty"]>>[0]) {
  const h = await opened();
  const { page, config } = databasePage(h, input.page_id);
  const oneOf = "Give type for a new property, or copy_of to copy one — one of them.";
  if (input.copy_of !== undefined) {
    if (input.type !== undefined) refuse("bad_request", oneOf);
    const source = propertyIn(config, input.copy_of);
    const copied = duplicateProperty(config, source, createId("property"));
    if (!copied) refuse("bad_request", "That property cannot be copied.");
    let next = copied.config;
    if (input.name !== undefined) next = renameProperty(next, copied.property.id, input.name);
    return change(h, () => {
      h.workspace.updatePage(page.id, { database: next });
      for (const { id, patch } of copiedColumn(databaseRows(pagesOf(h), page.id), source, copied.property)) h.workspace.updatePage(id, patch);
      return { database_id: page.id, property_id: copied.property.id };
    });
  }
  if (input.type === undefined) refuse("bad_request", oneOf);
  const relationFields = input.relation_database !== undefined || input.relation_limit !== undefined || input.relation_two_way !== undefined || input.relation_backlink_name !== undefined;
  if (relationFields && input.type !== "relation") refuse("bad_request", "relation_* fields are a relation property's.");
  const index = Math.min(input.index ?? config.properties.length, config.properties.length);
  const added = insertProperty(config, createId("property"), input.type, index);
  let next = added.config;
  let peerTarget: NotePage | null = null;
  let peerConfig: DatabaseConfig | null = null;
  if (input.type === "relation") {
    if (!input.relation_database) refuse("bad_request", "A relation needs relation_database: the database its values link to.");
    const target = relationTargetPage(h, { relation_database: input.relation_database });
    const property = next.properties.find((item) => item.id === added.property.id)!;
    property.relation_database = target.id;
    if (input.relation_limit) property.relation_limit = input.relation_limit;
    if (input.relation_two_way) property.relation_two_way = true;
    if (input.relation_backlink_name !== undefined) property.relation_backlink_name = input.relation_backlink_name;
    if (property.relation_two_way) {
      if (target.id !== page.id && !h.workspace.canEdit(target.id)) refuse("read_only", `A two-way relation writes a mirror property on ${describe(target)}, where this person can only view.`);
      const mirror = relationMirrorProperty(property, page.id, pageName(page), createId("property"), (target.id === page.id ? next : target.database!).properties.map((item) => item.name));
      if (target.id === page.id) next = { ...next, properties: [...next.properties, mirror] };
      else {
        peerTarget = target;
        peerConfig = { ...target.database!, properties: [...target.database!.properties, mirror] };
      }
    }
  }
  if (input.name !== undefined) next = renameProperty(next, added.property.id, input.name);
  if (input.formula !== undefined) {
    if (input.type !== "formula") refuse("bad_request", "formula belongs to a formula property.");
    const check = validateFormula(input.formula);
    if (!check.ok) refuse("bad_request", `Invalid formula: ${check.error}`);
    next = { ...next, properties: next.properties.map((item) => (item.id === added.property.id ? { ...item, formula: input.formula } : item)) };
  }
  next = withOptions(next, added.property.id, input.options);
  next = withOptionColors(next, added.property.id, input.option_colors);
  return change(h, () => {
    // The property and its mirror land together, so they never part ways.
    commitDatabaseConfigs(h, page.id, next, peerTarget, peerConfig);
    return { database_id: page.id, property_id: added.property.id };
  });
}

function applyForwardRelationUpdate(
  h: CommandHost,
  page: NotePage,
  next: DatabaseConfig,
  key: string,
  forward: DatabaseProperty,
  input: Parameters<NonNullable<HeiNoteCommands["updateProperty"]>>[0],
): { next: DatabaseConfig; peerTarget: NotePage | null; peerConfig: DatabaseConfig | null } {
  // The field set is rebuilt, never edited in place — a config's
  // properties are shared objects.
  const updated: DatabaseProperty = { ...forward };
  if (input.relation_limit !== undefined) {
    if (input.relation_limit === "unlimited") delete updated.relation_limit;
    else updated.relation_limit = input.relation_limit;
  }
  if (input.relation_two_way !== undefined) updated.relation_two_way = input.relation_two_way || undefined;
  if (input.relation_backlink_name !== undefined) updated.relation_backlink_name = input.relation_backlink_name || undefined;
  let updatedConfig: DatabaseConfig = { ...next, properties: next.properties.map((item) => (item.id === key ? updated : item)) };
  let peerTarget: NotePage | null = null;
  let peerConfig: DatabaseConfig | null = null;
  const target = relationTargetPage(h, updated);
  const mirror = target.database!.properties.find((item) => item.type === "relation" && item.relation_origin === updated.id);
  if (updated.relation_two_way && !mirror) {
    if (target.id !== page.id && !h.workspace.canEdit(target.id)) refuse("read_only", `A two-way relation writes a mirror property on ${describe(target)}, where this person can only view.`);
    const made = relationMirrorProperty(updated, page.id, pageName(page), createId("property"), (target.id === page.id ? updatedConfig : target.database!).properties.map((item) => item.name));
    if (target.id === page.id) updatedConfig = { ...updatedConfig, properties: [...updatedConfig.properties, made] };
    else { peerTarget = target; peerConfig = { ...target.database!, properties: [...target.database!.properties, made] }; }
  } else if (mirror && !updated.relation_two_way) {
    if (target.id !== page.id && !h.workspace.canEdit(target.id)) refuse("read_only", `The mirror on ${describe(target)} goes with the relation's direction, where this person can only view.`);
    if (target.id === page.id) updatedConfig = removeProperty(updatedConfig, mirror.id);
    else { peerTarget = target; peerConfig = removeProperty(target.database!, mirror.id); }
  } else if (mirror && input.relation_backlink_name !== undefined) {
    const mirrorName = updated.relation_backlink_name?.trim() || pageName(page) || "Relation";
    if (mirror.name !== mirrorName) {
      if (target.id !== page.id && !h.workspace.canEdit(target.id)) refuse("read_only", `The mirror's name lives on ${describe(target)}, where this person can only view.`);
      const renamed = (source: DatabaseConfig) => ({ ...source, properties: source.properties.map((item) => (item.id === mirror.id ? { ...item, name: mirrorName } : item)) });
      if (target.id === page.id) updatedConfig = renamed(updatedConfig);
      else { peerTarget = target; peerConfig = renamed(target.database!); }
    }
  }
  return { next: updatedConfig, peerTarget, peerConfig };
}

async function handleUpdateProperty(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["updateProperty"]>>[0]) {
  const h = await opened();
  const { page, config } = databasePage(h, input.page_id);
  const key = propertyIn(config, input.property_id, { title: true });
  if (key === TITLE_COLUMN && (input.type !== undefined || input.options !== undefined || input.option_colors !== undefined)) refuse("bad_request", "The row-name column can only be renamed.");
  const relationFields = input.relation_limit !== undefined || input.relation_two_way !== undefined || input.relation_backlink_name !== undefined;
  if (input.name === undefined && input.type === undefined && input.options === undefined && input.option_colors === undefined && input.formula === undefined && !relationFields) refuse("bad_request", "Say what to change: name, type, options, option_colors, formula or a relation field.");
  const previous = key === TITLE_COLUMN ? undefined : config.properties.find((item) => item.id === key);
  // A mirror's pairing is its origin's: only its name changes here — the
  // forward property on the other database holds the rest.
  if (previous?.relation_origin && (input.type !== undefined || relationFields)) refuse("bad_request", "That is a relation's mirror: its direction lives on the forward property, on the database it points back to.");
  if (relationFields) {
    const type = input.type ?? previous?.type;
    if (type !== "relation") refuse("bad_request", "relation_* fields are a relation property's.");
  }
  if (input.type === "relation" && previous?.type !== "relation") refuse("bad_request", "A property becomes a relation only when created: create_property with relation_database.");
  if (input.type !== undefined && previous?.type === "relation" && input.type !== "relation" && previous.relation_origin) refuse("bad_request", "That is a relation's mirror: it goes when the relation does.");
  let next = input.type !== undefined ? changePropertyType(config, key, input.type, databaseRows(pagesOf(h), page.id)) : config;
  if (input.name !== undefined) next = renameProperty(next, key, input.name);
  if (input.formula !== undefined) {
    const targetType = input.type ?? previous?.type;
    if (targetType !== "formula") refuse("bad_request", "formula belongs to a formula property.");
    const check = validateFormula(input.formula);
    if (!check.ok) refuse("bad_request", `Invalid formula: ${check.error}`);
    next = { ...next, properties: next.properties.map((item) => (item.id === key ? { ...item, formula: input.formula } : item)) };
  }
  next = withOptions(next, key, input.options);
  next = withOptionColors(next, key, input.option_colors);
  // A forward relation's fields — its limit, its mirror, the mirror's
  // name — live on the property after any type change rebuilt it.
  let peerTarget: NotePage | null = null;
  let peerConfig: DatabaseConfig | null = null;
  const forward = next.properties.find((item) => item.id === key);
  if (forward?.type === "relation" && !forward.relation_origin && relationFields) {
    ({ next, peerTarget, peerConfig } = applyForwardRelationUpdate(h, page, next, key, forward, input));
  } else if (previous?.type === "relation" && forward?.type !== "relation" && !previous.relation_origin) {
    // A relation's type going takes the mirror on its target with it.
    const target = previous.relation_database ? pagesOf(h)[previous.relation_database] : undefined;
    const mirror = target?.database?.properties.find((item) => item.type === "relation" && item.relation_origin === key);
    if (target && mirror) {
      if (target.id !== page.id && !h.workspace.canEdit(target.id)) refuse("read_only", `The mirror on ${describe(target)} goes with the relation, where this person can only view.`);
      if (target.id === page.id) next = removeProperty(next, mirror.id);
      else { peerTarget = target; peerConfig = removeProperty(target.database!, mirror.id); }
    }
  }
  return change(h, () => {
    commitDatabaseConfigs(h, page.id, next, peerTarget, peerConfig);
    return { database_id: page.id, property_id: key };
  });
}

async function handleDeleteProperty(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["deleteProperty"]>>[0]) {
  const h = await opened();
  const { page, config } = databasePage(h, input.page_id);
  const key = propertyIn(config, input.property_id);
  const property = config.properties.find((item) => item.id === key);
  // A forward relation deleted takes its mirror on the target database
  // with it — the two are written together, or neither.
  let peerTarget: NotePage | null = null;
  let peerConfig: DatabaseConfig | null = null;
  if (property?.type === "relation" && !property.relation_origin) {
    const target = property.relation_database ? pagesOf(h)[property.relation_database] : undefined;
    const mirror = target?.database?.properties.find((item) => item.type === "relation" && item.relation_origin === key);
    if (target && mirror) {
      if (target.id !== page.id && !h.workspace.canEdit(target.id)) refuse("read_only", `The relation's mirror lives on ${describe(target)}, where this person can only view.`);
      if (target.id !== page.id) { peerTarget = target; peerConfig = removeProperty(target.database!, mirror.id); }
    }
  }
  let next = removeProperty(config, key);
  if (property?.type === "relation" && !property.relation_origin && !peerTarget) {
    // A self-relation's mirror is this same database's property.
    const mirror = next.properties.find((item) => item.type === "relation" && item.relation_origin === key);
    if (mirror) next = removeProperty(next, mirror.id);
  }
  return change(h, () => {
    commitDatabaseConfigs(h, page.id, next, peerTarget, peerConfig);
    return { database_id: page.id, property_id: key };
  });
}

function normalizePropertyValue(
  h: CommandHost,
  database: NotePage,
  config: DatabaseConfig,
  row: NotePage,
  key: string,
  property: DatabaseProperty | undefined,
  value: string,
): { stored: string; peerWrites: WorkspaceMutation[] } {
  if (property?.type === "status" && value && !statusOptions(property).some((option) => option.name === value)) {
    refuse("bad_request", `A status is one of ${JSON.stringify(statusOptions(property).map((option) => option.name))}.`);
  }
  if (property?.type === "select" && value && !property.options?.includes(value)) {
    refuse("bad_request", `A Select value is one of its options (${JSON.stringify(property.options ?? [])}): add it with update_property first.`);
  }
  let stored = value;
  /* A multi-select's value is a JSON list of its options' names — a
     comma-separated list says the same for a name without a comma; an
     option it does not have is refused, as a select's is. */
  if (property?.type === "multi_select" && value) {
    const names = parseMultiList(value);
    if (!names.length || names.some((name) => !(property.options ?? []).includes(name))) {
      refuse("bad_request", `A Multi-select value lists its options (${JSON.stringify(property.options ?? [])}): add missing ones with update_property first.`);
    }
    stored = toMultiValue(names);
  }
  if (property?.type === "number" && value && !/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value.trim())) {
    refuse("bad_request", "A Number value is a real number, or empty.");
  }
  if (property?.type === "checkbox" && value && !["true", "false"].includes(value)) {
    refuse("bad_request", "A Checkbox value is true, false or empty.");
  }
  /* Checked is "true"; the rest — "" and "false" alike — is not. */
  if (property?.type === "checkbox" && value === "false") stored = "";
  if (property?.type === "date" && value) {
    const range = dateRange(value);
    if (!range || !isDay(range.start) || (range.end !== "" && !isDay(range.end))) refuse("bad_request", "A date is a real day, YYYY-MM-DD, or a range, YYYY-MM-DD/YYYY-MM-DD.");
    // A range is kept in order; no other reading is offered.
    if (range.end && range.end < range.start) stored = `${range.end}/${range.start}`;
  }
  /* A relation's value is a JSON list of page ids, or the ids
     comma-separated — each a row of its target database, at most one
     when it is limited. */
  const peerWrites: WorkspaceMutation[] = [];
  if (property?.type === "relation" && value) {
    const ids = parseMultiList(value);
    const target = relationTargetPage(h, property);
    const rows = databaseRows(pagesOf(h), target.id);
    for (const id of ids) {
      if (!rows.some((candidate) => candidate.id === id)) refuse("bad_request", `${id} is not a row of ${describe(target)}.`);
    }
    if (property.relation_limit === "1" && ids.length > 1) refuse("bad_request", "This relation links at most one page.");
    stored = toMultiValue(ids);
    // Both sides write in one commit, as Notion's paired cells do; when
    // the mirror lives where this person cannot write, neither does.
    const otherConfig = target.id === database.id ? config : target.database!;
    const peer = relationPeerWrites(property, otherConfig, rows, row.id, relationIds(row.properties?.[key] ?? ""), ids);
    if (peer?.writes.length) {
      if (target.id !== database.id && !h.workspace.canEdit(target.id)) refuse("read_only", `This relation's mirror lives on ${describe(target)}, where this person can only view.`);
      for (const write of peer.writes) {
        const peerRow = rows.find((candidate) => candidate.id === write.rowId)!;
        peerWrites.push(...pageMutations(h, write.rowId, rowValues(peerRow, { [peer.peerId]: write.value })));
      }
    }
  }
  return { stored, peerWrites };
}

async function handleSetRowProperty(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["setRowProperty"]>>[0]) {
  const h = await opened();
  const row = writablePage(h, input.page_id);
  const database = row.parent_id ? pagesOf(h)[row.parent_id] : undefined;
  if (database?.kind !== "database" || !database.database) refuse("bad_request", `${describe(row)} is not a row of a database.`);
  const config = database.database;
  const key = propertyIn(config, input.property_id, { title: true });
  const property = config.properties.find((candidate) => candidate.id === key);
  const oneOf = "Give value, or images for an Image property — one of them.";
  if (input.images !== undefined) {
    if (input.value !== undefined) refuse("bad_request", oneOf);
    if (property?.type !== "image") refuse("bad_request", "images is an Image property's: give value for any other.");
    const files = input.images.map((blockId) => {
      const file = fileOf(h, blockId);
      if (!file.type.startsWith("image/")) refuse("bad_request", `${blockId} is a file, not a picture.`);
      return file;
    });
    if (files.length > MAX_ROW_IMAGES) refuse("bad_request", `A cell holds at most ${MAX_ROW_IMAGES} pictures.`);
    return change(h, () => {
      h.workspace.updatePage(row.id, { property_files: { ...(row.property_files ?? {}), [key]: files } });
      return { page_id: row.id, property_id: key, images: files.length };
    });
  }
  if (input.value === undefined) refuse("bad_request", oneOf);
  const { value } = input;
  if (property?.type === "image") refuse("bad_request", "An Image property takes images: file paragraph ids.");
  /* The meta columns read the row's own record — nothing writes them. */
  if (property && isMetaType(property.type)) refuse("bad_request", `${PROPERTY_LABELS[property.type]} is read-only: it reads the row's own record.`);
  if (property?.type === "formula") refuse("bad_request", "A formula property is computed and read-only.");
  const { stored, peerWrites } = normalizePropertyValue(h, database, config, row, key, property, value);
  return change(h, () => {
    if (key === TITLE_COLUMN) h.workspace.updatePage(row.id, { title: value });
    else if (peerWrites.length) h.workspace.commitWrites([...pageMutations(h, row.id, rowValues(row, { [key]: stored })), ...peerWrites]);
    else h.workspace.updatePage(row.id, rowValues(row, { [key]: stored }));
    return { page_id: row.id, property_id: key, value: stored };
  });
}

async function handleCreateView(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["createView"]>>[0]) {
  const h = await opened();
  const { page, config } = databasePage(h, input.page_id);
  const oneOf = "Give kind for a new view, or copy_of to copy one — one of them.";
  let next: DatabaseConfig;
  let viewId: string;
  if (input.copy_of !== undefined) {
    if (input.kind !== undefined) refuse("bad_request", oneOf);
    const copied = duplicateView(config, viewIn(config, input.copy_of).id, createId("view"));
    if (!copied) refuse("bad_request", "That view cannot be copied.");
    next = copied.config;
    viewId = copied.view.id;
  } else {
    if (input.kind === undefined) refuse("bad_request", oneOf);
    const created = createView(createId("view"), input.kind, config, () => createId("property"));
    next = created.config;
    viewId = created.view.id;
  }
  if (input.name !== undefined) next = withView(next, { ...viewIn(next, viewId), name: input.name });
  return change(h, () => {
    h.workspace.updatePage(page.id, { database: next });
    return { database_id: page.id, view_id: viewId };
  });
}

function applyViewFilterUpdates(
  view: DatabaseView,
  input: Parameters<NonNullable<HeiNoteCommands["updateView"]>>[0],
  typed: (key: string, types?: string[]) => DatabaseProperty,
): void {
  if (input.filter_property_id !== undefined && input.filters !== undefined) refuse("bad_request", "Give filter_property_id or filters, not both.");
  if (input.filter_property_id !== undefined) {
    if (!input.filter_property_id) {
      // Empty clears the whole filter — the new items and the old field.
      delete view.filter;
      delete view.filters;
    } else {
      typed(input.filter_property_id, ["select", "status"]);
      if (input.filter_value === undefined) refuse("bad_request", "A filter needs filter_value.");
      view.filter = { property_id: input.filter_property_id, value: input.filter_value };
      // The old single field is the one written: the newer list goes,
      // or it would keep hiding the field that replaced it.
      delete view.filters;
    }
  }
  if (input.filters === undefined) return;
  const condition = (item: FilterCondition) => {
    const property = typed(item.property_id);
    if (!filterable(property)) refuse("bad_request", `Rows never filter by ${property.type}.`);
    const op = item.op ?? defaultFilterOp(property.type);
    if (!FILTER_OPS[property.type].includes(op)) refuse("bad_request", `${property.type} has no ${op} filter.`);
    const next: FilterCondition = { property_id: item.property_id, op };
    if (filterNeedsValue(op)) {
      if (item.value === undefined) refuse("bad_request", `A ${op} filter needs a value.`);
      next.value = item.value;
    }
    if ((property.type === "select" || property.type === "status" || property.type === "multi_select") && next.value !== undefined && !propertyOptions(property).includes(next.value)) {
      refuse("bad_request", "The filter's value is not one of the property's options.");
    }
    if (property.type === "checkbox" && next.value !== undefined && next.value !== "true" && next.value !== "false") {
      refuse("bad_request", "A checkbox filter's value is true or false.");
    }
    return next;
  };
  const items: ViewFilter[] = input.filters.map((item) => {
    if ("conditions" in item) {
      const conditions = item.conditions.map(condition);
      if (!conditions.length) refuse("bad_request", "A filter group needs a condition.");
      return { logic: item.logic, conditions };
    }
    return condition(item);
  });
  if (items.filter((item) => "conditions" in item).length > 1) refuse("bad_request", "A view's filter holds one group at most.");
  if (items.length) view.filters = items;
  else delete view.filters;
  // A view saved with filters no longer holds the old single field.
  delete view.filter;
}

async function handleUpdateView(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["updateView"]>>[0]) {
  const h = await opened();
  const { page, config } = databasePage(h, input.page_id);
  const original = viewIn(config, input.view_id);
  const changed = input.kind !== undefined
    ? changeViewKind(original, input.kind, config, () => createId("property"))
    : { view: original, config };
  let view: DatabaseView = { ...changed.view };
  const properties = changed.config.properties;
  const typed = (key: string, types?: string[]) => {
    const property = properties.find((candidate) => candidate.id === key);
    if (!property || (types && !types.includes(property.type))) refuse("bad_request", `The view names a property it cannot use (${key}): ${types ? `one of type ${types.join(" or ")}` : "a property of this database"}.`);
    return property;
  };
  if (input.name !== undefined) view.name = input.name;
  applyViewFilterUpdates(view, input, typed);
  const sortKey = (key: string) => {
    if (key !== TITLE_COLUMN && !sortable(typed(key))) refuse("bad_request", "Rows never sort by pictures.");
    return key;
  };
  if (input.sort_property_id !== undefined && input.sorts !== undefined) refuse("bad_request", "Give sort_property_id or sorts, not both.");
  if (input.sort_property_id !== undefined) {
    view = withSorts(view, input.sort_property_id ? [{ property_id: sortKey(input.sort_property_id), direction: input.sort_direction }] : []);
  }
  if (input.sorts !== undefined) {
    const keys = input.sorts.map((sort) => ({ property_id: sortKey(sort.property_id), direction: sort.direction }));
    if (new Set(keys.map((sort) => sort.property_id)).size !== keys.length) refuse("bad_request", "Sort by each property once.");
    view = withSorts(view, keys);
  }
  if (input.group_by !== undefined) {
    if (!input.group_by) delete view.group_by;
    else {
      const property = typed(input.group_by);
      const allowed = view.kind === "board" ? boardGroupableProperties([property]) : groupableProperties([property]);
      if (!allowed.length) refuse("bad_request", view.kind === "board"
        ? "A board groups by a Status, or a Select with options."
        : "A board stays Status or Select; a table or list groups by Status, Select, Multi-select, Person, Checkbox or Date.");
      view.group_by = input.group_by;
    }
  }
  if (input.date_by !== undefined) {
    if (!input.date_by) delete view.date_by;
    else {
      typed(input.date_by, ["date"]);
      view.date_by = input.date_by;
    }
  }
  if (input.minimal !== undefined) view.minimal = input.minimal;
  if (input.card_preview !== undefined) {
    if (input.card_preview && !["none", "cover", "content"].includes(input.card_preview)) typed(input.card_preview, ["image"]);
    view.card_preview = input.card_preview;
  }
  if (input.card_properties !== undefined) {
    input.card_properties.forEach((key) => typed(key));
    view.card_properties = input.card_properties;
  }
  if (input.hidden !== undefined) {
    input.hidden.forEach((key) => typed(key));
    if (input.hidden.length) view.hidden = input.hidden;
    else delete view.hidden;
  }
  if (input.calcs !== undefined) {
    for (const [key, fn] of Object.entries(input.calcs)) {
      const property = key === TITLE_COLUMN ? undefined : typed(key);
      if (!calcKinds(key, property).includes(fn)) refuse("bad_request", `${key === TITLE_COLUMN ? "The row-name column" : `Column ${key}`} has no ${fn} calculation.`);
    }
    if (Object.keys(input.calcs).length) view.calcs = input.calcs;
    else delete view.calcs;
  }
  const next = withView(changed.config, view);
  return change(h, () => {
    h.workspace.updatePage(page.id, { database: next });
    return { database_id: page.id, view_id: view.id };
  });
}

async function handleDeleteView(opened: OpenedHost, input: Parameters<NonNullable<HeiNoteCommands["deleteView"]>>[0]) {
  const h = await opened();
  const { page, config } = databasePage(h, input.page_id);
  const view = viewIn(config, input.view_id);
  const next = removeView(config, view.id);
  if (!next) refuse("bad_request", "A database keeps at least one view.");
  return change(h, () => {
    h.workspace.updatePage(page.id, { database: next });
    return { database_id: page.id, view_id: view.id };
  });
}

export function databaseCommands(opened: OpenedHost): DatabaseCommands {
  return {
    createProperty: (input) => handleCreateProperty(opened, input),
    updateProperty: (input) => handleUpdateProperty(opened, input),
    deleteProperty: (input) => handleDeleteProperty(opened, input),
    setRowProperty: (input) => handleSetRowProperty(opened, input),
    createView: (input) => handleCreateView(opened, input),
    updateView: (input) => handleUpdateView(opened, input),
    deleteView: (input) => handleDeleteView(opened, input),
  };
}
