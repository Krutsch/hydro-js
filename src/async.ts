import { batch, effect } from "./composition.js";
import {
  createReadonlyValue,
  getValue,
  reactive,
  type ReadonlySignal,
  unset,
} from "./reactivity.js";

type Previous<Value> = { readonly value: Value };
export type ResourceState<Value> =
  | { readonly status: "idle" }
  | { readonly status: "pending"; readonly previous?: Previous<Value> }
  | { readonly status: "ready"; readonly value: Value }
  | {
    readonly status: "error";
    readonly error: unknown;
    readonly previous?: Previous<Value>;
  };

export type Resource<Value> = {
  readonly state: ReadonlySignal<ResourceState<Value>>;
  reload(): boolean;
  dispose(): void;
};

export function createResource<Key, Value>(
  source: () => Key | undefined,
  loader: (
    key: Key,
    context: { signal: AbortSignal },
  ) => Value | PromiseLike<Value>,
): Resource<Value> {
  const revision = reactive(0);
  let disposed = false;
  let generation = 0;
  let key: Key | undefined;
  let previous: Previous<Value> | undefined;
  let stop = () => {};
  const output = createReadonlyValue<ResourceState<Value>>(
    { status: "idle" },
    dispose,
  );
  const publish = (state: ResourceState<Value>) =>
    batch(() => output.publish(state));

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation++;
    try {
      stop();
    } finally {
      try {
        unset(revision);
      } finally {
        output.signal.dispose();
      }
    }
  }

  try {
    stop = effect((onCleanup) => {
      getValue(revision);
      key = undefined;
      try {
        key = source();
      } catch (error) {
        publish({ status: "error", error, ...(previous && { previous }) });
        return;
      }
      if (key === undefined) {
        publish({ status: "idle" });
        return;
      }
      const requestKey = key;
      const controller = new AbortController();
      const request = ++generation;
      const current = () => !disposed && request === generation;
      onCleanup(() => {
        generation++;
        controller.abort();
      });
      publish({ status: "pending", ...(previous && { previous }) });
      const fail = (error: unknown) => {
        if (current()) {
          publish({ status: "error", error, ...(previous && { previous }) });
        }
      };
      queueMicrotask(() => {
        if (!current()) return;
        let result: Value | PromiseLike<Value>;
        try {
          result = loader(requestKey, { signal: controller.signal });
        } catch (error) {
          fail(error);
          return;
        }
        Promise.resolve(result).then(
          (value) => {
            if (!current()) return;
            previous = { value };
            publish({ status: "ready", value });
          },
          fail,
        );
      });
    });
  } catch (error) {
    dispose();
    throw error;
  }

  return {
    state: output.signal,
    reload() {
      if (disposed) throw new Error("Cannot reload a disposed resource");
      revision((value: number) => value + 1);
      return key !== undefined;
    },
    dispose,
  };
}
