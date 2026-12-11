import { referenceFetch, requireReferenceToken } from "../src/common/reference-auth.js";

const token = requireReferenceToken(process.env.VALENCE_REFERENCE_TOKEN);
const origins = new Set((process.env.VALENCE_CONFORMANCE_ORIGINS ?? "").split(",").map((value) => {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "localhost" || !url.port || url.origin !== value) {
    throw new Error("Conformance authentication requires an exact localhost fixture origin");
  }
  return url.origin;
}));
globalThis.fetch = referenceFetch(globalThis.fetch, origins, token);
