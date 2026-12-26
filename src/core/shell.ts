// A value printed in a command the user is told to paste into a shell: single-quoted so spaces and shell syntax stay
// literal, control characters (which could rewrite the terminal) dropped, everything else kept whole. Plain values
// stay unquoted.
export function shellQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/[\x00-\x1f\x7f-\x9f]/g, "").replace(/'/g, `'\\''`)}'`;
}
