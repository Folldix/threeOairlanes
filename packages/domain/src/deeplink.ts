import type { CaseCreate } from "@aero-tunnel/api-client/types";
import { parseCaseCreate } from "./caseGuard";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** UTF-8 без TextEncoder (domain не залежить від DOM-типів). */
export function utf8Encode(s: string): Uint8Array {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; ) {
    const c = b[i]!;
    const n = c < 0x80 ? 0 : c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
    let cp = n === 0 ? c : c & (0x3f >> n);
    for (let k = 1; k <= n; k++) cp = (cp << 6) | ((b[i + k] ?? 0) & 63);
    s += String.fromCodePoint(cp);
    i += n + 1;
  }
  return s;
}

/** base64url без `btoa` (domain не залежить від браузерних API). */
export function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64[b0 >> 2]!;
    out += B64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)]!;
    if (b1 !== undefined) out += B64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)]!;
    if (b2 !== undefined) out += B64[b2 & 63]!;
  }
  return out;
}

export function base64UrlDecode(s: string): Uint8Array {
  const vals = [...s].map((ch) => B64.indexOf(ch));
  if (vals.some((v) => v < 0)) throw new Error("base64url: недопустимий символ");
  const out: number[] = [];
  for (let i = 0; i < vals.length; i += 4) {
    const [a, b, c, d] = [vals[i]!, vals[i + 1] ?? 0, vals[i + 2], vals[i + 3]];
    out.push((a << 2) | (b >> 4));
    if (c !== undefined) out.push(((b & 15) << 4) | (c >> 2));
    if (d !== undefined && c !== undefined) out.push(((c & 3) << 6) | d);
  }
  return Uint8Array.from(out);
}

/** `aerotunnel://open?case=<base64url(JSON Case)>` — відкриття кейсу в десктопі. */
export function buildDesktopDeepLink(c: CaseCreate): string {
  const json = utf8Encode(JSON.stringify(c));
  return `aerotunnel://open?case=${base64UrlEncode(json)}`;
}

/** Розбирає deep link; `null`, якщо посилання некоректне або `case` не має структури `CaseCreate`. */
export function parseDesktopDeepLink(url: string): CaseCreate | null {
  const m = /^aerotunnel:\/\/open\?(?:.*&)?case=([A-Za-z0-9_-]+)/.exec(url);
  if (!m) return null;
  try {
    return parseCaseCreate(JSON.parse(utf8Decode(base64UrlDecode(m[1]!))));
  } catch {
    return null;
  }
}
