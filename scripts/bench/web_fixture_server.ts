#!/usr/bin/env npx tsx
/**
 * Isolated HeiNote fixture server for Chrome CDP web feel benchmarks.
 * Seeds 40 docs including 2 heavy 120-block documents, prints READY JSON, and stays alive until SIGTERM.
 */
import { startServer } from "../../server/index.ts";
import { Store } from "../../server/store.ts";

async function main() {
  const dataDir = process.env.HEINOTE_BENCH_DATA_DIR;
  if (!dataDir) {
    throw new Error("Missing HEINOTE_BENCH_DATA_DIR");
  }

  let server = await startServer({ dataDir, port: 0, host: "127.0.0.1", serveClient: false });
  const reg = await fetch(`${server.url}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle: "perfuser", displayName: "Perf User", password: "Perf-Password-2026!" }),
  });
  const cookie = (reg.headers.get("set-cookie") || "").split(";")[0];
  const regJson = (await reg.json()) as { user: { id: string } };
  const scope = `user:${regJson.user.id}`;
  await server.close();

  const store = new Store(dataDir);
  const now = new Date().toISOString();
  const heavyIds = ["heavy-page-a", "heavy-page-b"];
  store.bulkTransaction(() => {
    for (const hid of heavyIds) {
      store.put(scope, "pages", hid, {
        id: hid,
        title_content: [{ text: hid === "heavy-page-a" ? "Heavy Alpha Spec" : "Heavy Beta Spec" }],
        icon: "",
        kind: "document",
        created_at: now,
        updated_at: now,
        created_by: "Perf User",
        updated_by: "Perf User",
      });
      for (let b = 0; b < 120; b++) {
        const bid = `${hid.length}_${hid}_b${String(b).padStart(4, "0")}`;
        store.put(scope, "blocks", bid, {
          id: bid,
          page: hid,
          kind: b % 12 === 0 ? "h2" : b % 7 === 0 ? "code" : "text",
          order: (b + 1) * 1024,
          content: [
            {
              text: `${hid} block ${b} — Lorem ipsum performance measurement paragraph for rendering & scroll latency.`,
            },
          ],
        });
      }
    }
    for (let i = 0; i < 38; i++) {
      const pid = `doc-${String(i).padStart(3, "0")}`;
      store.put(scope, "pages", pid, {
        id: pid,
        title_content: [{ text: `Workspace Doc ${i}` }],
        icon: "",
        kind: "document",
        created_at: now,
        updated_at: now,
        created_by: "Perf User",
        updated_by: "Perf User",
      });
      store.put(scope, "blocks", `${pid.length}_${pid}_b0`, {
        id: `${pid.length}_${pid}_b0`,
        page: pid,
        kind: "text",
        order: 1024,
        content: [{ text: `Short body for doc ${i}` }],
      });
    }
  });
  store.searchIndex.sync([scope]);
  store.db.close();

  server = await startServer({ dataDir, port: 0, host: "127.0.0.1", serveClient: true });
  process.stdout.write(`READY:${JSON.stringify({ url: server.url, cookie, heavyIds })}\n`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
