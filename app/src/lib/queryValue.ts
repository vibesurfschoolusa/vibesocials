/**
 * Next passes a repeated query key (?error=a&error=b) as an array, so a page
 * that reads a value as a string would call string methods on an array and
 * crash. Pages read each value through this: a string as is, an array's first,
 * otherwise null.
 */
export function firstQueryValue(value: string | string[] | undefined): string | null {
  return (Array.isArray(value) ? value[0] : value) ?? null;
}
