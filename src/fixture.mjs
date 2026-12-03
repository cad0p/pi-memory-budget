// Deterministic generator for synthetic pi session files (JSONL, version 3).
// Format reference: pi docs/session-format.md and docs/message-types.md.
// Everything is generated from the seed: no real session content is used.

import fs from "node:fs";
import path from "node:path";

const MB = 1024 * 1024;
export const FIXTURE_FORMAT = 2;
export const FIXTURE_SHAPES = Object.freeze([
  "default",
  "rewound",
  "compacted",
]);

/** @param {number} seed */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "the of and to in is it that for with as on be this by from or an are was not " +
  "file path error build test run line code value function module config result " +
  "session entry message agent tool call output input memory buffer string array " +
  "object import export const let return async await promise stream parse render " +
  "commit branch merge review issue check status warn info debug trace request " +
  "response handler server client socket timeout retry cache index search query " +
  "update delete create read write append remove list map filter reduce sort"
).split(" ");

/** @type {{ name: string, args: (r: () => number) => Record<string, unknown> }[]} */
const TOOLS = [
  {
    name: "bash",
    args: (r) => ({ command: `echo ${word(r)} && ls -la ${word(r)}` }),
  },
  { name: "read", args: (r) => ({ path: `src/${word(r)}/${word(r)}.ts` }) },
  {
    name: "edit",
    args: (r) => ({
      path: `src/${word(r)}.ts`,
      edits: [{ oldText: sentence(r, 6), newText: sentence(r, 8) }],
    }),
  },
  {
    name: "write",
    args: (r) => ({ path: `docs/${word(r)}.md`, content: sentence(r, 40) }),
  },
  { name: "grep", args: (r) => ({ pattern: word(r), path: "src" }) },
];
const CUSTOM_TYPES = [
  "synthetic-ext-state",
  "synthetic-tracker",
  "synthetic-usage-note",
];

/** @param {() => number} r */
function word(r) {
  return WORDS[Math.floor(r() * WORDS.length)];
}

/**
 * @param {() => number} r
 * @param {number} n
 */
function sentence(r, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(word(r));
  return out.join(" ");
}

/**
 * Pool of pseudo-random text that payloads are sliced from (cheap to generate
 * hundreds of MB of content from).
 * @param {() => number} r
 */
function makePool(r) {
  const parts = [];
  let len = 0;
  while (len < 1.5 * MB) {
    const line = sentence(r, 4 + Math.floor(r() * 14));
    parts.push(line);
    len += line.length + 1;
  }
  return parts.join("\n");
}

/** @param {() => number} r */
function nextIdLike(r) {
  let s = "";
  for (let i = 0; i < 16; i++) s += Math.floor(r() * 16).toString(16);
  return s;
}

/**
 * @typedef {"default" | "rewound" | "compacted"} FixtureShape
 */

/**
 * @typedef {object} FixtureOptions
 * @property {number} mb target size in MiB
 * @property {number} [seed]
 * @property {FixtureShape} [shape] tree shape to generate (default: default)
 * @property {string} [cwd] cwd recorded in the session header (default: filesystem root, which always exists)
 */

/**
 * @typedef {object} FixtureStats
 * @property {number} bytes total file bytes
 * @property {number} entries entries after the session header
 * @property {number} branches entries whose parent already has a child
 * @property {Record<string, number>} types counts per entry type (messages by role)
 * @property {FixtureShape} shape generated shape
 * @property {number} activeBranchBytes bytes of entries on the final leaf-to-root branch (header excluded)
 * @property {number} activeBranchEntries entries on the final leaf-to-root branch
 * @property {number} activeBranchRatio activeBranchBytes / bytes
 */

/**
 * @param {string} shape
 * @returns {asserts shape is FixtureShape}
 */
export function assertFixtureShape(shape) {
  if (!FIXTURE_SHAPES.includes(/** @type {FixtureShape} */ (shape))) {
    throw new Error(
      `unknown fixture shape "${shape}" (expected ${FIXTURE_SHAPES.join(", ")})`,
    );
  }
}

