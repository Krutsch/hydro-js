import type {
  createRenderer,
  ReactiveSignal,
  RendererBinding,
} from "hydro-js/renderer";
import type { CanvasNode } from "./canvas-host.js";

export type PlateName = "jade" | "coral";
type PlateLayout = {
  x: number;
  y: number;
  width: number;
  height: number;
  fill: string;
  number: string;
  align: "left" | "right";
};
type CanvasElement = CanvasNode;
type SceneRenderer = Pick<
  ReturnType<typeof createRenderer<object, CanvasElement, object, object>>,
  "h" | "bind" | "block"
>;
type SceneState = {
  front: ReactiveSignal<PlateName>;
  showHatch: ReactiveSignal<boolean>;
  hover: ReactiveSignal<PlateName | "">;
  selectFront(name: PlateName): void;
};

declare namespace h {
  namespace JSX {
    type Element = CanvasElement;
    interface ElementChildrenAttribute {
      children: unknown;
    }
    interface IntrinsicElements {
      plate: PlateLayout & {
        name: PlateName;
        onPress: () => void;
        highlighted: boolean | RendererBinding<boolean>;
        children: string;
      };
      hatch: Record<string, never>;
    }
  }
}

const plates: Record<PlateName, PlateLayout & { label: string }> = {
  jade: {
    x: 102,
    y: 64,
    width: 294,
    height: 224,
    fill: "#a9e18e",
    number: "01",
    align: "left",
    label: "JADE",
  },
  coral: {
    x: 316,
    y: 124,
    width: 302,
    height: 224,
    fill: "#ff997d",
    number: "02",
    align: "right",
    label: "CORAL",
  },
};

export function buildCanvasScene(
  // deno-lint-ignore no-unused-vars -- h is the JSX factory in the example tsconfig.
  { h, bind, block }: SceneRenderer,
  { front, showHatch, hover, selectFront }: SceneState,
) {
  const plate = (name: PlateName) => {
    const { label, ...layout } = plates[name];
    return (
      <plate
        {...layout}
        name={name}
        onPress={() => selectFront(name)}
        highlighted={bind(hover, (value) => name === value)}
      >
        {label}
      </plate>
    );
  };

  return [
    block(front, (name) =>
      name === "jade"
        ? [plate("coral"), plate("jade")]
        : [plate("jade"), plate("coral")],
    ),
    block(showHatch, (visible) => (visible ? <hatch /> : null)),
  ];
}
