export async function readJsonCapped(response, maxBytes) {
  const contentLength = response.headers.get("Content-Length");
  if (/^\d+$/.test(contentLength || "") && Number(contentLength) > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      // The size check is still effective when the stream cannot be canceled.
    }
    return null;
  }

  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > maxBytes) {
        await reader.cancel();
        return null;
      }
      size += value.byteLength;
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }

  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
}