/**
 * The shared machinery of a fixture writer: ids, timestamps, tree parentage,
 * chunked output and the realistic message mix used by every shape.
 * @param {string} file
 * @param {Required<Pick<FixtureOptions, "mb">> & FixtureOptions} opts
 */
function createWriter(file, opts) {
  const seed = opts.seed ?? 1;
  const shape = opts.shape ?? "default";
  const targetBytes = Math.round(opts.mb * MB);
  const r = mulberry32(seed);
  const pool = makePool(r);
  const salt = Math.floor(r() * 0xffffffff) >>> 0;
  const baseMs = Date.UTC(2026, 0, 1);
  // pi refuses a session whose stored cwd does not exist, so default to one that does.
  const sessionCwd = opts.cwd ?? path.parse(process.cwd()).root;

  let counter = 0;
  let clock = 0;
  const nextId = () => {
    // Bijective 32-bit mixing of a counter: unique ids without a lookup set.
    let x = (counter++ ^ salt) >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
    x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0;
    x = (x ^ (x >>> 16)) >>> 0;
    return x.toString(16).padStart(8, "0");
  };
  /** @param {number} n */
  const text = (n) => {
    const start = Math.floor(r() * (pool.length - n));
    return pool.slice(start, start + n);
  };
  /** log-uniform integer in [lo, hi]
   * @param {number} lo @param {number} hi */
  const logInt = (lo, hi) =>
    Math.floor(Math.exp(Math.log(lo) + r() * (Math.log(hi) - Math.log(lo))));

  const fd = fs.openSync(file, "w");
  /** @type {string[]} */
  let chunk = [];
  let chunkBytes = 0;
  const state = {
    bytes: 0,
    entries: 0,
    branches: 0,
    /** @type {Record<string, number>} */
    types: {},
    /** @type {string | null} */
    tip: null,
    /** @type {Map<string, string | null>} */
    parents: new Map(),
    /** @type {Map<string, number>} */
    entryBytes: new Map(),
  };
  /** @type {Set<string>} parents that already have a child */
  const hasChild = new Set();

  const flush = () => {
    if (chunk.length) fs.writeSync(fd, chunk.join(""));
    chunk = [];
    chunkBytes = 0;
  };
  /** @param {object} obj @param {string} [kind] */
  const emit = (obj, kind) => {
    const line = `${JSON.stringify(obj)}\n`;
    const n = Buffer.byteLength(line);
    chunk.push(line);
    chunkBytes += n;
    state.bytes += n;
    if (kind) state.types[kind] = (state.types[kind] ?? 0) + 1;
    const id = /** @type {{ id?: unknown }} */ (obj).id;
    if (typeof id === "string") state.entryBytes.set(id, n);
    if (chunkBytes > 4 * MB) flush();
  };

  const uuid = () => {
    const h = () =>
      Math.floor(r() * 0xffffffff)
        .toString(16)
        .padStart(8, "0");
    const a = h();
    const b = h();
    const c = h();
    const d = h();
    return `${a}-${b.slice(0, 4)}-7${b.slice(5, 8)}-a${c.slice(1, 4)}-${c.slice(4)}${d}`;
  };
  const stamp = () => {
    clock += 1500 + Math.floor(r() * 6000);
    return {
      iso: new Date(baseMs + clock).toISOString(),
      ms: baseMs + clock,
    };
  };

  /**
   * Append an entry. With no explicit parent it continues at the current tip;
   * with one it branches there and moves the tip to the new entry, exactly like
   * pi's append-only session tree.
   * @param {object} body
   * @param {string} kind
   * @param {string | null} [parent]
   * @returns {string} the new entry id
   */
  const add = (body, kind, parent) => {
    const id = nextId();
    const parentId = parent === undefined ? state.tip : parent;
    if (parentId !== null && hasChild.has(parentId)) state.branches++;
    if (parentId !== null) hasChild.add(parentId);
    state.parents.set(id, parentId);
    emit({ ...body, id, parentId, timestamp: stamp().iso }, kind);
    state.entries++;
    state.tip = id;
    return id;
  };
  /** @param {Record<string, unknown>} body */
  const message = (body) => ({
    type: "message",
    message: { ...body, timestamp: baseMs + clock },
  });
  /** @param {number} out */
  const usage = (out) => {
    const input = 800 + Math.floor(r() * 40000);
    return {
      input,
      output: out,
      cacheRead: Math.floor(r() * 90000),
      cacheWrite: Math.floor(r() * 3000),
      totalTokens: input + out,
      cost: {
        input: 0.003,
        output: 0.004,
        cacheRead: 0.001,
        cacheWrite: 0.002,
        total: 0.01,
      },
    };
  };

  const setup = () => {
    emit(
      {
        type: "session",
        version: 3,
        id: uuid(),
        timestamp: new Date(baseMs).toISOString(),
        cwd: sessionCwd,
      },
      "session",
    );
    add(
      message({
        role: "system",
        content: "",
        sections: { preamble: text(600), cwd: sessionCwd },
        toolsAdded: TOOLS.map((t) => ({
          name: t.name,
          description: text(120),
          parameters: { type: "object" },
        })),
      }),
      "message:system",
    );
    add(
      {
        type: "model_change",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      },
      "model_change",
    );
    add(
      { type: "thinking_level_change", thinkingLevel: "medium" },
      "thinking_level_change",
    );
    add({ type: "session_info", name: "synthetic session" }, "session_info");
  };

  /**
   * One user turn plus 1-4 assistant steps and their tool results.
   * @param {string | null} [parent]
   * @param {{ onUser?: (id: string) => void, onToolResult?: (id: string) => void }} [hooks]
   *   onUser fires immediately after the user entry is written, before the
   *   assistant steps; onToolResult immediately after each tool result. Fixture
   *   format v1 pushed the user id into its label pool BEFORE the turn's tool
   *   results, so the pool order — and which entry `labelable[floor(r()*len)]`
   *   picks — depends on hooks firing at exactly those points. See
   *   writeDefaultShape (byte-frozen).
   * @returns {{ userId: string }}
   */
  const writeTurn = (parent, hooks) => {
    const userId = add(
      message({ role: "user", content: text(logInt(20, 2500)) }),
      "message:user",
      parent,
    );
    if (hooks?.onUser) hooks.onUser(userId);
    const steps = 1 + Math.floor(r() * 4);
    for (let s = 0; s < steps; s++) {
      const nCalls = r() < 0.15 ? 0 : 1 + Math.floor(r() * 3);
      /** @type {object[]} */
      const content = [];
      if (r() < 0.8) {
        content.push({
          type: "thinking",
          thinking: text(logInt(100, 4000)),
          thinkingSignature: text(120).replace(/\s+/g, ""),
        });
      }
      if (r() < 0.7 || nCalls === 0)
        content.push({ type: "text", text: text(logInt(30, 1800)) });
      /** @type {{id: string, name: string}[]} */
      const calls = [];
      for (let c = 0; c < nCalls; c++) {
        const tool = TOOLS[Math.floor(r() * TOOLS.length)];
        const callId = `toolu_${nextIdLike(r)}`;
        calls.push({ id: callId, name: tool.name });
        content.push({
          type: "toolCall",
          id: callId,
          name: tool.name,
          arguments: tool.args(r),
        });
      }
      const out = 50 + Math.floor(r() * 1500);
      add(
        message({
          role: "assistant",
          content,
          api: "anthropic-messages",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          thinkingLevel: "medium",
          usage: usage(out),
          stopReason: nCalls ? "toolUse" : "stop",
        }),
        "message:assistant",
      );
      for (const call of calls) {
        // tiny (tens of bytes) up to ~50 KB, heavy on the small side
        const size = r() < 0.04 ? logInt(20000, 50000) : logInt(20, 6000);
        const id = add(
          message({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: "text", text: text(size) }],
            isError: r() < 0.05,
          }),
          "message:toolResult",
        );
        if (hooks?.onToolResult) hooks.onToolResult(id);
      }
      if (nCalls === 0) break;
    }
    return { userId };
  };

  /** @param {number} turn */
  const writeCustomNoise = (turn) => {
    if (r() < 0.06) {
      add(
        {
          type: "custom",
          customType: CUSTOM_TYPES[Math.floor(r() * CUSTOM_TYPES.length)],
          data: { count: turn, note: text(logInt(10, 300)) },
        },
        "custom",
      );
    }
    if (r() < 0.012) {
      add(
        {
          type: "custom_message",
          customType: "synthetic-injected-context",
          content: text(logInt(100, 2000)),
          display: r() < 0.5,
        },
        "custom_message",
      );
    }
    if (r() < 0.02) {
      // usage: model-attributed accounting that is not a message (e.g. cache
      // warming); hidden from the conversation tree
      add(
        {
          type: "usage",
          kind: "cache_warm",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 20000 + Math.floor(r() * 80000),
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0.01,
              cacheWrite: 0,
              total: 0.01,
            },
          },
        },
        "usage",
      );
    }
  };

  /** @param {string | null} firstKeptEntryId */
  const writeCompaction = (firstKeptEntryId) => {
    add(
      {
        type: "compaction",
        summary: text(logInt(500, 4000)),
        firstKeptEntryId,
        tokensBefore: 60000 + Math.floor(r() * 100000),
        systemMessage: {
          role: "system",
          content: "",
          sections: { preamble: text(600) },
          toolsAdded: [],
          timestamp: baseMs + clock,
        },
        details: {
          readFiles: [`src/${word(r)}.ts`, `docs/${word(r)}.md`],
          modifiedFiles: [`src/${word(r)}.ts`],
        },
      },
      "compaction",
    );
  };

  /**
   * A navigate_tree-style anchor. The label entry itself is the branch point of
   * the next rewind, so the final active path carries the anchor chain.
   * @param {string} name
   * @returns {string} label entry id (the anchor branch point)
   */
  const writeAnchor = (name) => {
    const targetId = state.tip;
    return add({ type: "label", targetId, label: `anchor:${name}` }, "label");
  };

  const close = () => {
    flush();
    fs.closeSync(fd);
  };

  /** @returns {FixtureStats} */
  const stats = () => {
    let activeBranchBytes = 0;
    let activeBranchEntries = 0;
    /** @type {string | null} */
    let cursor = state.tip;
    const seen = new Set();
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      activeBranchEntries++;
      activeBranchBytes += state.entryBytes.get(cursor) ?? 0;
      cursor = state.parents.get(cursor) ?? null;
    }
    return {
      bytes: state.bytes,
      entries: state.entries,
      branches: state.branches,
      types: state.types,
      shape,
      activeBranchBytes,
      activeBranchEntries,
      activeBranchRatio: state.bytes ? activeBranchBytes / state.bytes : 0,
    };
  };

  return {
    add,
    close,
    logInt,
    message,
    r,
    sessionCwd,
    setup,
    state,
    stats,
    targetBytes,
    text,
    writeAnchor,
    writeCompaction,
    writeCustomNoise,
    writeTurn,
  };
}

