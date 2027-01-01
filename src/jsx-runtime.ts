import { h } from "./library.js";

type Props = { children?: unknown } & Record<string, unknown>;
const toChildren = (c: unknown) =>
  c == null ? [] : Array.isArray(c) ? c : [c];

export function jsx(type: any, props: Props) {
  const { children, ...rest } = props ?? {};
  return h(type, rest, ...toChildren(children));
}
export const jsxs = jsx;
export const jsxDEV = jsx; // for jsx-dev-runtime
export function Fragment(props: Props) {
  return h({ children: toChildren(props?.children) }, null) as DocumentFragment;
}

export declare namespace JSX {
  export type Element = any;
  export interface IntrinsicElements {
    [name: string]: any;
  }
}
