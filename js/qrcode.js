/**
 * @fileoverview Pure Zero-Dependency QR Code (ISO/IEC 18004) SVG Generator
 * and Bech32 (BIP-173 / LUD-01 LNURL) Encoder for Bitcoin Lightning Donations.
 *
 * Zero DOM globals required for core math; zero external network requests (preserving
 * complete visitor privacy). Supports QR Versions 1-10 at Error Correction Level M (15%).
 */

// ============================================================================
// 1. BIP-173 BECH32 & LUD-01 LNURL ENCODER
// ============================================================================

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values) {
  let chk = 1;
  for (let i = 0; i < values.length; i++) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ values[i];
    for (let j = 0; j < 5; j++) {
      if ((top >>> j) & 1) chk ^= BECH32_GEN[j];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp) {
  const ret = [];
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >>> 5);
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
  return ret;
}

function convertBits(data, fromBits, toBits, pad = true) {
  let acc = 0;
  let bits = 0;
  const ret = [];
  const maxv = (1 << toBits) - 1;
  for (let i = 0; i < data.length; i++) {
    const value = data[i];
    if (value < 0 || value >>> fromBits !== 0) {
      throw new Error('Invalid byte value in convertBits');
    }
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    throw new Error('Invalid zero padding in convertBits');
  }
  return ret;
}

/**
 * Encodes an HTTPS URL into an uppercase LUD-01 `LNURL1...` Bech32 string.
 * @param {string} url
 * @returns {string} Uppercase LNURL1... string
 */
export function encodeLnurl(url) {
  const bytes = new TextEncoder().encode(url);
  const words = convertBits(bytes, 8, 5, true);
  const hrp = 'lnurl';
  const values = bech32HrpExpand(hrp).concat(words, [0, 0, 0, 0, 0, 0]);
  const polymod = bech32Polymod(values) ^ 1;
  const checksum = [];
  for (let p = 0; p < 6; p++) {
    checksum.push((polymod >>> (5 * (5 - p))) & 31);
  }
  const combined = words.concat(checksum);
  let out = `${hrp}1`;
  for (let i = 0; i < combined.length; i++) {
    out += BECH32_CHARSET[combined[i]];
  }
  return out.toUpperCase();
}

/**
 * Decodes a Bech32 LNURL string back to its underlying UTF-8 URL (used for verification).
 * @param {string} lnurl
 * @returns {string}
 */
