/**
 * What her face can do, as numbers in metres. An expression says only what differs from the face at rest.
 *
 * eyes: `close` brings the upper lid down to where lids meet (0 to 1), `raise` the lower one up to there; `lift` bows the
 * lower lid up, as a smile does; `slant` raises the outer end of the upper lid; `wide` opens the eye further.
 * mouth: half its width `w`, how far the corners lie above the middle `c`, how far the upper and the lower lip part from
 * the middle `up` and `lo`, how round the opening is, how far the lips come forward `out`, and how much of the teeth shows.
 * brows: how far the inner end, the middle and the outer end rise, and how far the inner ends come together.
 */
export const REST = {
  eyes: { close: 0, raise: 0, lift: 0, slant: 0, wide: 0 },
  mouth: { w: 0.0195, c: 0.0052, up: 0.0005, lo: 0.0006, round: 2, out: 0, y: 0, teeth: -0.002 },
  brows: { inner: 0, middle: 0, outer: 0, together: 0 },
  cheeks: 0,
  jaw: 0,
};
const SHUT = { close: 1, raise: 1, lift: 0, slant: 0, wide: 0 };

export const EXPRESSIONS = {
  happy: {
    eyes: { close: 0.16, raise: 0, lift: 0.013 }, cheeks: 1, jaw: 0.004, brows: { inner: 0.003, middle: 0.0045, outer: 0.002 },
    mouth: { w: 0.0265, c: 0.0095, up: 0.0022, lo: 0.014, round: 2.6, teeth: 0.0042, y: 0.0005 },
  },
  angry: {
    eyes: { close: 0.2, raise: 0.12, slant: 0.0062 }, brows: { inner: -0.0105, middle: -0.0055, outer: 0.0035, together: 0.005 },
    mouth: { w: 0.0135, c: -0.0055, up: 0.0006, lo: 0.0008, y: 0.002 },
  },
  sad: {
    eyes: { close: 0.24, raise: 0.05, slant: -0.0052 }, brows: { inner: 0.0095, middle: 0.001, outer: -0.0055, together: 0.0035 },
    mouth: { w: 0.0125, c: -0.0062, up: 0.0006, lo: 0.0008, y: 0.0005 },
  },
  relaxed: {
    eyes: { close: 0.36, lift: 0.003 }, brows: { inner: 0.005, middle: 0.003, outer: -0.001 }, cheeks: 0.35,
    mouth: { w: 0.0215, c: 0.0085 },
  },
  surprised: {
    eyes: { wide: 0.0042 }, brows: { inner: 0.0095, middle: 0.0125, outer: 0.0085 }, jaw: 0.006,
    mouth: { w: 0.0085, c: 0, up: 0.0062, lo: 0.0095, round: 2, out: 0.002 },
  },
  aa: { mouth: { w: 0.0175, c: 0.002, up: 0.0045, lo: 0.0145, round: 2.3, teeth: 0.0022 }, jaw: 0.009 },
  ih: { mouth: { w: 0.019, c: 0.0032, up: 0.0025, lo: 0.0055, round: 2.6, teeth: 0.0036 }, jaw: 0.003 },
  ou: { mouth: { w: 0.0068, c: 0, up: 0.0032, lo: 0.0042, round: 2, out: 0.0045 }, jaw: 0.002 },
  ee: { mouth: { w: 0.0225, c: 0.0048, up: 0.0026, lo: 0.0038, round: 3, teeth: 0.0044 }, jaw: 0.001 },
  oh: { mouth: { w: 0.0112, c: 0, up: 0.0055, lo: 0.0095, round: 2, out: 0.0035, teeth: -0.001 }, jaw: 0.006 },
  blinkLeft: { left: SHUT },
  blinkRight: { right: SHUT },
};

/** The whole face during an expression. */
export function faceFor({ eyes, left = eyes, right = eyes, mouth, brows, cheeks = REST.cheeks, jaw = REST.jaw } = {}) {
  return {
    left: { ...REST.eyes, ...left }, right: { ...REST.eyes, ...right }, mouth: { ...REST.mouth, ...mouth }, brows: { ...REST.brows, ...brows }, cheeks, jaw,
  };
}
