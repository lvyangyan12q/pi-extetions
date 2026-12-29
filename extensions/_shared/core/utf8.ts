export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export interface Utf8Slice {
  text: string;
  start: number;
  end: number;
  next_offset: number | null;
  total_bytes: number;
}

export function sliceUtf8ByBytes(text: string, startByte: number, maxBytes: number): Utf8Slice {
  const bytes = Buffer.from(text);
  const total = bytes.length;
  let start = Math.max(0, Math.min(total, Math.trunc(startByte)));
  while (start < total && (bytes[start] & 0xc0) === 0x80) start++;
  let end = Math.min(total, start + Math.max(0, Math.trunc(maxBytes)));
  while (end < total && end > start && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(start, end).toString(), start, end, next_offset: end < total ? end : null, total_bytes: total };
}

export function clipUtf8Head(text: string, maxBytes: number) {
  const page = sliceUtf8ByBytes(text, 0, maxBytes);
  return { text: page.text, truncated: page.next_offset !== null };
}

export function clipUtf8Tail(text: string, maxBytes: number): string {
  return sliceUtf8ByBytes(text, utf8ByteLength(text) - Math.max(0, Math.trunc(maxBytes)), maxBytes).text;
}