export function decodeLnurl(lnurl) {
  const lower = lnurl.trim().toLowerCase().replace(/^lightning:/, '');
  const pos = lower.lastIndexOf('1');
  if (pos < 1 || pos + 7 > lower.length) {
    throw new Error('Invalid Bech32 LNURL separator');
  }
  const hrp = lower.slice(0, pos);
  const data = [];
  for (let i = pos + 1; i < lower.length; i++) {
    const idx = BECH32_CHARSET.indexOf(lower[i]);
    if (idx === -1) throw new Error('Invalid Bech32 character');
    data.push(idx);
  }
  if (bech32Polymod(bech32HrpExpand(hrp).concat(data)) !== 1) {
    throw new Error('Invalid Bech32 checksum');
  }
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * Converts a LUD-16 Lightning Address (`user@domain`) into its LUD-01 `LNURL1...` string.
 * @param {string} lightningAddress
 * @returns {string}
 */
export function lightningAddressToLnurl(lightningAddress) {
  const clean = lightningAddress.trim().replace(/^lightning:/i, '');
  const parts = clean.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid Lightning Address: ${lightningAddress}`);
  }
  const [username, domain] = parts;
  const endpoint = `https://${domain}/.well-known/lnurlp/${username}`;
  return encodeLnurl(endpoint);
}

// ============================================================================
// 2. ISO/IEC 18004 QR CODE GENERATOR (VERSIONS 1-10, ECC LEVEL M = 15%)
// ============================================================================

const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

// ISO/IEC 18004 Table 9 — Error Correction Level M (15% recovery) for Versions 1..10:
// [ecCodewordsPerBlock, g1Blocks, g1DataCodewords, g2Blocks, g2DataCodewords]
const VERSION_TABLE_M = [
  null,
  [10, 1, 16, 0, 0],   // V1:  26 total, 16 data
  [16, 1, 28, 0, 0],   // V2:  44 total, 28 data
  [26, 1, 44, 0, 0],   // V3:  70 total, 44 data
  [18, 2, 32, 0, 0],   // V4: 100 total, 64 data
  [24, 2, 43, 0, 0],   // V5: 134 total, 86 data
  [16, 4, 27, 0, 0],   // V6: 172 total, 108 data
  [18, 4, 31, 0, 0],   // V7: 196 total, 124 data
  [22, 2, 38, 2, 39],  // V8: 242 total, 154 data
  [22, 3, 36, 2, 37],  // V9: 292 total, 182 data
  [26, 4, 43, 1, 44],  // V10: 346 total, 216 data
];

const ALIGNMENT_COORDS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// GF(256) log/exp tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeReedSolomonRemainder(data, ecLen) {
  const gen = buildGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function isAlphanumericPayload(text) {
  for (let i = 0; i < text.length; i++) {
    if (ALPHANUMERIC_CHARS.indexOf(text[i]) === -1) return false;
  }
  return text.length > 0;
}

function appendBits(bitArr, val, len) {
  for (let i = len - 1; i >= 0; i--) {
    bitArr.push((val >>> i) & 1);
  }
}

function encodeDataCodewords(text) {
  const alpha = isAlphanumericPayload(text);
  const utf8Bytes = alpha ? null : new TextEncoder().encode(text);

  for (let version = 1; version <= 10; version++) {
    const [, g1B, g1D, g2B, g2D] = VERSION_TABLE_M[version];
    const dataCapacityBytes = g1B * g1D + g2B * g2D;
    const capacityBits = dataCapacityBytes * 8;

    const countBits = alpha ? (version < 10 ? 9 : 11) : version < 10 ? 8 : 16;
    const payloadBits = alpha
      ? Math.floor(text.length / 2) * 11 + (text.length % 2) * 6
      : utf8Bytes.length * 8;

    if (4 + countBits + payloadBits <= capacityBits) {
      const bits = [];
      if (alpha) {
        appendBits(bits, 0b0010, 4);
        appendBits(bits, text.length, countBits);
        for (let i = 0; i < text.length; i += 2) {
          if (i + 1 < text.length) {
            const v =
              ALPHANUMERIC_CHARS.indexOf(text[i]) * 45 +
              ALPHANUMERIC_CHARS.indexOf(text[i + 1]);
            appendBits(bits, v, 11);
          } else {
            appendBits(bits, ALPHANUMERIC_CHARS.indexOf(text[i]), 6);
          }
        }
      } else {
        appendBits(bits, 0b0100, 4);
        appendBits(bits, utf8Bytes.length, countBits);
        for (let i = 0; i < utf8Bytes.length; i++) {
          appendBits(bits, utf8Bytes[i], 8);
        }
      }

      // Terminator (up to 4 zero bits) + byte boundary alignment + 0xEC/0x11 pad bytes
      appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
      if (bits.length % 8 !== 0) {
        appendBits(bits, 0, 8 - (bits.length % 8));
      }

      const dataBytes = new Uint8Array(dataCapacityBytes);
      const byteLen = bits.length >>> 3;
      for (let i = 0; i < byteLen; i++) {
        let b = 0;
        for (let bit = 0; bit < 8; bit++) {
          b = (b << 1) | bits[i * 8 + bit];
        }
        dataBytes[i] = b;
      }
      for (let i = byteLen, padIdx = 0; i < dataCapacityBytes; i++, padIdx++) {
        dataBytes[i] = padIdx % 2 === 0 ? 0xec : 0x11;
      }

      return { version, dataBytes };
    }
  }

  throw new Error('Payload excede capacidade suportada (QR V10-M)');
}

function interleaveCodewords(version, dataBytes) {
  const [ecLen, g1B, g1D, g2B, g2D] = VERSION_TABLE_M[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1B; i++) {
    const block = dataBytes.subarray(offset, offset + g1D);
    offset += g1D;
    dataBlocks.push(block);
    ecBlocks.push(computeReedSolomonRemainder(block, ecLen));
  }
  for (let i = 0; i < g2B; i++) {
    const block = dataBytes.subarray(offset, offset + g2D);
    offset += g2D;
    dataBlocks.push(block);
    ecBlocks.push(computeReedSolomonRemainder(block, ecLen));
  }

  const maxDataLen = Math.max(g1D, g2D);
  const result = [];
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (col < dataBlocks[b].length) result.push(dataBlocks[b][col]);
    }
  }
  for (let col = 0; col < ecLen; col++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      result.push(ecBlocks[b][col]);
    }
  }
  return new Uint8Array(result);
}

