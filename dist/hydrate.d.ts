export declare class HydrationMismatchError extends Error {
    readonly path: string;
    constructor(path: string, reason: string);
}
export declare function hydrate(candidate: Element | DocumentFragment, container: Element): () => void;
