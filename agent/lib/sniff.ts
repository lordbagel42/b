// The media type of common files from their first bytes, for platforms that hand over files as
// application/octet-stream with no extension (Photon on WhatsApp and RCS).
const SIGNATURES: [type: string, ext: string, test: (b: Uint8Array) => boolean][] = [
  ["image/png", "png", (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ["image/jpeg", "jpg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["image/gif", "gif", (b) => ascii(b, 0, 4) === "GIF8"],
  ["image/webp", "webp", (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP"],
  ["application/pdf", "pdf", (b) => ascii(b, 0, 5) === "%PDF-"],
  ["image/heic", "heic", (b) => ascii(b, 4, 8) === "ftyp" && /^(heic|heix|mif1|msf1)$/.test(ascii(b, 8, 12))],
  ["video/quicktime", "mov", (b) => ascii(b, 4, 8) === "ftyp" && ascii(b, 8, 10) === "qt"],
  ["video/mp4", "mp4", (b) => ascii(b, 4, 8) === "ftyp"],
  ["audio/ogg", "ogg", (b) => ascii(b, 0, 4) === "OggS"],
  ["audio/mpeg", "mp3", (b) => ascii(b, 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)],
];

function ascii(b: Uint8Array, start: number, end: number) {
  return String.fromCharCode(...b.subarray(start, end));
}

/** True when a declared type says nothing about the file. */
export function isVague(type: string | undefined) {
  return !type || type === "application/octet-stream" || type === "binary/octet-stream";
}

export function sniff(bytes: Uint8Array): { type: string; ext: string } | undefined {
  const found = SIGNATURES.find(([, , test]) => test(bytes));
  return found && { type: found[0], ext: found[1] };
}
