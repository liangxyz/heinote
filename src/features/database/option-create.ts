import type { DatabaseConfig, DatabaseProperty, NotePage, OptionColor } from "../../core/types";
import type { WorkspaceMutation } from "../../platform/workspace-document";
import { pagePatchMutations } from "../../app/page-mutations";
import {
  addSelectOption,
  multiValues,
  optionNameTaken,
  recolorSelectOption,
  rowValues,
  toMultiValue,
} from "./database-model";

export const MAX_SELECT_OPTIONS = 100;

const PALETTE: readonly OptionColor[] = [
  "blue",
  "green",
  "orange",
  "purple",
  "pink",
  "yellow",
  "red",
  "brown",
  "gray",
];

/** Picks a balanced Notion-style pill colour for a newly created option,
 *  cycling through the palette while avoiding the immediately previous tag's
 *  colour so adjacent tags read distinctly. */
export function pickOptionColor(property: Pick<DatabaseProperty, "options" | "option_colors">): OptionColor {
  const options = property.options ?? [];
  const last = options.length ? property.option_colors?.[options[options.length - 1]] : undefined;
  const candidate = PALETTE[options.length % PALETTE.length];
  if (candidate !== last) return candidate;
  return PALETTE[(options.length + 1) % PALETTE.length];
}

/** Finds an existing option matching `raw` case-insensitively, or null. */
export function matchingOption(property: Pick<DatabaseProperty, "options">, raw: string): string | null {
  const wanted = raw.trim().toLocaleLowerCase();
  if (!wanted) return null;
  return (property.options ?? []).find((option) => option.trim().toLocaleLowerCase() === wanted) ?? null;
}

/** Whether `raw` can be added as a brand-new option on `property`. */
export function canCreateOption(property: Pick<DatabaseProperty, "options">, raw: string): boolean {
  const clean = raw.trim();
  if (!clean) return false;
  if ((property.options?.length ?? 0) >= MAX_SELECT_OPTIONS) return false;
  return !optionNameTaken(property, clean);
}

/** Builds the atomic writes to add a new select/multi-select option (with an
 *  auto-assigned colour) to the database config and apply it to `row` in the
 *  same commit. Returns null when the option is blank, full, or already taken. */
export function createOptionWithValue(
  pages: Record<string, NotePage>,
  author: string,
  databaseId: string,
  row: NotePage,
  propertyId: string,
  rawName: string,
  currentValue: string,
): { option: string; color: OptionColor; nextValue: string; config: DatabaseConfig; mutations: WorkspaceMutation[] } | null {
  const databasePage = pages[databaseId];
  const config = databasePage?.database;
  if (!databasePage || databasePage.kind !== "database" || !config) return null;
  const property = config.properties.find((item) => item.id === propertyId
    && (item.type === "select" || item.type === "multi_select"));
  if (!property || (property.options?.length ?? 0) >= MAX_SELECT_OPTIONS) return null;
  const added = addSelectOption(config, propertyId, rawName);
  if (!added) return null;
  const color = pickOptionColor(property);
  const nextConfig = recolorSelectOption(added.config, propertyId, added.option, color);
  const nextValue = property.type === "multi_select"
    ? toMultiValue([...multiValues(currentValue), added.option])
    : added.option;
  const mutations: WorkspaceMutation[] = [
    ...pagePatchMutations(pages, author, databaseId, { database: nextConfig }),
    ...pagePatchMutations(pages, author, row.id, rowValues(row, { [propertyId]: nextValue })),
  ];
  return { option: added.option, color, nextValue, config: nextConfig, mutations };
}
