import { timingSafeEqual } from "node:crypto";

const header = "x-valence-reference-token";
const tokenPattern = /^[0-9a-f]{64}$/;

export function requireReferenceToken(value: string | undefined): string {
  if (!value || !tokenPattern.test(value)) throw new Error("VALENCE_REFERENCE_TOKEN must be 64 lowercase hexadecimal characters");
  return value;
}

export function referenceHandler(app: (request: Request) => Promise<Response>, token: string) {
  const expected = Buffer.from(token, "hex");
  return (request: Request) => {
    const url = new URL(request.url), requestOrigin = request.headers.get("origin");
    const supplied = request.headers.get(header);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) ||
        (requestOrigin !== null && requestOrigin !== url.origin) ||
        ["same-site", "cross-site"].includes(request.headers.get("sec-fetch-site") ?? "") ||
        !supplied || !tokenPattern.test(supplied) || !timingSafeEqual(expected, Buffer.from(supplied, "hex"))) {
      return Response.json({ error: "request_unavailable" }, { status: 403, headers: { "cache-control": "no-store" } });
    }
    return app(request);
  };
}

export function referenceFetch(fetchImpl: typeof fetch, origins: ReadonlySet<string>, token: string): typeof fetch {
  const request: typeof fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (!origins.has(url.origin)) return fetchImpl(input, init);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set(header, token);
      return fetchImpl(input, { ...init, headers, redirect: "error" });
    },
    { preconnect: fetchImpl.preconnect }
  );
  return request;
}
