export function remoteBase(input: string): string {
  const url = URL.parse(input);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url || url.username || url.password || url.search || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  ) {
    throw new Error("Remote services require HTTPS or a loopback HTTP URL");
  }
  return url.href.replace(/\/+$/, "");
}

export function remoteFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = 10_000
): Promise<Response> {
  return fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}

export async function remoteText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4 * 1024 * 1024) throw new Error("Remote response exceeds the size limit");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    void reader.cancel().catch(() => {});
  }
}
