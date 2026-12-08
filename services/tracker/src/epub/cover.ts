import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FONT_LATO_B64, LOGO_PNG_B64, RESVG_WASM_B64 } from './assets.generated.ts';

/**
 * Generates the book cover: a dark-red AO3 header with the logo, a white band with the
 * title and author, and a dark-red foot (750×1100, the same layout as Calibre's AO3 covers).
 */

export const COVER_W = 750;
export const COVER_H = 1100;
const RED = '#990100';

let ready: Promise<void> | null = null;
let fontBuffers: Uint8Array[] | null = null;

const escapeXml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

/** Latin font is bundled; wider scripts (CJK, Cyrillic, …) come from the system's Noto fonts when present. */
function loadFonts(): Uint8Array[] {
  if (fontBuffers) return fontBuffers;
  const bufs: Uint8Array[] = [Buffer.from(FONT_LATO_B64, 'base64')];
  const dirs = (process.env.COVER_FONT_DIR ? [process.env.COVER_FONT_DIR] : ['/usr/share/fonts']);
  const wanted = [/NotoSansCJK.*Regular\.(ttc|otf)$/i, /NotoSans-Regular\.(ttf|otf)$/i, /NotoSansJP.*Regular\.(ttf|otf)$/i];
  const found = new Set<number>();
  const walk = (dir: string, depth = 0) => {
    if (depth > 5) return;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names) {
      const p = join(dir, n);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, depth + 1);
      else wanted.forEach((re, i) => {
        if (!found.has(i) && re.test(n)) { try { bufs.push(readFileSync(p)); found.add(i); } catch { /* skip unreadable font */ } }
      });
    }
  };
  for (const d of dirs) walk(d);
  return (fontBuffers = bufs);
}

function init(): Promise<void> {
  return (ready ??= initWasm(Buffer.from(RESVG_WASM_B64, 'base64')));
}

/** Rough advance width in em; good enough to wrap and shrink text without a font engine. */
export function textWidthEm(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c >= 0x2e80) w += 1;                 // CJK, kana, hangul, fullwidth
    else if (c === 32) w += 0.26;
    else if (/[A-Z]/.test(ch)) w += 0.64;
    else if (/[mwMW]/.test(ch)) w += 0.8;
    else if (/[il.,;:'!|]/.test(ch)) w += 0.27;
    else if (/[0-9]/.test(ch)) w += 0.58;
    else w += 0.52;
  }
  return w;
}

/** Wrap on spaces (or between any characters for very long words) so no line exceeds maxWidthPx. */
export function wrapText(text: string, sizePx: number, maxWidthPx: number): string[] {
  const fits = (s: string) => textWidthEm(s) * sizePx <= maxWidthPx;
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (fits(next)) { line = next; continue; }
    if (line) { lines.push(line); line = ''; }
    if (fits(word)) { line = word; continue; }
    for (const ch of word) {            // overlong word / CJK run without spaces
      if (fits(line + ch)) line += ch; else { lines.push(line); line = ch; }
    }
  }
  if (line) lines.push(line);
  return lines;
}

function ellipsize(text: string, sizePx: number, maxWidthPx: number): string {
  if (textWidthEm(text) * sizePx <= maxWidthPx) return text;
  let out = '';
  for (const ch of text) { if (textWidthEm(`${out}${ch}…`) * sizePx > maxWidthPx) break; out += ch; }
  return `${out}…`;
}

export function coverSvg(title: string, author: string): string {
  const maxW = 630;
  // Biggest title size (≤ 76px, like the reference cover) that fits in a few lines.
  let size = 76, lines = wrapText(title, size, maxW);
  // Title lines + gap + author must also fit between the header (y≈340) and the foot (y≈700).
  const tooTall = () => size * 0.75 + (lines.length - 1) * Math.round(size * 1.18) + Math.round(100 + size * 0.64) > 340;
  while ((lines.length > (size > 52 ? 4 : 6) || lines.some((l) => textWidthEm(l) * size > maxW) || tooTall()) && size > 30) {
    size -= 4;
    lines = wrapText(title, size, maxW);
  }
  if (lines.length > 6) lines = [...lines.slice(0, 5), ellipsize(lines.slice(5).join(' '), size, maxW)];
  const lead = Math.round(size * 1.18);
  let aSize = 52;
  while (textWidthEm(author) * aSize > maxW && aSize > 28) aSize -= 2;
  const authorText = ellipsize(author, aSize, maxW);

  // Centre title + author as one block in the white band (y 296…726); a single short title lands where the reference cover has it.
  const gap = Math.round(100 + size * 0.64);
  const blockH = (lines.length - 1) * lead + gap;
  let firstBase = 455 - blockH / 2 + size * 0.35;
  firstBase = Math.max(firstBase, 336 + size * 0.75);   // keep clear of the header band
  firstBase = Math.min(firstBase, 700 - blockH);        // and of the foot
  const titleSvg = lines.map((l, i) => `<text x="375" y="${(firstBase + i * lead).toFixed(1)}" font-size="${size}" text-anchor="middle" fill="#000">${escapeXml(l)}</text>`).join('');
  const authorSvg = `<text x="375" y="${(firstBase + (lines.length - 1) * lead + gap).toFixed(1)}" font-size="${aSize}" text-anchor="middle" fill="#000">${escapeXml(authorText)}</text>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${COVER_W}" height="${COVER_H}" viewBox="0 0 ${COVER_W} ${COVER_H}" font-family="Lato, Noto Sans, Noto Sans CJK JP, sans-serif">
<rect width="${COVER_W}" height="${COVER_H}" fill="#fff"/>
<rect y="0" width="${COVER_W}" height="288" fill="${RED}"/>
<rect y="292" width="${COVER_W}" height="4" fill="${RED}"/>
<rect y="726" width="${COVER_W}" height="4" fill="${RED}"/>
<rect y="734" width="${COVER_W}" height="${COVER_H - 734}" fill="${RED}"/>
<image x="285" y="65" width="180" height="160" xlink:href="data:image/png;base64,${LOGO_PNG_B64}"/>
${titleSvg}${authorSvg}
</svg>`;
}

/** Render the cover as a PNG. */
export async function renderCover(title: string, author: string): Promise<Uint8Array> {
  await init();
  const resvg = new Resvg(coverSvg(title, author), {
    fitTo: { mode: 'width', value: COVER_W },
    font: { fontBuffers: loadFonts(), defaultFontFamily: 'Lato', loadSystemFonts: false },
  });
  return resvg.render().asPng();
}