/**
 * The original shape: a mostly linear conversation with rare plain branches
 * and rare compactions. It remains the control case, not a model of a real
 * rewind-heavy pi session.
 * @param {ReturnType<typeof createWriter>} w
 */
function writeDefaultShape(w) {
  /** @type {string[]} recent user entries usable as branch points */
  const branchPoints = [];
  /** @type {string[]} entries a random label can point at */
  const labelable = [];
  let turn = 0;
  while (w.state.bytes < w.targetBytes) {
    turn++;
    // Occasionally continue from an earlier user entry: a branch.
    /** @type {string | null} */
    let parent = w.state.tip;
    if (turn > 20 && branchPoints.length > 5 && w.r() < 0.004) {
      parent = branchPoints[Math.floor(w.r() * branchPoints.length)];
      if (w.r() < 0.5) {
        parent = w.add(
          {
            type: "branch_summary",
            fromId: w.state.tip,
            summary: w.text(200 + Math.floor(w.r() * 800)),
            details: { readFiles: [`src/${word(w.r)}.ts`], modifiedFiles: [] },
          },
          "branch_summary",
          parent,
        );
      }
    }
    // Byte-frozen: fixture format v1 pushed the user id into branchPoints and
    // labelable right after the user entry — BEFORE the turn's tool results —
    // and drew the `r() < 0.02` labelable check inline after each tool result.
    // Both hooks have to fire at those exact points: reordering them changes
    // the labelable pool order, so a label's targetId diverges even when the
    // RNG stream itself is still in sync (PR #13 review, 12 MB seed 1). Do not
    // deduplicate or re-order this path without re-verifying the pinned sha256
    // values in test/fixture.test.mjs against origin/main's generator.
    w.writeTurn(parent, {
      onUser: (id) => {
        branchPoints.push(id);
        if (branchPoints.length > 400) branchPoints.splice(0, 100);
        labelable.push(id);
      },
      onToolResult: (id) => {
        if (w.r() < 0.02) labelable.push(id);
      },
    });
    w.writeCustomNoise(turn);
    if (w.r() < 0.004) {
      // compaction: summary + prompt checkpoint; firstKeptEntryId keeps the
      // tail of the history, like a real long session
      const kept = branchPoints[Math.max(0, branchPoints.length - 1)];
      w.writeCompaction(kept);
    }
    if (w.r() < 0.01) {
      w.add(
        {
          type: "label",
          targetId: labelable[Math.floor(w.r() * labelable.length)],
          label: `checkpoint-${turn}`,
        },
        "label",
      );
    }
  }
}

