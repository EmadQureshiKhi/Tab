/**
 * Reading a body without holding more of it than the route allows.
 *
 * A declared `content-length` above the cap is refused before anything is
 * read; a body without one (chunked) is read until it passes the cap and then
 * dropped, so one request can never make the server hold more than the cap.
 */

/** The body as UTF-8 text, or `null` when it is larger than `maxBytes`. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number, declared?: string | null): Promise<string | null> {
  if (declared !== undefined && declared !== null && declared !== "" && (!/^[0-9]{1,15}$/.test(declared) || Number(declared) > maxBytes)) return null;
  if (body === null) return "";
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}
