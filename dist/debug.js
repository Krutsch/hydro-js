import { onAttributeChange, onTreeChange } from "./library.js";
function warnSlowUpdate(sample) {
    console.warn(`[HYDRO_SLOW_UPDATE] ${sample.label}: ${sample.duration.toFixed(1)} ms` +
        ` (${sample.treeWrites} tree writes, ${sample.attributeWrites} attribute writes)`);
}
export function traceUpdates(root, { attributes = [], slowMs = 16, report = warnSlowUpdate } = {}) {
    let treeWrites = 0;
    let attributeWrites = 0;
    const subscriptions = [
        onTreeChange(() => treeWrites++, root),
        ...Array.from(new Set(attributes), (element) => onAttributeChange(() => attributeWrites++, element)),
    ];
    return {
        measure(label, operation) {
            if (!subscriptions.length)
                return operation();
            const start = performance.now();
            const treeBefore = treeWrites;
            const attributesBefore = attributeWrites;
            try {
                return operation();
            }
            finally {
                if (subscriptions.length) {
                    const sample = {
                        label,
                        duration: performance.now() - start,
                        treeWrites: treeWrites - treeBefore,
                        attributeWrites: attributeWrites - attributesBefore,
                    };
                    performance.measure(`hydro:${label}`, {
                        start,
                        duration: sample.duration,
                        detail: sample,
                    });
                    if (sample.duration >= slowMs)
                        report(sample);
                }
            }
        },
        stop() {
            for (const unsubscribe of subscriptions)
                unsubscribe();
            subscriptions.length = 0;
        },
    };
}