function placeFunctionPatterns(version) {
  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  function setFuncModule(r, c, dark) {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  }

  function drawFinder(topR, leftC) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const isBorder =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFuncModule(topR + dr, leftC + dc, isBorder);
      }
    }
  }

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFuncModule(6, i, dark);
    setFuncModule(i, 6, dark);
  }

  // Alignment patterns
  const coords = ALIGNMENT_COORDS[version];
  for (let i = 0; i < coords.length; i++) {
    for (let j = 0; j < coords.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === coords.length - 1) ||
        (i === coords.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = coords[i];
      const cc = coords[j];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFuncModule(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Dark module + Format reserve slots
  setFuncModule(4 * version + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
  }
  for (let i = 0; i < 7; i++) {
    isFunc[size - 1 - i][8] = 1;
  }

  // Version information blocks (V >= 7, Golay BCH (18,6) generator 0x1f25)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFuncModule(a, b, dark);
      setFuncModule(b, a, dark);
    }
  }

  return { size, modules, isFunc };
}

function drawFormatBits(modules, size, maskPattern) {
  // ECC Level M indicator = 0b00
  const data = (0b00 << 3) | maskPattern;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  const bit = (i) => (bits >>> i) & 1;

  // Copy 1: Top-left around finder
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let idx = 0; idx < 8; idx++) {
    modules[8][tlCols[idx]] = bit(14 - idx);
  }
  const tlRows = [7, 5, 4, 3, 2, 1, 0];
  for (let idx = 0; idx < 7; idx++) {
    modules[tlRows[idx]][8] = bit(6 - idx);
  }

  // Copy 2: Bottom-left vertical + Top-right horizontal
  for (let idx = 0; idx < 7; idx++) {
    modules[size - 1 - idx][8] = bit(14 - idx);
  }
  for (let idx = 0; idx < 8; idx++) {
    modules[8][size - 8 + idx] = bit(7 - idx);
  }
}

function maskPredicate(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function computeMaskPenalty(modules, size) {
  let penalty = 0;

  // Rule 1: Runs of >= 5 identical modules in rows & cols
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r][c];
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of identical color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (
        v === modules[r][c + 1] &&
        v === modules[r + 1][c] &&
        v === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4: Dark/light balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) darkCount += modules[r][c];
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  if (k > 0) penalty += k * 10;

  return penalty;
}

/**
 * Generates a complete QR Code matrix for `text`.
 * @param {string} text
 * @returns {{version: number, size: number, mask: number, modules: Uint8Array[]}}
 */
export function generateQrMatrix(text) {
  const { version, dataBytes } = encodeDataCodewords(text);
  const codewords = interleaveCodewords(version, dataBytes);
  const { size, modules: baseModules, isFunc } = placeFunctionPatterns(version);

  // Place codeword bits in upward/downward 2-column zigzag right-to-left
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          let dark = 0;
          if (bitIdx < totalBits) {
            dark = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          baseModules[r][c] = dark;
        }
      }
    }
  }

  // Evaluate all 8 mask patterns and choose lowest penalty
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestMatrix = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row) => new Uint8Array(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskPredicate(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(candidate, size, mask);
    const p = computeMaskPenalty(candidate, size);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  return { version, size, mask: bestMask, modules: bestMatrix };
}

/**
 * Renders a QR Code for `text` as a crisp, scalable SVG string with a 4-module quiet zone.
 * @param {string} text
 * @param {{margin?: number, darkColor?: string, lightColor?: string, ariaLabel?: string}} [opts]
 * @returns {string}
 */
export function renderQrSvg(text, opts = {}) {
  const margin = opts.margin ?? 4;
  const darkColor = opts.darkColor || '#121316';
  const lightColor = opts.lightColor || '#ffffff';
  const ariaLabel = opts.ariaLabel || `QR Code para ${text}`;

  const { size, modules } = generateQrMatrix(text);
  const viewSize = size + margin * 2;

  const pathParts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        pathParts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  const safeAria = ariaLabel.replace(/"/g, '&quot;');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" ` +
    `shape-rendering="crispEdges" role="img" aria-label="${safeAria}">` +
    `<rect width="100%" height="100%" fill="${lightColor}"/>` +
    `<path d="${pathParts.join('')}" fill="${darkColor}"/>` +
    `</svg>`
  );
}