/**
 * A rewind-heavy tree: navigate_tree-style anchors, a 0.75-1 MiB work segment
 * (inside the requested 0.5-1 MiB scale), then a branch summary parented on the
 * anchor. All but a small final tail of the work is abandoned; the final
 * leaf-to-root branch is the chain of small anchors and summaries plus that
 * tail, targeting roughly 1-2% of the file.
 * @param {ReturnType<typeof createWriter>} w
 */
function writeRewoundShape(w) {
  let rewindIndex = 0;
  /** @type {string | null} */
  let anchor = w.writeAnchor(`segment-${rewindIndex}`);
  let segmentStart = w.state.bytes;
  let segmentTarget = (0.75 + w.r() * 0.25) * MB;
  /** @type {string | null} */
  let firstUserId = null;
  let turn = 0;

  const rewind = () => {
    // pi-tree-navigator first records a branch label at the abandoned leaf;
    // branch_summary.fromId points at that leaf. The summary itself is a child
    // of the anchor, so everything between anchor and leaf is off the final path.
    const abandonedLeaf = w.add(
      {
        type: "label",
        targetId: firstUserId ?? anchor,
        label: `branch:segment-${rewindIndex}`,
      },
      "label",
    );
    w.add(
      {
        type: "branch_summary",
        fromId: abandonedLeaf,
        summary: w.text(2500 + Math.floor(w.r() * 3000)),
        details: {
          readFiles: [`src/${word(w.r)}.ts`, `docs/${word(w.r)}.md`],
          modifiedFiles: [`src/${word(w.r)}.ts`],
        },
        fromHook: true,
      },
      "branch_summary",
      anchor,
    );
    rewindIndex++;
    anchor = w.writeAnchor(`segment-${rewindIndex}`);
    segmentStart = w.state.bytes;
    segmentTarget = (0.75 + w.r() * 0.25) * MB;
    firstUserId = null;
  };

  // Leave room for a small active tail after the final rewind. The extra 80
  // KiB covers the final summary/anchor plus overshoot from the last large tool
  // result, so the tail is really written instead of being eaten by rounding.
  const tailBytes = Math.max(32 * 1024, w.targetBytes * 0.007);
  const abandonedTarget = w.targetBytes - tailBytes - 80 * 1024;
  while (w.state.bytes < abandonedTarget) {
    if (w.state.bytes - segmentStart >= segmentTarget) rewind();
    const written = w.writeTurn();
    if (firstUserId === null) firstUserId = written.userId;
    turn++;
    w.writeCustomNoise(turn);
  }
  // Abandon the in-progress segment too, then continue for a small tail. Real
  // rewind-heavy sessions do have a little live work after the latest summary;
  // together with the summary chain this lands the active branch near 1-2%.
  if (w.state.bytes !== segmentStart) rewind();
  do {
    const written = w.writeTurn();
    turn++;
    w.writeCustomNoise(turn);
    if (firstUserId === null) firstUserId = written.userId;
  } while (w.state.bytes < w.targetBytes);
}

