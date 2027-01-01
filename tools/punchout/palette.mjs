// Frozen NES 2C02 NTSC master palette for the Punch-Out port.
//
// Every extracted palette and every reference frame converts through this one
// 64-entry table so extraction, reference captures and Bssembler imports agree
// on RGB values. Index 0x0D/0x0E/0x0F (and the 0x1D-0x1F, 0x2D-0x2F, 0x3D-0x3F
// "blacker than black" slots) are represented as #000000 in this frozen table.
//
// Do not change these values without updating MD/game/PUNCHOUT_DATA_FORMAT.md
// and re-recording golden hashes.

export const NES_PALETTE_HEX = Object.freeze([
  '#666666', '#002a88', '#1412a7', '#3b00a4', '#5c007e', '#6e0040', '#6c0600', '#561d00',
  '#333500', '#0b4800', '#005200', '#004f08', '#00404d', '#000000', '#000000', '#000000',
  '#adadad', '#155fd9', '#4240ff', '#7527fe', '#a01acc', '#b71e7b', '#b53120', '#994e00',
  '#6b6d00', '#388700', '#0c9300', '#008f32', '#007c8d', '#000000', '#000000', '#000000',
  '#fffeff', '#64b0ff', '#9290ff', '#c676ff', '#f36aff', '#fe6ecc', '#fe8170', '#ea9e22',
  '#bcbe00', '#88d800', '#5ce430', '#45e082', '#48cdde', '#4f4f4f', '#000000', '#000000',
  '#fffeff', '#c0dfff', '#d3d2ff', '#e8c8ff', '#fbc2ff', '#fec4ea', '#feccc5', '#f7d8a5',
  '#e4e594', '#cfef96', '#bdf4ab', '#b3f3cc', '#b5ebf2', '#b8b8b8', '#000000', '#000000',
]);

/** Frozen palette as [r, g, b] triples, indexed 0..63. */
export const NES_PALETTE_RGB = Object.freeze(
  NES_PALETTE_HEX.map((hex) => Object.freeze([
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ])),
);

/** NES color index helper (wraps to 6 bits like the PPU palette RAM high bits ignored). */
export function normalizeNesColor(index) {
  return index & 0x3f;
}

/** Return { r, g, b, hex } for an NES master-palette index 0..63. */
export function nesColor(index) {
  const i = normalizeNesColor(index);
  const [r, g, b] = NES_PALETTE_RGB[i];
  return { index: i, r, g, b, hex: NES_PALETTE_HEX[i] };
}

/** Return CSS #rrggbb for an NES master-palette index 0..63. */
export function nesColorCss(index) {
  return NES_PALETTE_HEX[normalizeNesColor(index)];
}

/** Convert an NES master-palette index to a packed 0xRRGGBB integer. */
export function nesColorRgb24(index) {
  const [r, g, b] = NES_PALETTE_RGB[normalizeNesColor(index)];
  return ((r << 16) | (g << 8) | b) >>> 0;
}

/** Convert an index list into a palette array of {index,r,g,b,hex} records. */
export function describePalette(indices) {
  return indices.map((value) => nesColor(value));
}

/** Endianness-agnostic table checksum for manifest/provenance records. */
export function paletteTableHex() {
  return NES_PALETTE_HEX.join(',');
}

export default {
  NES_PALETTE_HEX,
  NES_PALETTE_RGB,
  normalizeNesColor,
  nesColor,
  nesColorCss,
  nesColorRgb24,
  describePalette,
  paletteTableHex,
};
