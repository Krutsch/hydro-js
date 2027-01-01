import { createWorkerClient } from "../dist/worker.js";
import type { Row, RowOperations } from "./rows.worker.js";

/** Snapshot only on demand. Local changes never wait for the search worker. */
export function createRowSearch(snapshot: () => Row[], start: () => Worker) {
  const connect = () =>
    createWorkerClient<RowOperations, "replace" | "patch">(start());
  let client: ReturnType<typeof connect> | undefined;
  let loaded: Promise<void> | undefined;
  let current: AbortController | undefined;

  function cancel() {
    current?.abort();
    current = undefined;
  }

  function invalidate() {
    cancel();
    loaded = undefined;
  }

  function reset() {
    invalidate();
    client?.dispose();
    client = undefined;
  }

  async function find(query: string) {
    cancel();
    const request = (current = new AbortController());
    try {
      client ??= connect();
      loaded ??= client.update("replace", snapshot());
      await loaded;
      request.signal.throwIfAborted();
      const indexes = await client.run("sort", query, {
        signal: request.signal,
      });
      request.signal.throwIfAborted();
      return indexes;
    } catch (error) {
      if (request.signal.aborted) throw request.signal.reason;
      reset();
      throw error;
    } finally {
      if (current === request) current = undefined;
    }
  }

  return { find, cancel, invalidate, reset };
}
