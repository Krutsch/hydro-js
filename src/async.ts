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
    source = loader = undefined!;
    key = previous = undefined;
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

  function fail(error: unknown) {
    publish({ status: "error", error, ...(previous && { previous }) });
  }

  try {
    stop = effect((onCleanup) => {
      getValue(revision);
      key = undefined;
      try {
        const next = source();
        if (disposed) return;
        key = next;
      } catch (error) {
        if (disposed) throw error;
        fail(error);
        return;
      }
      if (key === undefined) {
        publish({ status: "idle" });
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      onCleanup(() => controller.abort());
      publish({ status: "pending", ...(previous && { previous }) });
      queueMicrotask(async () => {
        if (signal.aborted) return;
        let value: Value;
        try {
          value = await loader(key!, { signal });
        } catch (error) {
          if (!signal.aborted) fail(error);
          return;
        }
        if (signal.aborted) return;
        previous = { value };
        publish({ status: "ready", value });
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
