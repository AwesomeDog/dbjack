// Renders the GitHub social preview card (Settings -> General -> Social preview).
//
//   node scripts/social-preview.mjs
//
// Writes docs/img/social-preview.svg (editable source) and .png (1280x640, the
// file you upload). Deterministic: no network, no timestamps, no randomness.
// The SVG references dark.svg in the same directory; the PNG is self-contained.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_SVG = resolve(ROOT, "docs/img/social-preview.svg");
const OUT_PNG = resolve(ROOT, "docs/img/social-preview.png");
const ICON = resolve(ROOT, "web/public/icon.svg");

// The mark is web/public/icon.svg inlined verbatim — single source of truth, so
// the card can never drift from the icon. Strip the outer <svg> wrapper and the
// comments; what is left is <defs> plus the shapes on the icon's own 256-unit
// grid. Its rounded tile is opaque and fills the grid, so there is no ink inset
// to compensate for.
const ICON_UNITS = 256;
const MARK_SVG = readFileSync(ICON, "utf8")
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/\n[ \t]*\n/g, "\n")
  .replace(/^[\s\S]*?<svg[^>]*>/, "")
  .replace(/<\/svg>\s*$/, "")
  .trim();

const W = 1280;
const H = 640;
const PAD = 88;

// Taken from web/public/icon.svg, not the landing page: the inlined mark must
// sit in the same purple / indigo / sky family as the card around it.
const C = {
  bg0: "#070713",
  bg1: "#0d0b1e",
  accentSoft: "#8b5cf6",
  accentCool: "#0ea5e9",
  text: "#f5f5f7",
  muted: "#a1a1a6",
  chip: "#171629",
  chipText: "#d2d2d7",
  card: "#0b0a18",
  cardLine: "#ffffff",
};

const MARK = { size: 92, gap: 24 };

const COPY = {
  title: "dbjack",
  lines: [
    "Every database. One tab.",
    "8 SQL and NoSQL engines in one Go binary.",
  ],
  chips: ["ONE BINARY", "8 ENGINES", "SQL · NOSQL · WEB UI"],
  url: "github.com/AwesomeDog/dbjack",
};

// The right half is a crop of the real web GUI, docs/img/dark.svg (1440x900).
// It is referenced as an <image>, not inlined: dark.svg carries a global
// <style> block that would restyle every <text> on this card. A relative href
// works because the generated SVG also lives in docs/img/.
// The crop is 620 units tall; its width is derived from the card's ratio so the
// screenshot is never stretched. It stays inside the screenshot's window
// (28,28 .. 1412,872), so no transparent edge shows.
const CARD = { w: 544, h: 344, r: 14 };
CARD.x = W - PAD - CARD.w;
CARD.y = (H - CARD.h) / 2;

const SHOT = "dark.svg";
const SHOT_UNITS = { w: 1440, h: 900 };
const CROP = { x: 32, y: 175, h: 620 };
CROP.w = (CARD.w / CARD.h) * CROP.h;

const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// --- text block -------------------------------------------------------------
// Left column is flush with the card: same top edge, same bottom edge, and the
// gaps between the four groups (mark+title / tagline / chips / url) are equal.
const LEFT_TOP = CARD.y;
const LEFT_BOTTOM = CARD.y + CARD.h;
const GAP = 52;

const markX = PAD;
const markY = LEFT_TOP;
const markInkBottom = markY + MARK.size;
const titleX = markX + MARK.size + MARK.gap;
const titleBaseline = markY + MARK.size / 2 + 24; // 24 = half the cap height of 68px text

const lineY = [markInkBottom + GAP + 17, markInkBottom + GAP + 49];
const chipY = lineY[1] + 6 + GAP;
const chipH = 36;
const urlY = LEFT_BOTTOM - 5;
const CHIP_PX = 9.4; // approx advance width for 14px uppercase Helvetica + letter-spacing

const chips = COPY.chips.map((label) => ({ label, w: label.length * CHIP_PX + 34 }));

// --- screenshot crop --------------------------------------------------------
// Map the crop rectangle onto the card, then let the clip path discard the rest.
const shotScale = CARD.w / CROP.w;
const shotW = SHOT_UNITS.w * shotScale;
const shotH = SHOT_UNITS.h * shotScale;
const shotX = CARD.x - CROP.x * shotScale;
const shotY = CARD.y - CROP.y * shotScale;

