// Freeze harness extension: loaded with -e in every freeze run, before the
// measured extensions, candidate and vanilla alike.
//
// It is the seam for the counters the preload probe cannot see from outside:
// pi's model runtime (C5 provider registrations, C6 snapshot rebuilds, the
// factory-time provider state) and the scenario commands (reload, timers,
// shutdown). Its own events are written to the probe's JSONL file and, like
// the probe's, are attributed by the nearest package.json of the measured
// extension; the harness's own file is not a measured root, so its own work is
// never charged to the extension under test.
//
// Configuration arrives under PMB_HARNESS_*, a separate prefix: the preload
// probe deletes every PMB_FREEZE_* variable before pi's code runs.

import fs from "node:fs";
import {
  captureStack,
  createAttributor,
  parseRoots,
  parseStringList,
} from "./freeze-attribution.mjs";

/** A global key, so a reloaded factory reuses the same file descriptor and
 * never double-wraps the runtime prototype. */
const STATE = Symbol.for("pmb.freeze.harness");
/** The harness's public seam, a different key from the state above: the
 * scripted provider reads it, and a child bind re-runs the factory (the state
 * must survive that, the interface object is replaced). */
const HARNESS = Symbol.for("pmb.freeze.harness.api");

export default function freezeHarness(pi) {
  const out = process.env.PMB_HARNESS_OUT;
  /**
   * @type {{ fd: number | null, wrapped: boolean, lastRegistration: { owner: string, at: number } | null, phase: string, parentSessionId: string | null, childOpen: boolean }}
   */
  const state = /** @type {any} */ (globalThis)[STATE] ?? {
    fd: null,
    wrapped: false,
    lastRegistration: null,
    phase: "startup",
    parentSessionId: null,
    childOpen: false,
  };
  /** @type {any} */ (globalThis)[STATE] = state;
  if (state.fd === null && out) {
    try {
      state.fd = fs.openSync(out, "a");
    } catch {
      state.fd = null;
    }
  }
  const attributor = createAttributor({
    extRoots: parseRoots(process.env.PMB_HARNESS_ROOTS),
    piRoots: parseStringList(process.env.PMB_HARNESS_PI_ROOTS),
    nodeDir: process.execPath.replace(/\/[^/]*$/, ""),
    ignoreFile: import.meta.filename,
  });

  /** @param {Record<string, unknown>} ev */
  function emit(ev) {
    if (state.fd === null) return;
    try {
      const seam = /** @type {any} */ (globalThis)[
        Symbol.for("pmb.freeze.probe")
      ];
      const phase =
        typeof seam?.phase === "function" ? seam.phase() : "startup";
      fs.writeSync(
        state.fd,
        `${JSON.stringify({ t: Date.now(), phase, ...ev })}\n`,
      );
    } catch {
      // the harness must never break pi
    }
  }

  /** @param {string} name */
  const setPhase = (name) => {
    state.phase = name;
    const seam = /** @type {any} */ (globalThis)[
      Symbol.for("pmb.freeze.probe")
    ];
    if (typeof seam?.setPhase === "function") seam.setPhase(name);
  };

  /** The child phase ends at the child's first model request, not when the
   * parent's Agent tool returns: what a child costs to start is the work
   * between the tool call and the child asking the model for its first turn. */
  const closeChild = () => {
    if (!state.childOpen) return;
    state.childOpen = false;
    setPhase("idle");
    emit({ kind: "harnessChild", owner: "pmb-harness", step: "done" });
  };

  /** The scripted provider calls this on every model request. The first one
   * in the turn phase is the parent's; while the child phase is open, a
   * request from another session id is the child's first. */
  const harness = {
    /** @param {string | undefined} sessionId */
    noteModelRequest(sessionId) {
      if (state.phase === "child") {
        if (state.parentSessionId === null)
          state.parentSessionId = sessionId ?? null;
        else if (!sessionId || sessionId !== state.parentSessionId)
          closeChild();
      } else if (state.phase === "turn" && state.parentSessionId === null) {
        state.parentSessionId = sessionId ?? null;
      }
    },
    phase: () => state.phase,
  };
  /** @type {any} */ (globalThis)[HARNESS] = harness;

  pi.on("tool_execution_start", (/** @type {any} */ event) => {
    if (String(event?.toolName) !== "Agent" || state.phase !== "turn") return;
    state.childOpen = true;
    setPhase("child");
    emit({ kind: "harnessChild", owner: "pmb-harness", step: "start" });
  });

  pi.on("agent_end", () => {
    // A child can start after the parent's first turn ended (it runs in the
    // background): an open child phase is closed by its first request, never
    // by the parent's agent_end. The turn phase itself closes here.
    if (state.phase === "turn") setPhase("idle");
    emit({ kind: "harnessTurn", owner: "pmb-harness", step: "done" });
  });

  // Proof that a reload really re-evaluated the extension set: one event per
  // factory execution, under an owner the gate never charges.
  emit({ kind: "harnessFactory", owner: "pmb-harness", pid: process.pid });

  /** @param {any} proto */
  function wrapRuntime(proto) {
    for (const name of [
      "registerProvider",
      "registerNativeProvider",
      "unregisterProvider",
    ]) {
      const original = proto[name];
      if (typeof original !== "function") continue;
      proto[name] = function (/** @type {any[]} */ ...args) {
        const at = attributor(captureStack());
        state.lastRegistration = { owner: at.owner, at: Date.now() };
        emit({
          kind: "providerRegistrations",
          api: name,
          provider: String(args[0]?.id ?? args[0] ?? ""),
          owner: at.owner,
          callSite: at.callSite,
        });
        return original.apply(this, args);
      };
    }
    const snapshot = proto.updateModelSnapshot;
    if (typeof snapshot === "function") {
      proto.updateModelSnapshot = function (/** @type {any[]} */ ...args) {
        const at = attributor(captureStack());
        let owner = at.owner;
        let ownerFrom = "call-site";
        // A registration pi defers to a microtask has no extension frame on
        // top any more; the plan charges it to the registration that queued it.
        const last = state.lastRegistration;
        if (
          (owner === "pi-core" || owner === "node" || owner === "unknown") &&
          last &&
          Date.now() - last.at < 1000
        ) {
          owner = last.owner;
          ownerFrom = "last-registration";
        }
        emit({
          kind: "snapshotRebuilds",
          api: "updateModelSnapshot",
          owner,
          ownerFrom,
          callSite: at.callSite,
        });
        return snapshot.apply(this, args);
      };
    }
  }

  let first = true;
  pi.on(
    "session_start",
    async (/** @type {any} */ _event, /** @type {any} */ ctx) => {
      if (first) {
        first = false;
        try {
          const registry = ctx.modelRegistry;
          const runtime = registry?.runtime;
          if (!runtime) {
            emit({
              kind: "seam",
              seam: "modelRuntime",
              ok: false,
              detail: "ctx.modelRegistry.runtime is not reachable in this pi",
            });
          } else {
            const proto = Object.getPrototypeOf(runtime);
            const missing = [
              "registerProvider",
              "registerNativeProvider",
              "unregisterProvider",
              "updateModelSnapshot",
            ].filter((m) => typeof proto?.[m] !== "function");
            if (missing.length)
              emit({
                kind: "seam",
                seam: "modelRuntime",
                ok: false,
                detail: `missing prototype method(s): ${missing.join(", ")}`,
              });
            if (!state.wrapped) {
              state.wrapped = true;
              wrapRuntime(proto);
            }
            // Factory-time registrations happened before any session existed, so
            // they cannot be counted as calls; the catalog's provider count is
            // the state they left behind, candidate minus vanilla.
            // getModels() is the availability-filtered catalog and can be
            // empty on a box with no keys; the snapshot's configured/stored
            // sets are the state factory-time registrations left behind.
            const snapshot = runtime.snapshot;
            const sets = [
              snapshot?.configuredProviders,
              snapshot?.storedProviders,
            ]
              .filter((s) => s && typeof s.size === "number")
              .map((s) => s.size);
            const models =
              registry.getModels?.() ?? runtime.getModels?.() ?? [];
            const providers =
              sets.length > 0
                ? Math.max(...sets)
                : new Set(
                    models
                      .map((/** @type {any} */ m) => m?.provider)
                      .filter(Boolean),
                  ).size;
            emit({ kind: "providerState", owner: "any", count: providers });
          }
        } catch (e) {
          emit({
            kind: "seam",
            seam: "modelRuntime",
            ok: false,
            detail: e instanceof Error ? e.message : String(e),
          });
        }
      }
    },
  );

  pi.on("session_shutdown", (/** @type {any} */ event) => {
    const reason = String(event?.reason ?? "");
    // A reload emits session_shutdown too, but that work is the reload phase:
    // the /pmb-reload command already opened it and closes it after ctx.reload()
    // resolves. Flipping to shutdown here would charge the re-evaluation to the
    // shutdown scenario's counters instead.
    if (reason !== "reload") {
      const seam = /** @type {any} */ (globalThis)[
        Symbol.for("pmb.freeze.probe")
      ];
      if (typeof seam?.setPhase === "function") seam.setPhase("shutdown");
    }
    emit({
      kind: "harnessShutdown",
      owner: "pmb-harness",
      reason,
    });
  });

  pi.registerCommand("pmb-turn", {
    description:
      "Freeze harness: open the turn phase before the driver sends its prompt",
    handler: async () => {
      state.parentSessionId = null;
      setPhase("turn");
      emit({ kind: "harnessTurn", owner: "pmb-harness", step: "start" });
    },
  });

  pi.registerCommand("pmb-reload", {
    description:
      "Freeze harness: reload the extension set (drives the reload phase)",
    handler: async (/** @type {any} */ _args, /** @type {any} */ ctx) => {
      const seam = /** @type {any} */ (globalThis)[
        Symbol.for("pmb.freeze.probe")
      ];
      if (typeof seam?.setPhase === "function") seam.setPhase("reload");
      emit({ kind: "harnessReload", owner: "pmb-harness", step: "start" });
      await ctx.reload();
      // ctx is stale after a reload, but the probe's seam is process-global:
      // closing the phase here is exactly what the driver waits for.
      if (typeof seam?.setPhase === "function") seam.setPhase("idle");
      emit({ kind: "harnessReload", owner: "pmb-harness", step: "done" });
    },
  });

  pi.registerCommand("pmb-fire-timers", {
    description:
      "Freeze harness: fire every armed long timer once (drives the timer phase)",
    handler: async () => {
      const seam = /** @type {any} */ (globalThis)[
        Symbol.for("pmb.freeze.probe")
      ];
      const fired =
        typeof seam?.fireTimers === "function" ? await seam.fireTimers(500) : 0;
      emit({
        kind: "harnessTimers",
        owner: "pmb-harness",
        count: Number(fired) || 0,
      });
    },
  });
}
