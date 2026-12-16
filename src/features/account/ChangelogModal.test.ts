import { describe, expect, it } from "vitest";
import { buildChangelogRequestQuery, formatChangelogMeta, type ChangelogPayload } from "./ChangelogModal";

describe("features/account/ChangelogModal helpers", () => {
  it("always sends from in update mode when currentVersion is known, even if targetVersion is empty or equal", () => {
    expect(buildChangelogRequestQuery({
      mode: "update",
      currentVersion: "v0.1.120",
      targetVersion: "v0.1.124",
    })).toBe("from=0.1.120&to=0.1.124&limit=40");

    expect(buildChangelogRequestQuery({
      mode: "update",
      currentVersion: "0.1.124",
      targetVersion: "",
    })).toBe("from=0.1.124&limit=40");

    expect(buildChangelogRequestQuery({
      mode: "update",
      currentVersion: "0.1.124",
      targetVersion: "0.1.124",
    })).toBe("from=0.1.124&to=0.1.124&limit=40");
  });

  it("caps update mode to the single latest release when currentVersion is unavailable, while keeping history mode full", () => {
    expect(buildChangelogRequestQuery({
      mode: "update",
      currentVersion: "",
      targetVersion: "0.1.124",
    })).toBe("to=0.1.124&limit=1");

    expect(buildChangelogRequestQuery({
      mode: "history",
      currentVersion: "0.1.124",
      targetVersion: "0.1.124",
    })).toBe("limit=40");
  });

  it("formats same-version rebuilds, versioned upgrades, unknown-origin updates, and history views accurately", () => {
    const emptyRebuild: ChangelogPayload = {
      currentVersion: "0.1.124",
      fromVersion: "0.1.124",
      toVersion: "0.1.124",
      totalReleases: 0,
      displayedReleases: 0,
      rangeStart: null,
      rangeEnd: null,
      releases: [],
    };
    expect(formatChangelogMeta({
      mode: "update",
      currentVersion: "0.1.124",
      targetVersion: "0.1.124",
      data: emptyRebuild,
    })).toEqual({
      title: "发现新版本",
      subtitle: "当前版本 v0.1.124 有新的构建",
      summaryText: "",
    });

    // Also when targetVersion was empty and resolved from payload to match currentVersion
    expect(formatChangelogMeta({
      mode: "update",
      currentVersion: "0.1.124",
      targetVersion: "",
      data: emptyRebuild,
    })).toEqual({
      title: "发现新版本",
      subtitle: "当前版本 v0.1.124 有新的构建",
      summaryText: "",
    });

    const singleLatestWithoutOrigin: ChangelogPayload = {
      currentVersion: "0.1.124",
      fromVersion: null,
      toVersion: "0.1.124",
      totalReleases: 75,
      displayedReleases: 1,
      rangeStart: "0.1.124",
      rangeEnd: "0.1.124",
      releases: [{ version: "0.1.124", date: "2026-12-15", items: [] }],
    };
    expect(formatChangelogMeta({
      mode: "update",
      currentVersion: "",
      targetVersion: "0.1.124",
      data: singleLatestWithoutOrigin,
    })).toEqual({
      title: "更新到 v0.1.124",
      subtitle: "新版本更新内容",
      summaryText: "最新版本 v0.1.124",
    });

    const historyPayload: ChangelogPayload = {
      currentVersion: "0.1.124",
      fromVersion: null,
      toVersion: "0.1.124",
      totalReleases: 75,
      displayedReleases: 40,
      rangeStart: "0.1.85",
      rangeEnd: "0.1.124",
      releases: [],
    };
    expect(formatChangelogMeta({
      mode: "history",
      currentVersion: "0.1.124",
      data: historyPayload,
    })).toEqual({
      title: "更新日志",
      subtitle: "当前版本 v0.1.124",
      summaryText: "75 个版本 · 显示最新 40 个，v0.1.85 – v0.1.124",
    });
  });
});
