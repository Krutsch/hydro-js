import { assert } from "@esm-bundle/chai";
import {
  createWorkerClient,
  exposeWorker,
  type WorkerClient,
} from "../dist/worker.js";
import { createRowSearch } from "./hybrid-search.js";
import type { RowOperations } from "./rows.worker.js";

declare function describe(name: string, body: () => void): void;
declare function it(name: string, body: () => unknown): void;

async function withRows(
  test: (
    client: WorkerClient<RowOperations, "replace" | "patch">,
    replies: unknown[],
  ) => Promise<void>,
) {
  const worker = new Worker(new URL("./rows.worker.js", import.meta.url), {
    type: "module",
  });
  const replies: unknown[] = [];
  worker.addEventListener("message", ({ data }) => replies.push(data));
  const client = createWorkerClient<RowOperations, "replace" | "patch">(worker);
  try {
    await client.update("replace", [
      { id: 1, label: "pear" },
      { id: 2, label: "apple" },
      { id: 3, label: "plum" },
    ]);
    replies.length = 0;
    await test(client, replies);
  } finally {
    client.dispose();
  }
}

describe("Worker client", () => {
  it("rejects page-side exposure and uncloneable reads without stalling the queue", async () => {
    assert.throws(() => exposeWorker({}), /dedicated worker/);
    const client = createWorkerClient<{
      count(query: unknown): number;
      sort(query: string): Uint32Array;
    }>(new URL("./rows.worker.js", import.meta.url));
    try {
      const reason = new Error("before dispatch");
      const [cancelled, bad, next] = await Promise.allSettled([
        client.run("count", "", { signal: AbortSignal.abort(reason) }),
        client.run("count", () => {}),
        client.run("sort", ""),
      ]);
      if (cancelled.status !== "rejected" || bad.status !== "rejected")
        throw new Error("Expected both reads to fail");
      assert.strictEqual(cancelled.reason, reason);
      assert.equal(bad.reason.name, "DataCloneError");
      if (next.status === "rejected") throw next.reason;
      assert.lengthOf(next.value, 0);
    } finally {
      client.dispose();
    }
  });

  it("reports even non-serializable throws and dispatches the next operation", async () => {
    const entry = new URL("../dist/worker.js", import.meta.url);
    const source = `
      import { exposeWorker } from "${entry}";
      exposeWorker({
        fail() { throw Object.create(null); },
        metadata() { throw Object.assign(new Error("bad metadata"), { name: () => {} }); },
        check() { return 42; }
      });`;
    const url = URL.createObjectURL(
      new Blob([source], { type: "text/javascript" }),
    );
    const client = createWorkerClient<{
      fail(): never;
      metadata(): never;
      check(): number;
    }>(new URL(url));
    try {
      const [failed, metadata, next] = await Promise.allSettled([
        client.run("fail"),
        client.run("metadata"),
        client.run("check"),
      ]);
      if (failed.status !== "rejected" || metadata.status !== "rejected")
        throw new Error("Expected read failures");
      assert.equal(failed.reason.message, "Cannot serialize worker error");
      assert.equal(failed.reason.cause.operation, "fail");
      assert.equal(metadata.reason.message, "bad metadata");
      assert.equal(metadata.reason.cause.operation, "metadata");
      if (next.status === "rejected") throw next.reason;
      assert.equal(next.value, 42);
    } finally {
      client.dispose();
      URL.revokeObjectURL(url);
    }
  });

  it("fails all pending calls on an invalid or unreadable reply", async () => {
    for (const [type, data] of [
      ["message", { id: 1 }],
      ["message", { id: 1, error: { toString: null } }],
      ["messageerror", null],
    ] as const) {
      const worker = new Worker(new URL("./rows.worker.js", import.meta.url), {
        type: "module",
      });
      const client = createWorkerClient<RowOperations>(worker);
      try {
        const pending = Promise.allSettled([
          client.run("count", ""),
          client.run("sort", ""),
        ]);
        worker.dispatchEvent(new MessageEvent(type, { data }));
        for (const call of await pending) {
          if (call.status !== "rejected")
            throw new Error("Expected a rejected call");
          assert.equal(
            call.reason.message,
            type === "message"
              ? "Invalid worker reply"
              : "Cannot read worker reply",
          );
        }
        assert.isNull(worker.onmessage);
        assert.isNull(worker.onerror);
      } finally {
        client.dispose();
      }
    }
  });

  it("reports module startup failures even before the first call", async () => {
    const url = URL.createObjectURL(
      new Blob(['throw new Error("Failed to initialize")'], { type: "text/javascript" }),
    );
    const worker = new Worker(url, { type: "module" });
    const client = createWorkerClient<{ ping(): void }>(worker);
    try {
      const failure = await new Promise<ErrorEvent>((resolve) =>
        worker.addEventListener("error", (event) => {
          event.preventDefault();
          resolve(event);
        }),
      );
      const [call] = await Promise.allSettled([client.run("ping")]);
      assert.equal(call.status, "rejected");
      if (call.status === "rejected") {
        assert.equal(call.reason.message, failure.message || "Worker failed");
        if (failure.filename) assert.equal(call.reason.cause.url, failure.filename);
      }
    } finally {
      client.dispose();
      URL.revokeObjectURL(url);
    }
  });

  it("transfers snapshots and interrupts a running read before the next read", async () => {
    const entry = new URL("../dist/worker.js", import.meta.url);
    const source = `
      import { exposeWorker } from "${entry}";
      let values, port, interrupted = false;
      exposeWorker({
        init(input) { ({ values, port } = input); },
        wait(input, { signal }) {
          port.postMessage("started");
          return new Promise((resolve) => {
            signal.onabort = () => { interrupted = true; resolve(); };
          });
        },
        check() { return [values[0], interrupted]; }
      });`;
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const client = createWorkerClient<{
      init(input: { values: Uint32Array; port: MessagePort }): void;
      wait(): Promise<void>;
      check(): [number, boolean];
    }, "init">(new URL(url));
    const { port1, port2 } = new MessageChannel();
    try {
      const values = Uint32Array.of(42);
      await client.update("init", { values, port: port2 }, {
        transfer: [values.buffer, port2],
      });
      assert.equal(values.byteLength, 0);
      const started = new Promise((resolve) => (port1.onmessage = resolve));
      const controller = new AbortController();
      const waiting = client.run("wait", undefined, {
        signal: controller.signal,
      });
      await started;
      controller.abort();
      const [stale, next] = await Promise.allSettled([
        waiting,
        client.run("check"),
      ]);
      assert.equal(stale.status, "rejected");
      if (next.status === "rejected") throw next.reason;
      assert.deepEqual(next.value, [42, true]);
    } finally {
      client.dispose();
      port1.close();
      URL.revokeObjectURL(url);
    }
  });

  it("retains rows and delivers independent reads", () =>
    withRows(async (client) => {
      const [indexes, count] = await Promise.all([
        client.run("sort", "p"),
        client.run("count", "plu"),
      ]);
      assert.instanceOf(indexes, Uint32Array);
      assert.deepEqual([...indexes], [1, 0, 2]);
      assert.equal(count, 1);
    }));

  it("executes only the first and newest of ten rapid sorts", () =>
    withRows(async (client, replies) => {
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, i) =>
          client.run("sort", i === 9 ? "plu" : ""),
        ),
      );
      assert.lengthOf(replies, 2);
      for (const result of results.slice(0, -1)) {
        assert.equal(result.status, "rejected");
        if (result.status === "rejected")
          assert.equal(result.reason.name, "AbortError");
      }
      const last = results[9];
      if (last.status === "rejected") throw last.reason;
      assert.deepEqual([...last.value], [2]);
    }));

  it("invalidates old reads and applies every patch before the next sort", () =>
    withRows(async (client) => {
      const [stale, first, second, sorted] = await Promise.allSettled([
        client.run("sort", ""),
        client.update("patch", { index: 0, label: "cherry" }),
        client.update("patch", { index: 1, label: "orange" }),
        client.run("sort", "r"),
      ]);
      assert.equal(stale.status, "rejected");
      assert.equal(first.status, "fulfilled");
      assert.equal(second.status, "fulfilled");
      if (sorted.status === "rejected") throw sorted.reason;
      assert.deepEqual([...sorted.value], [0, 1]);
    }));

  it("aborts a queued read and rejects unfinished calls on disposal", () =>
    withRows(async (client, replies) => {
      const controller = new AbortController();
      const sort = client.run("sort", "");
      const count = client.run("count", "", {
        signal: controller.signal,
      });
      controller.abort();
      const results = await Promise.allSettled([sort, count]);
      assert.equal(results[0].status, "fulfilled");
      assert.equal(results[1].status, "rejected");
      const reads = [client.run("sort", ""), client.run("count", "")];
      client.dispose();
      reads.push(client.run("count", ""));
      const closed = await Promise.allSettled(reads);
      assert.isTrue(closed.every((read) => read.status === "rejected"));
      assert.lengthOf(replies, 1);
    }));

  it("closes on a failed mutation instead of returning unsynced results", () =>
    withRows(async (client) => {
      const results = await Promise.allSettled([
        client.update("patch", { index: 10, label: "missing" }),
        client.run("sort", ""),
      ]);
      for (const result of results) {
        assert.equal(result.status, "rejected");
        if (result.status === "rejected") {
          assert.equal(result.reason.message, "Unknown row");
          assert.equal(result.reason.name, "RangeError");
          assert.equal(result.reason.cause.operation, "patch");
          assert.include(result.reason.stack, "rows.worker.js");
        }
      }
    }));
});

describe("Hybrid row search", () => {
  it("only snapshots on demand, reuses the worker and rejects obsolete rankings", async () => {
    let loads = 0;
    let starts = 0;
    const rows = [
      { id: 1, label: "pear" },
      { id: 2, label: "apple" },
    ];
    const search = createRowSearch(
      () => {
        loads++;
        return rows;
      },
      () => {
        starts++;
        return new Worker(new URL("./rows.worker.js", import.meta.url), {
          type: "module",
        });
      },
    );
    try {
      search.invalidate();
      assert.equal(starts, 0);
      const stale = search.find("");
      rows.reverse();
      search.invalidate();
      const [result] = await Promise.allSettled([stale]);
      assert.equal(result.status, "rejected");
      if (result.status === "rejected")
        assert.equal(result.reason.name, "AbortError");
      assert.deepEqual([...(await search.find(""))], [0, 1]);
      assert.deepEqual([...(await search.find("pear"))], [1]);
      assert.equal(loads, 2);
      assert.equal(starts, 1);
      search.reset();
      assert.deepEqual([...(await search.find("apple"))], [0]);
      assert.equal(starts, 2);
    } finally {
      search.reset();
    }
  });
});
