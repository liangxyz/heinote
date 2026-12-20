/* What HeiNote does for people, by name: each a function of one input object,
   doing what the window's own controls do — through the workspace's actions
   (createPage, updatePage, movePage…), the editor's commands on a page's
   composed tree (composite.ts, editor-commands.ts) and the databases' own
   rules (database-model.ts) — and saved before it answers.

   schema.ts declares each as a window operation agents may call, and how
   (description, input, effect); the window registers them once, as it
   opens (`useWindowCommands`, workspace-context.tsx); in this standalone
   build no host routes calls to them — agents use the server API instead —
   and the handlers stay so their types keep checking. A command may rely
   on what is on screen, as a person does: a
   `page_id` left out is the page open in the window. */

import { blockCommands } from "./commands-blocks";
import { databaseCommands } from "./commands-database";
import { pageCommands } from "./commands-pages";
import { OPEN_WAIT_MS, pause, refuse, type CommandHost, type HeiNoteCommands } from "./commands-shared";

export type { CommandHost } from "./commands-shared";

/** HeiNote's commands over the window `host()` answers — null until HeiNote has
 *  opened there. */
export function heinoteCommands(host: () => CommandHost | null): HeiNoteCommands {
  async function opened(): Promise<CommandHost> {
    for (const started = Date.now(); ;) {
      const current = host();
      if (current) return current;
      if (Date.now() - started > OPEN_WAIT_MS) refuse("not_ready", "HeiNote is still opening in this window: try again in a moment.");
      await pause(100);
    }
  }

  return {
    ...pageCommands(opened),
    ...blockCommands(opened),
    ...databaseCommands(opened),
  };
}
