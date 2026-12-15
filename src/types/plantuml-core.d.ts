declare module "@plantuml/core" {
  export interface PlantUmlRenderOptions {
    dark?: boolean;
    maxSvgSize?: number;
  }

  export function render(
    lines: readonly string[],
    targetId: string,
    options?: PlantUmlRenderOptions,
  ): void;

  export function renderToString(
    lines: readonly string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
    options?: PlantUmlRenderOptions,
  ): void;
}

declare module "@plantuml/core/viz-global.js" {
  const viz: unknown;
  export default viz;
}
