import "server-only";

/**
 * The body of a request, or null when it is longer than this many bytes, or when it breaks off.
 * For routes that a stranger can call: a signature is over the whole body, so the length is all
 * that can be judged while it arrives.
 */
export async function readBody(request: Request, mostBytes: number): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let length = 0;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      length += next.value.byteLength;
      if (length > mostBytes) {
        await reader.cancel();
        return null;
      }
      parts.push(next.value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(parts);
}
