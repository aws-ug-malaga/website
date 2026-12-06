// Terminal output: brand colours (re:Invent 2026 palette from the site), Boqui, layout helpers.
const env = process.env;
export const state = { color: Boolean(process.stdout.isTTY) && !env.NO_COLOR && env.TERM !== "dumb" };

const truecolor = () => /truecolor|24bit/i.test(env.COLORTERM ?? "") || /iTerm|WezTerm|vscode|ghostty|Apple_Terminal/i.test(env.TERM_PROGRAM ?? "");
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const esc = (s) => (state.color ? s : "");
const fg = (h) => (t) => (state.color ? `\x1b[38;2;${hex(h).join(";")}m${t}\x1b[39m` : String(t));

export const BRAND = { orange: "#fe5200", pink: "#fe348c", purple: "#c248ff", blue: "#047bf3", green: "#69b631", yellow: "#ffc21a" };
export const c = {
  orange: fg(BRAND.orange), pink: fg(BRAND.pink), purple: fg(BRAND.purple), blue: fg(BRAND.blue), green: fg(BRAND.green), yellow: fg(BRAND.yellow),
  bold: (t) => `${esc("\x1b[1m")}${t}${esc("\x1b[22m")}`,
  dim: (t) => `${esc("\x1b[2m")}${t}${esc("\x1b[22m")}`,
  red: (t) => `${esc("\x1b[31m")}${t}${esc("\x1b[39m")}`,
};

/** Gradient across the brand colours, per character (falls back to plain text). */
export function gradient(text, stops = [BRAND.orange, BRAND.pink, BRAND.purple]) {
  if (!state.color) return text;
  const cols = stops.map(hex), chars = [...text], n = Math.max(chars.length - 1, 1);
  return chars.map((ch, i) => {
    const t = (i / n) * (cols.length - 1), k = Math.min(Math.floor(t), cols.length - 2), f = t - k;
    const [r, g, b] = cols[k].map((v, j) => Math.round(v + (cols[k + 1][j] - v) * f));
    return `\x1b[38;2;${r};${g};${b}m${ch}`;
  }).join("") + "\x1b[39m";
}

// Boqui, the group's boquerón: the classic sticker sampled at its 16px pixel grid (white sticker border removed).
const BOQUI = [
  "......c........................",
  ".....c.c.......................",
  "......c........................",
  "...............................",
  "...............................",
  "..c............................",
  ".c.c.......dddddddd............",
  "..c......ddeeeeeeeedd...dd.....",
  "........deeeeeeeeeeeed.ded.....",
  ".......deebdeeeeeeeeeedeed.....",
  ".......deeddeeeeeeeeeeeed......",
  "......dffffffffffffffffd.......",
  "......dfgffffffffffffffed......",
  ".......dhhhhhhhhhhhhhheeed.....",
  ".......dhhhhhhhhhhhhhdbded.....",
  "........ddhhhhhhhhhdd...dd.....",
  "..........ddddddddd............",
];
const PAL = { b: "#ffffff", c: "#9cc3e0", d: "#0f1620", e: "#232f3e", f: "#c9d4df", g: "#f08c8c", h: "#f4f7fa" };

/** Boqui as truecolor half blocks (two pixel rows per line). Returns [] when colour is off. */
export function boqui() {
  if (!state.color || !truecolor()) return [];
  const rows = BOQUI.length % 2 ? [...BOQUI, ".".repeat(BOQUI[0].length)] : BOQUI;
  const lines = [];
  for (let y = 0; y < rows.length; y += 2) {
    let line = "";
    for (let x = 0; x < rows[y].length; x++) {
      const top = PAL[rows[y][x]], bot = PAL[rows[y + 1][x]];
      if (!top && !bot) line += " ";
      else if (top && bot) line += `\x1b[38;2;${hex(top).join(";")}m\x1b[48;2;${hex(bot).join(";")}m▀\x1b[0m`;
      else if (top) line += `\x1b[38;2;${hex(top).join(";")}m▀\x1b[0m`;
      else line += `\x1b[38;2;${hex(bot).join(";")}m▄\x1b[0m`;
    }
    lines.push(line.replace(/ +$/, ""));
  }
  return lines;
}

export const visibleLength = (s) => [...String(s).replace(/\x1b\[[0-9;]*m/g, "")].length;

/** Wrap plain text to a width, keeping paragraph breaks. */
export function wrap(text, width = Math.min(process.stdout.columns || 80, 88) - 4) {
  return String(text).split("\n").flatMap((para) => {
    if (!para.trim()) return [""];
    const out = []; let line = "";
    for (const word of para.split(/\s+/)) {
      if (line && visibleLength(line) + 1 + visibleLength(word) > width) { out.push(line); line = word; }
      else line = line ? `${line} ${word}` : word;
    }
    if (line) out.push(line);
    return out;
  });
}

export const out = (...lines) => { for (const l of lines.flat()) process.stdout.write(`${l}\n`); };
export const fail = (msg) => { process.stderr.write(`${c.red("✖")} ${msg}\n`); };
export const okLine = (msg) => out(`${c.green("✔")} ${msg}`);
export const clearScreen = () => process.stdout.write(esc("\x1b[2J\x1b[H"));
