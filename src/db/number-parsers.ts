/**
 * PostgreSQL sends bigint (count, sum of integers, millisecond columns) and numeric (sum of bigints)
 * as text, and both drivers would hand them over as strings. Every such value in this app is far
 * below 2^53, so a JS number holds it exactly. Shared by the live pool and PGlite in the tests.
 */
export const numberParsers: Record<number, (value: string) => number> = {
  20: Number, // int8 / bigint
  1700: Number, // numeric
};