/**
 * A compaction-heavy linear session: compactions stay on the active path, and
 * the final compaction is written at the end with its firstKeptEntryId near the
 * tip, so almost all bytes precede the kept tail.
 * @param {ReturnType<typeof createWriter>} w
 */
function writeCompactedShape(w) {
  /** @type {string | null} */
  let lastUserId = null;
  let segmentStart = w.state.bytes;
  let compactionTarget = (1.5 + w.r() * 1.5) * MB;
  let turn = 0;
  const compact = () => {
    if (lastUserId === null) return;
    w.writeCompaction(lastUserId);
    segmentStart = w.state.bytes;
    compactionTarget = (1.5 + w.r() * 1.5) * MB;
  };
  while (w.state.bytes < w.targetBytes) {
    if (w.state.bytes - segmentStart >= compactionTarget) compact();
    const written = w.writeTurn();
    lastUserId = written.userId;
    turn++;
    w.writeCustomNoise(turn);
  }
  compact();
}

/**
 * Writes a synthetic session file of about `mb` MiB.
 * @param {string} file output path
 * @param {FixtureOptions} opts
 * @returns {FixtureStats}
 */
export function writeFixture(file, opts) {
  const shape = opts.shape ?? "default";
  assertFixtureShape(shape);
  const w = createWriter(file, { ...opts, shape });
  try {
    w.setup();
    if (shape === "rewound") writeRewoundShape(w);
    else if (shape === "compacted") writeCompactedShape(w);
    else writeDefaultShape(w);
  } finally {
    w.close();
  }
  return w.stats();
}

