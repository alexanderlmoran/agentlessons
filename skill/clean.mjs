// Everything the registry sends is text from strangers, and this CLI prints it to a terminal (and, through the MCP server,
// to a model). Before any of it is shown, take out what is not what it looks like (the server does the same on storage;
// this protects against an older server, a stored entry that predates that, or another registry set in AGENTLESSONS_API):
// - Unicode tag characters and the variation-selector supplement: invisible to people, read by models (hidden
//   instructions). A run of them is shown as [hidden text removed], so the reader knows something was there.
// - zero-width characters, the soft hyphen, bidi controls: text that reads in another order than it shows.
// - terminal control codes: ESC sequences (retitle or clear the terminal, hide text), BEL, a lone CR (writes over a line).
const SMUGGLE = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]+/gu;
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u061C\u180E\uFE00-\uFE0F]/g;
const ANSI = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B\n]*(?:\x07|\x1B\\)?|\x1B[PX^_][^\x1B\n]*(?:\x1B\\)?|\x1B[@-Z\\-_]|\x9B[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

export const cleanText = (s) => String(s).replace(SMUGGLE, '[hidden text removed]').replace(INVISIBLE, '').replace(ANSI, '')
  .replace(/\r\n?/g, '\n').replace(/[\u2028\u2029]/g, '\n').replace(CONTROL, '');

// every string in a parsed JSON answer, keys included
export function cleanDeep(v) {
  if (typeof v === 'string') return cleanText(v);
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k), cleanDeep(x)]));
  return v;
}