// --- the card ---------------------------------------------------------------
// ids are sp-* so they cannot collide with the g-* ids inside the inlined icon.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="dbjack — Every database. One tab.">
  <defs>
    <clipPath id="sp-shot-clip">
      <rect x="${CARD.x}" y="${CARD.y}" width="${CARD.w}" height="${CARD.h}" rx="${CARD.r}"/>
    </clipPath>
    <linearGradient id="sp-bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${C.bg0}"/>
      <stop offset="1" stop-color="${C.bg1}"/>
    </linearGradient>
    <radialGradient id="sp-glowA">
      <stop offset="0" stop-color="${C.accentSoft}" stop-opacity="0.42"/>
      <stop offset="1" stop-color="${C.accentSoft}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="sp-glowB">
      <stop offset="0" stop-color="${C.accentCool}" stop-opacity="0.16"/>
      <stop offset="1" stop-color="${C.accentCool}" stop-opacity="0"/>
    </radialGradient>
    <filter id="sp-shadow" x="-20%" y="-20%" width="140%" height="150%">
      <feDropShadow dx="0" dy="18" stdDeviation="24" flood-color="#000000" flood-opacity="0.55"/>
    </filter>
  </defs>

  <rect width="${W}" height="${H}" fill="url(#sp-bg)"/>
  <ellipse cx="1150" cy="70" rx="430" ry="300" fill="url(#sp-glowA)"/>
  <ellipse cx="120" cy="620" rx="360" ry="260" fill="url(#sp-glowB)"/>

  <!-- mark: web/public/icon.svg (256-unit grid, scaled) -->
  <g transform="translate(${markX} ${markY}) scale(${MARK.size / ICON_UNITS})">
${MARK_SVG.replace(/^/gm, "    ")}
  </g>

  <text x="${titleX}" y="${titleBaseline}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="68" font-weight="700" fill="${C.text}" letter-spacing="-1">${esc(COPY.title)}</text>
${COPY.lines
  .map(
    (l, i) =>
      `  <text x="${PAD}" y="${lineY[i]}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="23" fill="${C.muted}">${esc(l)}</text>`
  )
  .join("\n")}
${chips
  .map((c, i) => {
    const x = PAD + chips.slice(0, i).reduce((a, b) => a + b.w + 10, 0);
    return `  <g><rect x="${x}" y="${chipY}" width="${c.w}" height="${chipH}" rx="${chipH / 2}" fill="${C.chip}" stroke="${C.cardLine}" stroke-opacity="0.10"/><text x="${x + c.w / 2}" y="${chipY + chipH / 2 + 5}" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="14" letter-spacing="1.1" fill="${C.chipText}">${esc(c.label)}</text></g>`;
  })
  .join("\n")}
  <text x="${PAD}" y="${urlY}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="19" letter-spacing="0.4" fill="${C.chipText}">${esc(COPY.url)}</text>

  <!-- web GUI: a crop of docs/img/dark.svg -->
  <g filter="url(#sp-shadow)">
    <rect x="${CARD.x}" y="${CARD.y}" width="${CARD.w}" height="${CARD.h}" rx="${CARD.r}" fill="${C.card}"/>
  </g>
  <g clip-path="url(#sp-shot-clip)">
    <image x="${shotX}" y="${shotY}" width="${shotW}" height="${shotH}" xlink:href="${SHOT}"/>
  </g>
  <rect x="${CARD.x}" y="${CARD.y}" width="${CARD.w}" height="${CARD.h}" rx="${CARD.r}" fill="none" stroke="${C.cardLine}" stroke-opacity="0.14"/>
</svg>
`;

mkdirSync(dirname(OUT_SVG), { recursive: true });
writeFileSync(OUT_SVG, svg);

// Rasterise: librsvg first — ImageMagick's MSVG drops gradients, shadows and
// embedded images, and does not resolve the external SVG reference.
const renderers = [
  ["rsvg-convert", ["-w", String(W), "-h", String(H), "-o", OUT_PNG, OUT_SVG]],
  ["magick", ["-background", "none", OUT_SVG, "-resize", `${W}x${H}!`, OUT_PNG]],
  ["convert", ["-background", "none", OUT_SVG, "-resize", `${W}x${H}!`, OUT_PNG]],
];
let rendered = false;
for (const [bin, args] of renderers) {
  try {
    execFileSync(bin, args, { stdio: "pipe" });
    rendered = true;
    break;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}
if (!rendered) throw new Error("no SVG renderer found (need rsvg-convert, magick or convert)");

console.log(`svg  ${OUT_SVG}`);
console.log(`png  ${OUT_PNG}  ${(statSync(OUT_PNG).size / 1024).toFixed(0)} KB`);