/**
 * Cache path of a fixture for (seed, mb, shape) under dir.
 * @param {string} dir
 * @param {number} mb
 * @param {number} seed
 * @param {FixtureShape} [shape]
 */
export function fixturePath(dir, mb, seed, shape = "default") {
  assertFixtureShape(shape);
  // The default shape is byte-identical to the v1 generator, so it keeps the
  // v1 cache key and existing caches stay valid. Only the new shapes get v2
  // keys (there is no session-v2-default-*.jsonl: such a file would come from
  // the brief window where default diverged, and must never be reused).
  const name =
    shape === "default"
      ? `session-v1-seed${seed}-${mb}mb.jsonl`
      : `session-v${FIXTURE_FORMAT}-${shape}-seed${seed}-${mb}mb.jsonl`;
  return path.join(dir, name);
}

/**
 * Returns the cached fixture for (seed, mb, shape), generating it when absent.
 * The file is written under a temporary name and renamed, so a half-written
 * file is never reused.
 * @param {string} dir
 * @param {number} mb
 * @param {number} seed
 * @param {FixtureShape} [shape]
 * @returns {{ file: string, generated: boolean }}
 */
export function ensureFixture(dir, mb, seed, shape = "default") {
  assertFixtureShape(shape);
  fs.mkdirSync(dir, { recursive: true });
  const file = fixturePath(dir, mb, seed, shape);
  if (fs.existsSync(file) && fs.statSync(file).size > 0)
    return { file, generated: false };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFixture(tmp, { mb, seed, shape });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { file, generated: true };
}
