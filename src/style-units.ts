/**
 * Static `style` objects are serialized into template HTML at compile time.
 * A number gets `px` (React's rule), except for unitless properties, `0`
 * and custom properties: `{ fontSize: 12 }` → `font-size:12px`.
 *
 * Same list and rule as the sinwan runtime (`sinwan/src/common/style-value.ts`),
 * which handles dynamic style values: keep both in sync.
 */

const UNITLESS_PROPERTIES = new Set([
  "animationIterationCount",
  "aspectRatio",
  "borderImageOutset",
  "borderImageSlice",
  "borderImageWidth",
  "boxFlex",
  "boxFlexGroup",
  "boxOrdinalGroup",
  "columnCount",
  "columns",
  "flex",
  "flexGrow",
  "flexPositive",
  "flexShrink",
  "flexNegative",
  "flexOrder",
  "fontWeight",
  "gridArea",
  "gridColumn",
  "gridColumnEnd",
  "gridColumnSpan",
  "gridColumnStart",
  "gridRow",
  "gridRowEnd",
  "gridRowSpan",
  "gridRowStart",
  "lineClamp",
  "lineHeight",
  "opacity",
  "order",
  "orphans",
  "scale",
  "tabSize",
  "widows",
  "zIndex",
  "zoom",
  "fillOpacity",
  "floodOpacity",
  "stopOpacity",
  "strokeDasharray",
  "strokeDashoffset",
  "strokeMiterlimit",
  "strokeOpacity",
  "strokeWidth",
]);

function toCamel(property: string): string {
  return property.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
}

/** Whether a number for `property` (camelCase or kebab-case) is written without a unit. */
export function isUnitlessStyleProperty(property: string): boolean {
  if (property.startsWith("--")) return true;
  const camel = toCamel(property.replace(/^-(webkit|moz|ms)-/, ""));
  const unprefixed = camel.replace(/^(Webkit|Moz|ms)([A-Z])/, (_, _prefix: string, first: string) =>
    first.toLowerCase(),
  );
  return UNITLESS_PROPERTIES.has(unprefixed);
}

/** The CSS text for a numeric style value. */
export function numericStyleValue(property: string, value: number): string {
  return value !== 0 && Number.isFinite(value) && !isUnitlessStyleProperty(property)
    ? `${value}px`
    : String(value);
}
