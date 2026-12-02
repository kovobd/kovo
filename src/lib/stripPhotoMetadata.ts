// Removes what a camera hides inside a photo (phone model, time, GPS place)
// without touching the picture itself. Uploaded originals are public.
// Kept: rotation and colour profile, which change how the photo looks.

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

/** The rotation (1-8) stored in an Exif block starting at its TIFF header. */
function orientationOf(b: Uint8Array, tiff: number, end: number): number {
  const le = ascii(b, tiff, 2) === "II";
  const u16 = (o: number) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const u32 = (o: number) => (le ? u16(o) + u16(o + 2) * 65536 : u16(o) * 65536 + u16(o + 2));
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return 1;
  for (let i = 0, n = u16(ifd); i < n && ifd + 2 + i * 12 + 12 <= end; i++) {
    const e = ifd + 2 + i * 12;
    if (u16(e) === 0x0112) return u16(e + 8);
  }
  return 1;
}

const orientationTiff = (o: number) => [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0];

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function stripJpeg(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let orientation = 1;
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1];
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xda) {
      if (orientation > 1 && orientation <= 8) {
        const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...orientationTiff(orientation)];
        parts.splice(1, 0, new Uint8Array([0xff, 0xe1, 0, body.length + 2, ...body]));
      }
      // The picture, up to its end marker: phones append extra images after it.
      let end = at + 2;
      while (end + 1 < b.length && !(b[end] === 0xff && b[end + 1] === 0xd9)) end++;
      if (end + 1 >= b.length) return null;
      parts.push(b.subarray(at, end + 2));
      return concat(parts);
    }
    const len = (b[at + 2] << 8) | b[at + 3];
    const end = at + 2 + len;
    if (len < 2 || end > b.length) return null;
    const isExif = marker === 0xe1 && ascii(b, at + 4, 6) === "Exif\0\0";
    if (isExif) orientation = orientationOf(b, at + 10, end);
    const isAppOrComment = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    const keep = !isAppOrComment
      || marker === 0xee // Adobe colour transform
      || (marker === 0xe2 && ascii(b, at + 4, 11) === "ICC_PROFILE");
    if (keep) parts.push(b.subarray(at, end));
    at = end;
  }
  return null;
}

export function stripPng(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (ascii(b, 1, 3) !== "PNG") return null;
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = 8; at + 12 <= b.length; ) {
    const end = at + 12 + view.getUint32(at);
    const type = ascii(b, at + 4, 4);
    if (end > b.length) return null;
    if (!["eXIf", "tEXt", "iTXt", "zTXt", "tIME"].includes(type)) parts.push(b.subarray(at, end));
    if (type === "IEND") return concat(parts);
    at = end;
  }
  return null;
}

export function stripWebp(b: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 4) !== "WEBP") return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const parts: Uint8Array[] = [b.slice(0, 12)];
  for (let at = 12; at + 8 <= b.length; ) {
    const size = view.getUint32(at + 4, true);
    const end = at + 8 + size + (size % 2);
    const type = ascii(b, at, 4);
    if (at + 8 + size > b.length) return null;
    if (type === "EXIF" || type === "XMP ") { at = end; continue; }
    const chunk = b.slice(at, Math.min(end, b.length));
    if (type === "VP8X") chunk[8] &= ~0x0c; // no Exif, no XMP
    parts.push(chunk);
    at = end;
  }
  const out = concat(parts);
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  return out;
}

/** The same photo without hidden details; as given if its format is not handled. */
export async function stripPhotoMetadata(blob: Blob, mime: string): Promise<Blob> {
  const strip = { "image/jpeg": stripJpeg, "image/jpg": stripJpeg, "image/png": stripPng, "image/webp": stripWebp }[mime];
  if (!strip) return blob;
  const clean = strip(new Uint8Array(await blob.arrayBuffer()));
  return clean ? new Blob([clean], { type: blob.type || mime }) : blob;
}
