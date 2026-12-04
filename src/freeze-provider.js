// The scripted provider: the one model a freeze turn/child scenario talks to.
//
// It is an extension, not a pi-ai import. The provider declares a custom api
// and its own streamSimple, so the answer is an in-process FIFO: no socket, no
// key, no network, and the same script on every run. It is loaded with -e in
// turn/child runs only, before the measured extensions, and it is not in the
// measured roots: its own registration and model work cancels against vanilla.
//
// Script (PMB_HARNESS_SCRIPT, JSON array, one entry per model request):
//   [{"text":"ok"}]                       a text answer
//   [{"tool":"Agent","args":{...}}]       one tool call
//   [{"text":"ok","sync":true}]           answer, after a sync spawn (proves the phase is open)
// Missing entries answer "done" so a longer conversation cannot hang.
import { execSync } from "node:child_process";

const HARNESS = Symbol.for("pmb.freeze.harness.api");

/** @returns {any[]} */
function script() {
  try {
    const raw = JSON.parse(process.env.PMB_HARNESS_SCRIPT ?? "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/**
 * The minimum AssistantMessageEventStream pi consumes: push/end, an async
 * iterator and result(). Keeping our own copy is what makes the provider
 * import-free (the plan forbids importing pi-ai).
 */
class ScriptStream {
  constructor() {
    /** @type {any[]} */ this.q = [];
    /** @type {((r: any) => void)[]} */ this.waiting = [];
    this.ended = false;
    /** @type {any} */ this.final = null;
  }
  /** @param {any} e */
  push(e) {
    const w = this.waiting.shift();
    if (w) w({ value: e, done: false });
    else this.q.push(e);
  }
  /** @param {any} [r] */
  end(r) {
    this.ended = true;
    this.final = r ?? null;
    while (this.waiting.length)
      this.waiting.shift()({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.q.length)
          return Promise.resolve({ value: this.q.shift(), done: false });
        if (this.ended)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((res) => this.waiting.push(res));
      },
    };
  }
  result() {
    return new Promise((res) => {
      const tick = () => (this.ended ? res(this.final) : setTimeout(tick, 5));
      tick();
    });
  }
}

/** @param {any} model @returns {any} */
function emptyMessage(model) {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

let index = 0;
let registered = false;

export default function (pi) {
  // In-process pi-subagents children re-run the factory; the provider is one
  // per process and the script position is per conversation, not per bind.
  if (registered) return;
  registered = true;
  /** @type {any} */ (globalThis)[Symbol.for("pmb.freeze.provider")] = {
    next: () => script()[index++] ?? { text: "done" },
  };
  pi.registerProvider("pmb", {
    name: "PMB scripted",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "pmb",
    api: "pmb-script",
    models: [
      {
        id: "script",
        name: "PMB scripted model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 4096,
        api: "pmb-script",
      },
    ],
    /** @param {any} model @param {any} _context @param {any} [options] */
    streamSimple(model, _context, options) {
      const harness = /** @type {any} */ (globalThis)[HARNESS];
      // The harness decides whether this request is the parent's turn or a
      // child's first request (different session id): the child phase ends
      // here, at the first model request, which is what a child costs to start.
      if (process.env.PMB_HARNESS_DEBUG)
        console.error(
          "pmb:request",
          process.pid,
          index,
          JSON.stringify(options?.sessionId ?? null),
          typeof harness?.phase === "function" ? harness.phase() : "no-harness",
        );
      if (typeof harness?.noteModelRequest === "function")
        harness.noteModelRequest(options?.sessionId);
      const registry = /** @type {any} */ (globalThis)[
        Symbol.for("pmb.freeze.provider")
      ];
      const step = registry?.next?.() ?? { text: "done" };
      const stream = new ScriptStream();
      const partial = emptyMessage(model);
      setTimeout(() => {
        try {
          if (typeof step.sync === "boolean" && step.sync)
            execSync("true", { stdio: "ignore" });
          stream.push({ type: "start", partial });
          if (step.tool) {
            const call = {
              type: "toolCall",
              id: `pmb-${index}`,
              name: String(step.tool),
              arguments: step.args ?? {},
            };
            partial.content.push(call);
            stream.push({ type: "toolcall_start", contentIndex: 0, partial });
            stream.push({
              type: "toolcall_end",
              contentIndex: 0,
              toolCall: call,
              partial,
            });
            partial.stopReason = "toolUse";
            stream.push({ type: "done", reason: "toolUse", message: partial });
            stream.end(partial);
            return;
          }
          const text = String(step.text ?? "done");
          partial.content.push({ type: "text", text });
          stream.push({ type: "text_start", contentIndex: 0, partial });
          stream.push({
            type: "text_delta",
            contentIndex: 0,
            delta: text,
            partial,
          });
          stream.push({
            type: "text_end",
            contentIndex: 0,
            content: text,
            partial,
          });
          partial.stopReason = "stop";
          stream.push({ type: "done", reason: "stop", message: partial });
          stream.end(partial);
        } catch (e) {
          partial.stopReason = "error";
          partial.errorMessage = e instanceof Error ? e.message : String(e);
          stream.push({ type: "error", reason: "error", error: partial });
          stream.end(partial);
        }
      }, 5);
      return stream;
    },
  });
}
