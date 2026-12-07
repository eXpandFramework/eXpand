/**
 * expand-build/engine — jiti-loads the Reactive.XAF /devexpress engine.
 * Imported only from the command handler, never at boot.
 *
 * ESM module, so it must not reach for `__filename`, `__dirname` or
 * `require`: the native TypeScript loader injects those CommonJS globals per
 * file, and only for paths matched against an extension root — the eXpand
 * tree is reached through a link (pane C:\Work\expand, real D:\expand), so an
 * unmatched file loses them and the command dies with "__filename is not
 * defined". `import.meta.url` is the ESM spelling.
 */

import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { piRoot } from "@pi/pi-dev/pi-dist.js";

const RX = "C:/Work/Reactive.XAF/.pi/extensions/reactive-xaf-build";

/** `require` anchored at pi's own install, so the modules asked for below are
 *  the ones pi itself loads. The install comes from the shared locator, which
 *  tries the launcher on PATH, then the entry this process runs from, then
 *  module resolution, and verifies every candidate before believing it. The
 *  path this used to build from `process.execPath` named the node installation
 *  instead of npm's global prefix, where pi actually lives here, so the first
 *  `/devexpress` threw before the menu could open. */
function requireFromPi(): NodeRequire {
  return createRequire(path.join(piRoot(), "package.json"));
}

function loadEngine(): {
  expandProfile: unknown;
  registerBuildCommand: (pi: unknown, seams?: unknown) => void;
} {
  const fileOf = (name: string) => {
    const file = path.join(RX, name + ".ts");
    if (!fs.existsSync(file)) throw new Error("expand-build: missing " + file);
    return file;
  };
  const { createJiti } = requireFromPi()("jiti") as {
    createJiti: (id: string, opts?: object) => (id: string) => any;
  };
  // The base id only anchors relative specifiers; every target below is an
  // absolute path, so any real file serves as the anchor.
  const jiti = createJiti(fileURLToPath(import.meta.url), { moduleCache: false });
  // registerBuildCommand lives in the menu — the composition root that owns
  // the command — not in build.ts, which is the engine the menu drives.
  return {
    expandProfile: jiti(fileOf("profile")).expandProfile,
    registerBuildCommand: jiti(fileOf("menu")).registerBuildCommand,
  };
}

export function attachEngine(pi: any): (args: unknown, ctx: unknown) => Promise<unknown> {
  let captured: { handler?: (args: unknown, ctx: unknown) => Promise<unknown> } | undefined;
  const orig = pi.registerCommand.bind(pi);
  pi.registerCommand = (name: string, def: unknown) => {
    if (name === "devexpress") {
      captured = def as { handler?: (args: unknown, ctx: unknown) => Promise<unknown> };
    }
    return orig(name, def);
  };
  try {
    const engine = loadEngine();
    engine.registerBuildCommand(pi, { profile: engine.expandProfile });
  } finally {
    // The borrow ends with the attach, whatever the outcome: the locator's
    // no-route refusal is a routine first-use failure, and a retry re-enters
    // this function while the wrapper is installed. Without the finally a
    // failed attach would leave pi's registration surface wrapped, and the
    // retry would save that wrapper as the original to restore.
    pi.registerCommand = orig;
  }
  if (!captured?.handler) throw new Error("expand-build: registerBuildCommand did not register");
  return captured.handler;
}
