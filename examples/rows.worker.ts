import { exposeWorker, type WorkerContext } from "../dist/worker.js";

export type Row = { id: number; label: string };
let rows: Row[] = [];

const operations = {
  replace(snapshot: Row[]) {
    rows = snapshot;
  },
  patch({ index, label }: { index: number; label: string }) {
    if (!rows[index]) throw new RangeError("Unknown row");
    rows[index].label = label;
  },
  async sort(query: string, { transfer, signal }: WorkerContext) {
    const matches: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (i && i % 16384 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      if (rows[i].label.includes(query)) matches.push(i);
    }
    matches.sort((a, b) => {
      const left = rows[a];
      const right = rows[b];
      return left.label < right.label
        ? -1
        : left.label > right.label
          ? 1
          : left.id - right.id;
    });
    const indexes = Uint32Array.from(matches);
    transfer.push(indexes.buffer);
    return indexes;
  },
  count(query: string) {
    return rows.reduce((n, row) => n + Number(row.label.includes(query)), 0);
  },
};

export type RowOperations = typeof operations;
exposeWorker(operations);
