import { batch, effect } from "./composition.js";
import { createReadonlyValue, getValue, reactive, unset, } from "./reactivity.js";
export function createResource(source, loader) {
    const revision = reactive(0);
    let disposed = false;
    let key;
    let previous;
    let stop = () => { };
    const output = createReadonlyValue({ status: "idle" }, dispose);
    const publish = (state) => batch(() => output.publish(state));
    function dispose() {
        if (disposed)
            return;
        disposed = true;
        source = loader = undefined;
        key = previous = undefined;
        try {
            stop();
        }
        finally {
            try {
                unset(revision);
            }
            finally {
                output.signal.dispose();
            }
        }
    }
    function fail(error) {
        publish({ status: "error", error, ...(previous && { previous }) });
    }
    try {
        stop = effect((onCleanup) => {
            getValue(revision);
            key = undefined;
            try {
                const next = source();
                if (disposed)
                    return;
                key = next;
            }
            catch (error) {
                if (disposed)
                    throw error;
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
                if (signal.aborted)
                    return;
                let value;
                try {
                    value = await loader(key, { signal });
                }
                catch (error) {
                    if (!signal.aborted)
                        fail(error);
                    return;
                }
                if (signal.aborted)
                    return;
                previous = { value };
                publish({ status: "ready", value });
            });
        });
    }
    catch (error) {
        dispose();
        throw error;
    }
    return {
        state: output.signal,
        reload() {
            if (disposed)
                throw new Error("Cannot reload a disposed resource");
            revision((value) => value + 1);
            return key !== undefined;
        },
        dispose,
    };
}
