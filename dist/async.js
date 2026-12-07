import { batch, effect } from "./composition.js";
import { createReadonlyValue, getValue, reactive, unset, } from "./reactivity.js";
export function createResource(source, loader) {
    const revision = reactive(0);
    let disposed = false;
    let generation = 0;
    let key;
    let previous;
    let stop = () => { };
    const output = createReadonlyValue({ status: "idle" }, dispose);
    const publish = (state) => batch(() => output.publish(state));
    function dispose() {
        if (disposed)
            return;
        disposed = true;
        generation++;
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
    try {
        stop = effect((onCleanup) => {
            getValue(revision);
            key = undefined;
            try {
                key = source();
            }
            catch (error) {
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
            const fail = (error) => {
                if (current()) {
                    publish({ status: "error", error, ...(previous && { previous }) });
                }
            };
            queueMicrotask(() => {
                if (!current())
                    return;
                let result;
                try {
                    result = loader(requestKey, { signal: controller.signal });
                }
                catch (error) {
                    fail(error);
                    return;
                }
                Promise.resolve(result).then((value) => {
                    if (!current())
                        return;
                    previous = { value };
                    publish({ status: "ready", value });
                }, fail);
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
