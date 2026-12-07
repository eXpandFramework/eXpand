---
name: expand-build/engine
description: "Use when the /devexpress command first fires and the loader jiti-loads the Reactive.XAF engine (profile + menu) from C:/Work/Reactive.XAF."
---

# engine.ts — lazy engine attach

`attachEngine(pi)` runs once, on the first `/devexpress` invocation
(index.ts imports it only inside the command handler, never at boot).

## What it does

1. **Captures the engine's handler.** Wraps `pi.registerCommand` so the
   "devexpress" definition the RX engine registers is captured, and
   restores the original in a `finally`, so the borrow of the host's
   registration surface ends when the attach ends — including when it
   throws.
2. **jiti-loads the RX engine.** Resolves jiti as a dependency of the pi
   install pi-dev's locator names (`piRoot()` — the launcher on PATH, then
   the running entry, then module resolution, each candidate verified), then
   loads `profile.ts` (for `expandProfile`) and `menu.ts` (the composition
   root that owns `registerBuildCommand`) from
   `C:/Work/Reactive.XAF/.pi/extensions/reactive-xaf-build` with
   `moduleCache: false`, so sources re-load fresh every boot.
3. **Registers with the profile.** Calls
   `registerBuildCommand(pi, { profile: expandProfile })` — the
   profile comes from the RX repo, the same one the SKILL.md flow
   describes.
4. **Returns the captured handler.** index.ts's own command handler
   delegates every subsequent `/devexpress` call to it.

## Failure modes (all throw)

- `@pi/pi-dev/pi-dist.js` does not resolve at import → the command dies
  before it starts. That name is answered by pi's loader's alias table
  under pi, and by this tree's own `resolve.mjs` floor in a plain-node
  host; a host that answers neither aborts with node's module error.
- No route names a pi install → the locator throws with every attempt and
  its reason, and the jiti require never runs.
- `profile.ts` or `menu.ts` missing in the RX extension dir → error
  names the missing file.
- The engine registers no "devexpress" handler → "registerBuildCommand
  did not register".

The loader never silently falls back; a broken RX checkout surfaces as
a command error on first use, not a boot failure.
