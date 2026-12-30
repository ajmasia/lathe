/** The width and colour scheme a page is taken and walked at (#288): 1280 px and light unless asked otherwise. */
export interface View {
  width: number;
  scheme: "light" | "dark";
}

export const DEFAULT_VIEW: View = { width: 1280, scheme: "light" };

export const MIN_WIDTH = 320;
export const MAX_WIDTH = 3840;

/** The window's height: a screenshot is of the whole page, whatever its height. */
export const VIEW_HEIGHT = 800;

/** A width as the user writes it, in pixels, or undefined when it is not one lathe takes. */
export function widthOf(width: unknown): number | undefined {
  const px = typeof width === "number" ? width : typeof width === "string" && /^\d{1,5}$/.test(width) ? Number(width) : NaN;

  return Number.isInteger(px) && px >= MIN_WIDTH && px <= MAX_WIDTH ? px : undefined;
}

export const isScheme = (scheme: unknown): scheme is View["scheme"] => scheme === "light" || scheme === "dark";
