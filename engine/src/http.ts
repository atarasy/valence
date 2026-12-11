import { createHash, timingSafeEqual } from "node:crypto";
import type { CarriageQuotes } from "./hub/carriage-quote.js";
import { isDeepStrictEqual } from "node:util";
import { type Mandate } from "./hub/mandates.js";
import { challengeForGift } from "./shared/gift.js";
import { longestCooling, tightestDailyCeiling, tightestOutOfNetworkCeiling } from "./engine/mandate-source.js";
import { householdOfMandate, isHouseholdName, nameOf, claimsToBeAKey } from "./common/names.js";
import { atomically } from "./common/store.js";
import { ValenceError, badRequest, notFound, conflict, unprocessable, notThisRole, unauthenticatedReport } from "./common/errors.js";
import type { ValenceEngine } from "./engine/offers.js";
import { leaveBlockers, leaveHost, checkLeaveSignature, checkHouseholdSignature, canonicalExport } from "./hub/leave.js";
import { exportNode, EXPORT_FORMAT_VERSION, type NodeExport, type RecoveryRegister, exportMerchant } from "./hub/node.js";
import { EXCLUSION_RULES, type ApprovalDesk, type ExclusionRule } from "./hub/approval.js";
import type { PermissionLedger } from "./hub/permissions.js";
import { DeliveryRegister, type DeliveryStatus } from "./hub/delivery.js";
import { answersFor, ownerOf, type Role } from "./common/roles.js";
import type { Assertion, PersonalSignature } from "./shared/decisions.js";
import { renderStatement } from "./hub/statement.js";
import { moneyStillToMove } from "./shared/statement.js";
import { collectedAs } from "./shared/collected.js";
import { PROTOCOLS, type Protocol, type Registry } from "./shared/registry.js";
import { CATALOGUE_NAME_MAX, CATALOGUE_VARIANT_MAX } from "./shared/catalogue.js";
import {
  optionalUnitInterval,
  requireBoolean,
  requireEnum,
  requireInteger,
  requireString,
  strict,
} from "./common/validate.js";
import type {
  Candidate,
  CatalogueEntry,
  KeptAs,
  Offer,
  Valence,
  NoteParty,
  Recovery,
} from "./common/types.js";
import type { DisclosureContact } from "./shared/disclosure.js";
import { CORRECTION_KINDS, type Correction } from "./shared/correction.js";
import { RETURN_STATES, owedFor, returnsInOrder, type CorrectionReturn } from "./shared/correction-return.js";

const BINDINGS = ["physical", "digital"] as const;
const PURPOSES = [
  "gift",
  "replenish",
  "trial",
  "ceremonial",
  "assortment",
] as const;
const KEPT_AS = ["self", "gift", "order"] as const;
const VALENCES = [
  "offered",
  "kept",
  "returned",
  "consumed",
  "defaulted",
  "lost",
] as const;
const KINDS = ["gift", "return", "regift", "thanks"] as const;
const NOTE_PARTIES = ["recipient", "merchant"] as const;
const DISCLOSURE_CONTACT_KINDS = ["email", "tel", "url"] as const;

/**
 * Question 72. Shape only: this engine renders the contact verbatim and
 * never uses it to reach the merchant, so nothing here needs to know an
 * email is reachable, only that it looks like one.
 */
function parseDisclosureContact(raw: Record<string, unknown>): DisclosureContact | null {
  if (raw.contact === undefined || raw.contact === null) return null;
  const c = strict(raw.contact, ["kind", "value"], "disclosure contact");
  const kind = requireEnum(c, "kind", "disclosure contact", DISCLOSURE_CONTACT_KINDS);
  const value = requireString(c, "value", "disclosure contact");
  if (value.length > 256) {
    throw badRequest("malformed", "disclosure contact: value must be at most 256 characters");
  }
  if (kind === "email") {
    if (/\s/.test(value) || value.split("@").length !== 2) {
      throw badRequest(
        "malformed",
        "disclosure contact: an email must contain exactly one @ and no whitespace"
      );
    }
  } else if (kind === "tel") {
    if (!/^[0-9 +()-]+$/.test(value)) {
      throw badRequest(
        "malformed",
        "disclosure contact: a tel must contain only digits, spaces, +, -, ( and )"
      );
    }
  } else {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw badRequest("malformed", "disclosure contact: a url must parse");
    }
    if (url.protocol !== "https:") {
      throw badRequest("malformed", "disclosure contact: a url must be https");
    }
  }
  return { kind, value };
}

/**
 * §6.2. A candidate names its giver when it was given; the field is optional
 * and null by default, since most candidates are goods offered for sale.
 */
function optionalGiver(entry: Record<string, unknown>, where: string): string | null {
  if (entry.given_by === undefined || entry.given_by === null) return null;
  if (typeof entry.given_by !== "string" || entry.given_by === "") {
    throw badRequest("malformed", `${where}: given_by names a giver`);
  }
  return entry.given_by;
}

/**
 * D-1. A catalogue's `name`/`variant`: optional, and when given, well-formed
 * nonempty text of at most `max` Unicode code points (SPEC §3). `undefined`
 * is returned rather than the key being set, so an entry with neither reaches
 * `canonicalConfig` in exactly the shape that keeps it on signature
 * revision 2.
 */
function optionalDisplayText(entry: Record<string, unknown>, key: "name" | "variant", where: string, max: number): string | undefined {
  const value = entry[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw badRequest("malformed", `${where}: ${key} must be a non-empty string`);
  }
  if ([...value].length > max) {
    throw badRequest("malformed", `${where}: ${key} must be at most ${max} Unicode code points`);
  }
  return value;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * §10.5, §16.1, §16.4. The shape a passkey's assertion takes on the wire. A
 * passkey cannot sign bytes a caller hands it, so this is the only shape a
 * member holding one can send wherever a person is asked to sign.
 */
/** §14.3, clause 43. A request a household signs: the moment, and a signature or an assertion over it. */
async function readSignedRequest(request: Request, where: string): Promise<{ at: number; sent: { signature?: string; assertion?: Assertion } }> {
  const raw = (await body(request)) as { at?: unknown; signature?: unknown; assertion?: unknown } | null;
  const sent: { signature?: string; assertion?: Assertion } = {};
  let at = Number.NaN;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (typeof raw.at === "number") at = raw.at;
    if (typeof raw.signature === "string") sent.signature = raw.signature;
    if (raw.assertion !== undefined) sent.assertion = readAssertion(raw.assertion, where);
  }
  return { at, sent };
}

function readAssertion(value: unknown, where: string): Assertion {
  const a = strict(value, ["authenticator_data", "client_data_json", "signature"], `${where} assertion`);
  return {
    authenticator_data: requireString(a, "authenticator_data", `${where} assertion`),
    client_data_json: requireString(a, "client_data_json", `${where} assertion`),
    signature: requireString(a, "signature", `${where} assertion`),
  };
}

function candidateView(c: Candidate, recovery: Recovery | undefined) {
  return {
    id: c.id,
    product: c.product,
    quantity: c.quantity,
    unit_price: c.unit_price,
    merchant: c.merchant,
    // Clause 12. Who made it, on the screen a person signs from as much as in
    // the record. It is the merchant only where the merchant made the goods.
    maker: c.maker,
    ships: c.ships,
    // D-1. Absent, not null, where the catalogue gave none: a client from
    // before revision 3 checks a candidate's keys exactly (question 72's
    // `contact` is the precedent).
    ...(c.name !== undefined ? { name: c.name } : {}),
    ...(c.variant !== undefined ? { variant: c.variant } : {}),
    // §8. The merchant's own category, travelling with the price. It is the
    // merchant's published data rather than anything about the household.
    category: c.category,
    predicted_conversion: c.predicted_conversion,
    is_exploration: c.is_exploration,
    given_by: c.given_by,
    valence: c.valence,
    decided_at: c.decided_at,
    kept_as: c.kept_as,
    lineage: c.lineage,
    collected_as: collectedAs(recovery, c.id),
  };
}

function offerView(o: Offer, recovery: Recovery | undefined) {
  return {
    id: o.id,
    binding: o.binding,
    household: o.household,
    presenter: o.presenter,
    presenter_attested: o.presenter_attested,
    purpose: o.purpose,
    price_band: o.price_band,
    giver: o.giver,
    config_version: o.config_version,
    presented_at: o.presented_at,
    expires_at: o.expires_at,
    state: o.state,
    // §16.5, decided 2026-09-20. **The moment the set was decided**, which the
    // window runs from and which a withdrawal is signed over. It was not on
    // this surface, and taking a set back asked for no signature, so nothing
    // needed it; a member's client cannot sign for a moment it cannot read.
    decided_at: o.decided_at,
    exploration_floor_met: o.exploration_floor_met,
    mandate: o.mandate,
    candidates: o.candidates.map((c) => candidateView(c, recovery)),
    // §10a.4. The person sees it before they sign, so it travels on the offer
    // rather than with a receipt. Returned as the merchant composed it: the
    // items in the merchant's order, with no field added and none dropped.
    disclosures: o.disclosures.map((d) => ({
      merchant: d.merchant,
      product: d.product,
      version: d.version,
      items: d.items.map((i) => ({ label: i.label, value: i.value })),
      // Absent, not null, where the merchant gave none: a client from before
      // question 72 checks a block's keys exactly and would refuse a new one.
      ...(d.contact ? { contact: d.contact } : {}),
      signature: d.signature,
    })),
  };
}

export type Hub = {
  recovery: RecoveryRegister;
  approvals: ApprovalDesk;
  permissions: PermissionLedger;
  registry: Registry;
  /** §7.5b. Carriage and where the parcel is, on the person's side of clause 49. */
  deliveries: DeliveryRegister;
  quotes?: CarriageQuotes;
  /**
   * §16.3, question 67. The credential the engine presents when it reports a
   * settlement or a decided offer to this hub. Unset, the hub takes no report
   * over HTTP at all, which is right where one process presents both roles:
   * the engine then writes the ledger in-process and nothing else may.
   */
  reportCredential?: string;
};

/**
 * Whether a request carries the engine's report credential. Compared as
 * digests of equal length in constant time, so the comparison says nothing
 * about how much of a guess was right.
 */
function reportAuthenticated(hub: Hub, request: Request): boolean {
  if (!hub.reportCredential) return false;
  const given = createHash("sha256").update(request.headers.get("authorization") ?? "").digest();
  const expected = createHash("sha256").update(`Bearer ${hub.reportCredential}`).digest();
  return timingSafeEqual(given, expected);
}

/**
 * The composition root, and the only place the three sides meet.
 *
 * `src/engine/` is the presenter's: offers, decisions, settlement, the
 * physical binding and the billing ledger. Anyone who presents runs it, so a
 * merchant-side platform and a shop's own Shopify app are peers here, and this
 * file names neither.
 *
 * `src/hub/` is the person's: the approval surface, the permission ledger,
 * mandates, recovery and the node's export. A member opens it, and Atarasy
 * is one implementation of it.
 *
 * `src/shared/` is neither: the endpoint registry, the canonical forms for a
 * lineage edge and a decided set. Clause 1 says the infrastructure resolves
 * and does not rank, and it is not the hub's field, which is what an earlier
 * layout made it look like.
 *
 * They run in one process here so the suites can reach both over one port.
 * The boundary is real all the same: the engine asks the hub for a mandate
 * and for whether a merchant is in the network, and holds no reference to
 * anything else of the hub's.
 */
export function createApp(
  engine: ValenceEngine,
  hub: Hub,
  // §13.1. The roles this deployment presents. Both is the reference, and a
  // deployment that runs one answers for that surface and not the other.
  roles: ReadonlySet<Role> = new Set<Role>(["engine", "hub"])
) {
  return async function handle(request: Request, authenticatedPresenter?: string): Promise<Response> {
    try {
      return await route(engine, hub, roles, request, authenticatedPresenter);
    } catch (err) {
      if (err instanceof ValenceError) {
        return json({ error: err.code, message: err.message, ...(err.detail ?? {}) }, err.status);
      }
      return json(
        { error: "internal", message: (err as Error).message },
        500
      );
    }
  };
}

/**
 * A path segment as the caller wrote it. **A malformed percent sequence is a
 * `400 malformed` and not a 500**, which it was until 2026-09-16: two routes
 * decoded a segment and threw an unnamed error out of the router, and question
 * 55 added six more, because a household identifier carries a colon and a
 * caller may encode it. §13.2's discipline is that a refusal names itself.
 */
function segment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw badRequest("malformed", "this path is not valid percent-encoding");
  }
}

async function body(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("malformed", "body is not valid JSON");
  }
}

/** §7.1. The four kinds an edge can name. */
const LINEAGE_KINDS = ["gift", "return", "regift", "thanks"];

/** A serialisation that does not depend on key order, for telling a row from its own copy. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** §14.2, question 52. The field a household's list rows are told apart by when an import adds to them. */
const MERGED_KEYS = [["receipts", "ref"], ["recoveries", "id"], ["permissions", "id"], ["queries", "id"], ["payments", "offer"]] as const;

/** §14. The field each keyed list is stored under, which a store binds as its key. */
const ROW_KEYS = [
  ["offers", "id"], ["settlements", "offer"], ["notes", "candidate"], ["lineage", "id"],
  ["collections", "offer"], ["mandates", "id"], ["deliveries", "offer"], ["carriage_quotes", "offer"],
] as const;

/** §14. The fields of a node export that hold lists, each written row by row. */
const LISTS_A_NODE_CARRIES = [
  "offers", "settlements", "notes", "lineage", "receipts", "recoveries",
  "collections", "permissions", "queries", "mandates", "deliveries", "payments", "carriage_quotes",
] as const;

async function route(
  engine: ValenceEngine,
  hub: Hub,
  roles: ReadonlySet<Role>,
  request: Request,
  authenticatedPresenter?: string
): Promise<Response> {
  const { recovery, approvals, permissions, registry, deliveries } = hub;
  // Question 48. Every offer this route answers with carries what its collection named each line.
  const view = (o: Offer) => offerView(o, engine.recoveries.for(o.id));
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);
  const method = request.method.toUpperCase();

  // §13.1. A deployment answers for the surface it presents. A route this
  // deployment does not run is not here, which is what a caller learns from a
  // 404: not that the route is forbidden, but that this party is not the one
  // that answers it. The registry is neither role's and is answered by
  // whichever roles run.
  if (parts.length > 0 && !answersFor(roles, parts)) {
    throw notThisRole(
      `this deployment presents ${[...roles].sort().join(" and ")}; /${parts[0]} is answered by the ${ownerOf(parts)}`
    );
  }

  // ---- out of specification: the presenter's own catalogue ----------------
  // Registering a catalogue version and an attested key is deployment
  // plumbing, not part of the Valence surface. Kept under an underscore so it
  // is obvious that a conformance probe of §9 does not look here.
  if (parts[0] === "_presenter") {
    if (method === "POST" && parts[1] === "configs") {
      const raw = strict(
        await body(request),
        ["version", "presenter", "products", "signature"],
        "config"
      );
      const products = raw.products;
      if (typeof products !== "object" || products === null) {
        throw badRequest("malformed", "config: products must be an object");
      }
      const entries: Record<string, CatalogueEntry> = Object.create(null);
      for (const [ref, value] of Object.entries(
        products as Record<string, unknown>
      )) {
        const entry = strict(value, ["merchant", "maker", "ships", "price", "category", "physical", "name", "variant"], `product ${ref}`);
        const physicalRaw = entry.physical;
        let physical;
        if (physicalRaw !== undefined) {
          const e = strict(
            physicalRaw,
            ["ambient", "keeps_for_days", "fits_ten_per_container", "regulated"],
            `product ${ref} eligibility`
          );
          physical = {
            ambient: requireBoolean(e, "ambient", `product ${ref}`),
            keeps_for_days: requireInteger(e, "keeps_for_days", `product ${ref}`, 0),
            fits_ten_per_container: requireBoolean(e, "fits_ten_per_container", `product ${ref}`),
            regulated: requireBoolean(e, "regulated", `product ${ref}`),
          };
        }
        entries[ref] = {
          // Clauses 11 and 12. A catalogue entry that names no merchant, no
          // maker and no carrier is refused: the merchant is never hidden, and
          // hiding starts at the catalogue. **The maker is required and not
          // defaulted to the merchant**, which is what the field held until
          // 2026-09-12: a default would answer clause 12 with the merchant's
          // name wherever a shop sells goods it did not make, and nothing
          // would say which it was.
          merchant: requireString(entry, "merchant", `product ${ref}`),
          maker: requireString(entry, "maker", `product ${ref}`),
          ships: requireString(entry, "ships", `product ${ref}`),
          price: requireInteger(entry, "price", `product ${ref}`, 0),
          // §8, §16.4. The merchant's own category. Optional, because a
          // catalogue that names none is a catalogue nothing needs a second
          // signature for, not a malformed one.
          category:
            entry.category === undefined
              ? undefined
              : requireString(entry, "category", `product ${ref}`),
          physical,
          // D-1. Display text only; absent leaves this publication on
          // signature revision 2.
          name: optionalDisplayText(entry, "name", `product ${ref}`, CATALOGUE_NAME_MAX),
          variant: optionalDisplayText(entry, "variant", `product ${ref}`, CATALOGUE_VARIANT_MAX),
        };
      }
      return json(
        engine.registerConfig(
          {
            version: requireString(raw, "version", "config"),
            presenter: requireString(raw, "presenter", "config"),
            products: entries,
          },
          raw.signature === undefined ? undefined : requireString(raw, "signature", "config")
        ),
        201
      );
    }
  }

  // Out of specification: naming recoverers and their notification channels.
  // Who a household's recoverers are is open question 17, so the shape is
  // here and the choice is not.
  if (parts[0] === "_node") {
    if (method === "POST" && parts[1] === "recoverers") {
      const raw = strict(await body(request), ["household", "keys"], "recoverers");
      const keys = raw.keys;
      if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) {
        throw badRequest("malformed", "keys must be an array of strings");
      }
      recovery.nameRecoverers(
        requireString(raw, "household", "recoverers"),
        keys as string[]
      );
      return json({ ok: true }, 201);
    }
    if (method === "POST" && parts[1] === "channels") {
      const raw = strict(await body(request), ["household", "channels"], "channels");
      const channels = raw.channels;
      if (!Array.isArray(channels)) {
        throw badRequest("malformed", "channels must be an array");
      }
      const parsed = channels.map((c, i) => {
        const entry = strict(c, ["channel", "controlled_by_recoverer"], `channel ${i}`);
        return {
          channel: requireString(entry, "channel", `channel ${i}`),
          controlled_by_recoverer: requireBoolean(
            entry,
            "controlled_by_recoverer",
            `channel ${i}`
          ),
        };
      });
      try {
        recovery.registerChannels(
          requireString(raw, "household", "channels"),
          parsed
        );
      } catch (err) {
        throw unprocessable("no_independent_channel", (err as Error).message);
      }
      return json({ ok: true }, 201);
    }
  }

  // ---- §17: the endpoint registry -----------------------------------------
  // Resolves and does not rank. Every refusal below is the line in §17.2.
  if (parts[0] === "registry") {
    if (method === "POST" && parts[1] === "attest") {
      // Out of specification: attesting a merchant key is identity-root plumbing.
      const raw = strict(await body(request), ["merchant", "public_key"], "attest");
      registry.attest(
        requireString(raw, "merchant", "attest"),
        requireString(raw, "public_key", "attest")
      );
      return json({ ok: true }, 201);
    }
    if (method === "POST" && parts.length === 1) {
      const raw = strict(
        await body(request),
        ["merchant", "endpoints", "mark", "signature"],
        "entry"
      );
      const endpointsRaw = raw.endpoints;
      if (typeof endpointsRaw !== "object" || endpointsRaw === null) {
        throw badRequest("malformed", "endpoints must be an object");
      }
      const endpoints = strict(endpointsRaw, PROTOCOLS, "endpoints") as Partial<
        Record<Protocol, string>
      >;
      return json(
        registry.register({
          merchant: requireString(raw, "merchant", "entry"),
          endpoints,
          mark: requireBoolean(raw, "mark", "entry"),
          signature: requireString(raw, "signature", "entry"),
        }),
        201
      );
    }
    if (method === "GET" && parts.length === 1) {
      // §17.2. The only parameters are a protocol and, by name, the mark.
      // Anything a person would type when they want something is not one.
      for (const key of url.searchParams.keys()) {
        if (key !== "protocol" && key !== "mark") {
          throw notFound(`${key} is not a registry parameter`);
        }
      }
      const protocol = url.searchParams.get("protocol");
      if (protocol !== null && !PROTOCOLS.includes(protocol as Protocol)) {
        throw badRequest("malformed", `unknown protocol ${protocol}`);
      }
      return json({
        entries: registry.list({
          protocol: (protocol as Protocol | null) ?? undefined,
          markOnly: url.searchParams.get("mark") === "true",
        }),
      });
    }
    if (method === "GET" && parts.length === 2 && parts[1]) {
      return json(registry.resolve(parts[1]));
    }
  }

  // ---- §9 -----------------------------------------------------------------

  if (parts[0] === "offers") {
    if (method === "POST" && parts.length === 1) {
      const raw = strict(
        await body(request),
        [
          "binding",
          "household",
          "presenter",
          "purpose",
          "config_version",
          "expires_at",
          "mandate",
          "price_band",
          "giver",
          "candidates",
        ],
        "offer"
      );
      const rawCandidates = raw.candidates;
      if (!Array.isArray(rawCandidates)) {
        throw badRequest("malformed", "offer: candidates must be an array");
      }
      const candidates = rawCandidates.map((c, i) => {
        const entry = strict(
          c,
          ["product", "quantity", "predicted_conversion", "is_exploration", "given_by"],
          `candidate ${i}`
        );
        return {
          product: requireString(entry, "product", `candidate ${i}`),
          quantity: requireInteger(entry, "quantity", `candidate ${i}`, 1),
          predicted_conversion: optionalUnitInterval(
            entry,
            "predicted_conversion",
            `candidate ${i}`
          ),
          is_exploration: requireBoolean(
            entry,
            "is_exploration",
            `candidate ${i}`
          ),
          given_by: optionalGiver(entry, `candidate ${i}`),
        };
      });
      let priceBand = null;
      if (raw.price_band !== undefined && raw.price_band !== null) {
        const band = strict(raw.price_band, ["min", "max"], "price_band");
        priceBand = {
          min: requireInteger(band, "min", "price_band", 0),
          max: requireInteger(band, "max", "price_band", 0),
        };
        if (priceBand.max < priceBand.min) {
          throw badRequest("malformed", "price_band: max is below min");
        }
      }
      const giverRaw = raw.giver;
      if (giverRaw !== undefined && giverRaw !== null && typeof giverRaw !== "string") {
        throw badRequest("malformed", "giver must be a string");
      }
      const namedPresenter = raw.presenter === undefined ? undefined : requireString(raw, "presenter", "offer");
      if (authenticatedPresenter !== undefined && namedPresenter !== undefined && namedPresenter !== authenticatedPresenter) {
        throw badRequest("presenter_mismatch", "the requested presenter differs from the authenticated presenter");
      }
      const offer = engine.createOffer({
        presenter: authenticatedPresenter ?? namedPresenter,
        price_band: priceBand,
        giver: (giverRaw as string | undefined) ?? null,
        binding: requireEnum(raw, "binding", "offer", BINDINGS),
        household: requireString(raw, "household", "offer"),
        purpose: requireEnum(raw, "purpose", "offer", PURPOSES),
        config_version: requireString(raw, "config_version", "offer"),
        expires_at: requireInteger(raw, "expires_at", "offer", 0),
        mandate: requireString(raw, "mandate", "offer"),
        candidates,
      });
      return json(view(offer), 201);
    }

    if (method === "GET" && parts.length === 1) {
      const household = url.searchParams.get("household");
      const presenter = url.searchParams.get("presenter");
      if (!household || !presenter) {
        throw badRequest("malformed", "household and presenter are required");
      }
      // §7.7 applies to lineage, and the same discipline is kept here: the
      // list carries no total and no ranking. Clause 8: it is one presenter's
      // view, never the household's union.
      return json({
        offers: engine.offersForHousehold(household, presenter).map(view),
      });
    }

    const id = parts[1];
    if (id && parts.length === 2 && method === "GET") {
      return json(view(engine.mustGet(id, Date.now())));
    }

    if (id && parts.length === 3) {
      const action = parts[2];
      if (method === "POST" && action === "present") {
        // §12, question 64. A gift carries its giver's signature over the
        // gift, a bare signature or a passkey's assertion; anything else
        // presents on an empty body as before.
        const raw = strict(await body(request), ["signature", "assertion"], "present");
        if (raw.signature !== undefined && raw.assertion !== undefined) {
          throw badRequest("malformed", "a gift carries a signature or an assertion, and not both");
        }
        let giver: PersonalSignature | undefined;
        if (raw.signature !== undefined) {
          giver = { signature: requireString(raw, "signature", "present") };
        } else if (raw.assertion !== undefined) {
          const a = strict(raw.assertion, ["authenticator_data", "client_data_json", "signature"], "assertion");
          giver = { assertion: {
            authenticator_data: requireString(a, "authenticator_data", "assertion"),
            client_data_json: requireString(a, "client_data_json", "assertion"),
            signature: requireString(a, "signature", "assertion"),
          } };
        }
        return json(view(await engine.present(id, Date.now(), giver)));
      }
      // §12, question 64. What a gift's giver signs, as this host reads it.
      if (method === "GET" && action === "gift") {
        const terms = engine.giftTerms(id);
        return json({ ...terms, challenge: challengeForGift(terms) });
      }
      if (method === "POST" && action === "decisions") {
        const raw = strict(
          await body(request),
          ["decisions", "signature", "assertion"],
          "decisions"
        );
        const list = raw.decisions;
        if (!Array.isArray(list)) {
          throw badRequest("malformed", "decisions must be an array");
        }
        const decisions = list.map((d, i) => {
          const entry = strict(
            d,
            ["candidate", "valence", "kept_as", "lineage"],
            `decision ${i}`
          );
          return {
            candidate: requireString(entry, "candidate", `decision ${i}`),
            valence: requireEnum(
              entry,
              "valence",
              `decision ${i}`,
              VALENCES
            ) as Valence,
            kept_as:
              entry.kept_as === undefined
                ? undefined
                : (requireEnum(
                    entry,
                    "kept_as",
                    `decision ${i}`,
                    KEPT_AS
                  ) as KeptAs),
            lineage:
              entry.lineage === undefined
                ? undefined
                : requireString(entry, "lineage", `decision ${i}`),
          };
        });
        // §10.5. A bare signature, or a passkey's assertion. Exactly one:
        // a body carrying both would leave which one was checked to the
        // implementation, and a caller could then satisfy the weaker.
        const hasSignature = raw.signature !== undefined;
        const hasAssertion = raw.assertion !== undefined;
        if (hasSignature === hasAssertion) {
          throw badRequest(
            "malformed",
            "a decided set carries a signature or an assertion, and not both"
          );
        }
        let confirmation: string | Assertion;
        if (hasSignature) {
          confirmation = requireString(raw, "signature", "decisions");
        } else {
          const a = strict(
            raw.assertion,
            ["authenticator_data", "client_data_json", "signature"],
            "assertion"
          );
          confirmation = {
            authenticator_data: requireString(a, "authenticator_data", "assertion"),
            client_data_json: requireString(a, "client_data_json", "assertion"),
            signature: requireString(a, "signature", "assertion"),
          };
        }
        return json(
          view(await engine.decide(id, decisions, confirmation))
        );
      }
      // §16.5. The person takes back a signed set inside its cooling window,
      // **and signs for doing it** (decided 2026-09-20, after the third
      // refutation pass over question 68). The route took no body at all, so
      // whoever held the offer id could void a decision the household had
      // signed; the pass turned a recipient's written refusal of a gift into
      // a 1,200 charge to its giver that way.
      if (method === "DELETE" && action === "decisions") {
        const raw = strict(await body(request), ["signature", "assertion"], "withdrawal");
        const hasSignature = raw.signature !== undefined;
        const hasAssertion = raw.assertion !== undefined;
        if (hasSignature === hasAssertion) {
          throw badRequest(
            "malformed",
            "taking a set back carries a signature or an assertion, and not both"
          );
        }
        let sent: PersonalSignature;
        if (hasSignature) {
          sent = { signature: requireString(raw, "signature", "withdrawal") };
        } else {
          const a = strict(
            raw.assertion,
            ["authenticator_data", "client_data_json", "signature"],
            "assertion"
          );
          sent = {
            assertion: {
              authenticator_data: requireString(a, "authenticator_data", "assertion"),
              client_data_json: requireString(a, "client_data_json", "assertion"),
              signature: requireString(a, "signature", "assertion"),
            },
          };
        }
        return json(view(await engine.withdrawDecisions(id, sent)));
      }
      if (method === "GET" && action === "approval") {
        // Clause 54. Data, never presentation. The hub draws the screen.
        // §10a.5. The sale's own facts sit beside the merchant's block, and
        // carriage is the one the offer does not hold: it is the hub's record.
        const rendered = approvals.render(engine, engine.mustGet(id, Date.now()), await engine.approvalCarriageFor(id));
        if ("missing" in rendered) {
          throw unprocessable("no_deliberation", rendered.missing);
        }
        return json(rendered);
      }
      if (method === "POST" && action === "deliberation") {
        const raw = strict(
          await body(request),
          ["per_candidate", "excluded", "mandate"],
          "deliberation"
        );
        const per = raw.per_candidate;
        if (typeof per !== "object" || per === null) {
          throw badRequest("malformed", "per_candidate must be an object");
        }
        const perCandidate: Record<
          string,
          { alternatives: string[]; argument_against: string }
        > = {};
        for (const [key, value] of Object.entries(per as Record<string, unknown>)) {
          const entry = strict(
            value,
            ["alternatives", "argument_against"],
            `candidate ${key}`
          );
          const alternatives = entry.alternatives;
          if (
            !Array.isArray(alternatives) ||
            alternatives.some((a) => typeof a !== "string")
          ) {
            throw badRequest("malformed", `candidate ${key}: alternatives must be strings`);
          }
          perCandidate[key] = {
            alternatives: alternatives as string[],
            argument_against: requireString(entry, "argument_against", `candidate ${key}`),
          };
        }
        const excludedRaw = raw.excluded;
        if (!Array.isArray(excludedRaw)) {
          throw badRequest("malformed", "excluded must be an array");
        }
        const excluded = excludedRaw.map((e, i) => {
          const entry = strict(e, ["product", "reason"], `excluded ${i}`);
          const reason = requireString(entry, "reason", `excluded ${i}`);
          // Clause 6: an exclusion names the published rule that made it.
          if (!(EXCLUSION_RULES as readonly string[]).includes(reason)) {
            throw badRequest(
              "unknown_rule",
              `excluded ${i}: reason must be one of ${EXCLUSION_RULES.join(", ")}`
            );
          }
          return { product: requireString(entry, "product", `excluded ${i}`), reason: reason as ExclusionRule };
        });
        const mandateRaw = strict(
          raw.mandate,
          ["kind", "scope", "lapses_at"],
          "mandate"
        );
        const kind = requireEnum(mandateRaw, "kind", "mandate", [
          "standing",
          "individual",
        ] as const);
        const lapses = mandateRaw.lapses_at;
        if (kind === "standing" && typeof lapses !== "number") {
          // Clause 58. A standing mandate lapses unless renewed, so there is
          // no way to record one that does not.
          throw unprocessable(
            "standing_must_lapse",
            "a standing mandate carries lapses_at"
          );
        }
        approvals.record({
          offer: id,
          perCandidate,
          excluded,
          mandate: {
            kind,
            scope: requireString(mandateRaw, "scope", "mandate"),
            lapses_at: typeof lapses === "number" ? lapses : null,
          },
        });
        return json({ ok: true }, 201);
      }
      if (method === "GET" && action === "recovery") {
        // §11. What the route is due to do, and what it found.
        const row = engine.recoveries.for(id);
        if (!row) throw notFound(`offer ${id} has no recovery`);
        return json(row);
      }
      if (method === "POST" && action === "recovery") {
        const raw = strict(
          await body(request),
          ["returned", "consumed", "missing", "missing_notes"],
          "recovery"
        );
        // §11.2, question 46. `missing` is optional so a collection written
        // before it existed still reads; absent means nothing was missing.
        if (raw.missing === undefined) raw.missing = [];
        if (raw.missing_notes === undefined) raw.missing_notes = {};
        for (const key of ["returned", "consumed", "missing"] as const) {
          const list = raw[key];
          if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) {
            throw badRequest("malformed", `${key} must be an array of candidate ids`);
          }
        }
        const notes = raw.missing_notes;
        if (
          typeof notes !== "object" || notes === null || Array.isArray(notes) ||
          Object.values(notes).some((note) => typeof note !== "string")
        ) {
          throw badRequest("malformed", "missing_notes must map candidate ids to notes");
        }
        // §11.2. Every rule and its order are the engine's, so an in-process
        // caller meets the same refusals as this route, and fixes a box's
        // protections where the collection is what decides it (§16.3, §16.5).
        // **That sentence was false for a day**: the fixing lived on a
        // `collectDeciding` only this route called, and `collect`, which the
        // service behind api-dev.vox.delivery calls, decided a box and
        // recorded nothing. Measured by the second refutation pass over
        // question 68 and moved into the engine on 2026-09-20.
        const collected = await engine.collect({
          offer: id,
          returned: raw.returned as string[],
          consumed: raw.consumed as string[],
          missing: raw.missing as string[],
          missing_notes: notes as Record<string, string>,
          at: Date.now(),
        });
        return json(collected);
      }
      // §7.5b. The household's surface. A merchant never reaches this: a
      // carrier's code resolves to an address, which clause 49 keeps away
      // from them, and the state machine already tells them what they need.
      if (method === "GET" && action === "delivery") {
        return json(deliveries.mustGet(id));
      }
      if (method === "POST" && action === "delivery") {
        const raw = strict(
          await body(request),
          ["carriage", "code", "status"],
          "delivery"
        ) as { carriage: number; code: string; status: string };
        return json(
          deliveries.record({
            offer: id,
            carriage: raw.carriage,
            code: raw.code,
            status: raw.status as DeliveryStatus,
          }),
          201
        );
      }
      if (action === "corrections" && (method === "POST" || method === "GET")) {
        // §6.6, question 70. A signed settlement is never rewritten; what
        // lowers it afterwards is appended beside it, signed by the merchant.
        const settlement = engine.settlement(id);
        if (!settlement) throw notFound(`offer ${id} has no settlement`);
        const carriage = (await engine.deliveryFor(id))?.carriage ?? null;
        if (method === "POST") {
          const raw = strict(await body(request), ["id", "merchant", "amount", "kind", "note", "corrected_at", "signature"], "correction");
          const note = raw.note === undefined ? "" : raw.note;
          if (typeof note !== "string" || note.length > 500) {
            throw badRequest("malformed", "correction: note must be a string of at most 500 characters");
          }
          const { correction, created } = engine.appendCorrection(
            {
              id: requireString(raw, "id", "correction"),
              offer: id,
              merchant: requireString(raw, "merchant", "correction"),
              amount: requireInteger(raw, "amount", "correction", 1),
              kind: requireEnum(raw, "kind", "correction", CORRECTION_KINDS),
              note,
              corrected_at: requireInteger(raw, "corrected_at", "correction", 0),
              signature: requireString(raw, "signature", "correction"),
            },
            carriage
          );
          return json(correction, created ? 201 : 200);
        }
        // The household's receipt: the original, each correction and the net.
        const corrections = engine.correctionsFor(id);
        const corrected = corrections.reduce((sum, c) => sum + c.amount, 0);
        // §6.6a. `returns` and `owed` are present only where a refund came
        // back. Clients decode this receipt's keys exactly, so a key that is
        // always there, even empty or null, would fail every receipt a client
        // built before §6.6a reads.
        const returns = engine.returnsFor(id);
        return json({
          offer: id,
          original: { charged: settlement.charged, carriage },
          corrections,
          net: settlement.charged + (carriage ?? 0) - corrected,
          ...(returns.length ? { returns: returnsInOrder(returns), owed: owedFor(corrections, returns) } : {}),
        });
      }
      if (action === "returns" && method === "POST") {
        // §6.6a. A refund the card issuer returned, and later its repayment
        // another way, appended beside the correction by the same merchant.
        // An offer with no settlement has no correction, and answers as the
        // corrections route does.
        if (!engine.settlement(id)) throw notFound(`offer ${id} has no settlement`);
        const raw = strict(await body(request), ["correction", "merchant", "state", "note", "at", "signature"], "return");
        const note = raw.note === undefined ? "" : raw.note;
        if (typeof note !== "string" || note.length > 500) {
          throw badRequest("malformed", "return: note must be a string of at most 500 characters");
        }
        const at = requireInteger(raw, "at", "return", 0);
        if (!Number.isSafeInteger(at)) throw badRequest("malformed", "return: at must be a safe integer");
        const { record, created } = engine.appendReturn({
          correction: requireString(raw, "correction", "return"),
          offer: id,
          merchant: requireString(raw, "merchant", "return"),
          state: requireEnum(raw, "state", "return", RETURN_STATES),
          note,
          at,
          signature: requireString(raw, "signature", "return"),
        });
        return json(record, created ? 201 : 200);
      }
      if (method === "GET" && action === "settlement") {
        // §6. A receipt a household cannot ask for again is a receipt it can
        // lose by closing a tab.
        const settlement = engine.settlement(id);
        if (!settlement) throw notFound(`offer ${id} has no settlement`);
        return json(settlement);
      }
      if (method === "GET" && action === "statement") {
        // §6.5. The screen a household signs a physical settlement from.
        // Clause 54: data, never presentation. The hub draws it, with the
        // carriage from its own delivery record beside the lines.
        return json(renderStatement(engine.mustGet(id, Date.now()), await engine.deliveryFor(id), engine.recoveries.for(id)));
      }
      if (method === "POST" && action === "settle") {
        // §6.5. Empty for the digital binding and for a box with nothing
        // used. Otherwise the household's signature over the statement, in
        // either of §10.5's two shapes, and the consumed lines it disputes.
        const raw = strict(await body(request), ["signature", "assertion", "disputed"], "settle");
        if (raw.signature !== undefined && raw.assertion !== undefined) {
          throw badRequest("malformed", "send a signature or an assertion, not both");
        }
        let signed: PersonalSignature | undefined;
        if (raw.signature !== undefined) {
          signed = { signature: requireString(raw, "signature", "settle") };
        } else if (raw.assertion !== undefined) {
          const a = strict(raw.assertion, ["authenticator_data", "client_data_json", "signature"], "assertion");
          signed = {
            assertion: {
              authenticator_data: requireString(a, "authenticator_data", "assertion"),
              client_data_json: requireString(a, "client_data_json", "assertion"),
              signature: requireString(a, "signature", "assertion"),
            },
          };
        }
        const disputedRaw = raw.disputed;
        if (disputedRaw !== undefined && (!Array.isArray(disputedRaw) || disputedRaw.some((x) => typeof x !== "string"))) {
          throw badRequest("malformed", "disputed must be an array of candidate ids");
        }
        return json(await engine.settle(id, Date.now(), { signed, disputed: disputedRaw as string[] | undefined }));
      }
      if (method === "POST" && action === "withdraw") {
        strict(await body(request), [], "withdraw");
        return json(view(await engine.withdraw(id)));
      }
      if (method === "POST" && action === "remind") {
        strict(await body(request), [], "remind");
        engine.remind(id);
        return json({ ok: true });
      }
    }
  }

  if (parts[0] === "candidates" && parts[2] === "note" && method === "POST") {
    const candidate = parts[1];
    if (!candidate) throw notFound("no candidate");
    const raw = strict(
      await body(request),
      ["author", "text", "shared_with"],
      "note"
    );
    // Clause 27. The writer says who else sees the line, at the moment of
    // writing it: the recipient, the merchant, both or neither.
    // Clause 27. The recipient sees the line unless the writer says not to:
    // a line written before giving is the message that accompanies the gift,
    // which is the only reason the field exists, and a default of nobody
    // would make the writer opt in to the thing they were writing for. The
    // merchant is the other way round, since a merchant is a party to the
    // trade and not to the gift.
    const sharedRaw = raw.shared_with === undefined ? ["recipient"] : raw.shared_with;
    if (!Array.isArray(sharedRaw)) {
      throw badRequest("malformed", "note: shared_with must be an array");
    }
    const shared_with = sharedRaw.map((p) => {
      if (typeof p !== "string" || !(NOTE_PARTIES as readonly string[]).includes(p)) {
        throw badRequest("malformed", `note: shared_with names ${NOTE_PARTIES.join(" or ")}`);
      }
      return p as NoteParty;
    });
    if (new Set(shared_with).size !== shared_with.length) {
      throw badRequest("malformed", "note: shared_with repeats a party");
    }
    return json(
      engine.addNote({
        candidate,
        author: requireString(raw, "author", "note"),
        text: requireString(raw, "text", "note"),
        shared_with,
      }),
      201
    );
  }

  // Clause 27. What a party other than the writer may read of a candidate's
  // notes: the lines the writer chose to share with that party, and nothing
  // else. There is no route that aggregates notes across candidates.
  if (parts[0] === "candidates" && parts[2] === "note" && method === "GET") {
    const candidate = parts[1];
    if (!candidate) throw notFound("no candidate");
    const as = url.searchParams.get("as");
    if (!as || !(NOTE_PARTIES as readonly string[]).includes(as)) {
      throw badRequest("malformed", `as= names ${NOTE_PARTIES.join(" or ")}`);
    }
    const notes = engine.notesSharedWith(candidate, as as NoteParty);
    if (notes.length === 0) throw notFound("no note shared with that party");
    return json({ notes: notes.map((n) => ({ text: n.text, created_at: n.created_at })) });
  }

  if (parts[0] === "lineage") {
    if (method === "POST" && parts.length === 1) {
      const raw = strict(
        await body(request),
        [
          "from",
          "to",
          "product",
          "merchant",
          "maker",
          "kind",
          "occasion",
          "receipt",
          "signature",
        ],
        "edge"
      );
      const edge = engine.acceptEdge({
        from: requireString(raw, "from", "edge"),
        to: requireString(raw, "to", "edge"),
        product: requireString(raw, "product", "edge"),
        merchant: requireString(raw, "merchant", "edge"),
        // Clause 12: every lineage edge names who made it, and the maker is
        // inside the giver's signed bytes like every other field here.
        maker: requireString(raw, "maker", "edge"),
        kind: requireEnum(raw, "kind", "edge", KINDS),
        occasion: requireString(raw, "occasion", "edge"),
        receipt: requireString(raw, "receipt", "edge"),
        signature: requireString(raw, "signature", "edge"),
      });
      return json(edge, 201);
    }
    if (method === "GET" && parts[1] === "circle") {
      const viewer = url.searchParams.get("viewer");
      if (!viewer) throw badRequest("malformed", "viewer is required");
      // §7.7 and clause 21. No count, no network size, no ranking.
      return json({ edges: engine.circleFor(viewer) });
    }
    if (method === "GET" && parts[1] === "acts") {
      const giver = url.searchParams.get("giver");
      if (!giver) throw badRequest("malformed", "giver is required");
      // §7.2. Acts only. No row names the gift it answers, and there is no
      // count, so nothing here reports that a recipient did not respond.
      return json({ acts: engine.actsVisibleToGiver(giver) });
    }
  }

  if (parts[0] === "households" && parts[1] && parts[2] === "actions") {
    // Out of specification: opening an action a permission can be asked for.
    if (method === "POST") {
      const raw = strict(await body(request), ["describes", "expires_at"], "action");
      return json(
        permissions.openAction({
          household: segment(parts[1]),
          describes: requireString(raw, "describes", "action"),
          expiresAt: requireInteger(raw, "expires_at", "action", 0),
        }),
        201
      );
    }
  }

  // Clause 20, §4.2 of the hub surfaces. Duplicate avoidance: the one read
  // path that consults the permission ledger. A giver about to give asks
  // whether this household already has this product, and gets one bit, only
  // under a grant this household gave that giver for this use, only against
  // a live action, and the asking is written into the household's own record.
  // Until 2026-09-09 the ledger was a list no route read, so eleven probes
  // proved properties of something nothing consulted.
  // Clauses 5 and 43. A shop leaves with its ledgers: every catalogue version,
  // every offer it made, how each settled, its own recovery rows, and the
  // lines households chose to share with it. Nothing of another presenter's.
  // Clauses 46, 47 and 58. A person's standing protections. Out of §9 by the
  // same reasoning as the identity routes: who issues a mandate is the hub's
  // business and the root's, not this engine's. What is in the specification
  // is which changes need whose signature, and that is what runs here.
  // §16.3. The person's own copy of what settled for them. The engine reports
  // to it and asks it for the day's total; a deployment presenting both roles
  // reaches it in process and never over this route.
  // Clause 8, clause 43. The person's own copy of an offer made to them.
  // Clause 2. A key is neither role's: the root of identity is outside this
  // system and both roles verify signatures. It sat under `_presenter` until
  // 2026-09-11, where the name said a presenter's key and the contents were
  // everyone's, a person's included.
  if (parts[0] === "_disclosures" && method === "POST") {
    // §10a. Deployment plumbing, like a catalogue or a key: the specification
    // says who composes a disclosure and what happens when one is missing, and
    // routes none of it. **Nothing here reads an item.**
    const raw = strict(
      await body(request),
      ["merchant", "product", "version", "items", "contact", "signature"],
      "disclosure"
    );
    const itemsRaw = raw.items;
    if (!Array.isArray(itemsRaw)) {
      throw badRequest("malformed", "items must be an array of label and value");
    }
    const items = itemsRaw.map((entry, i) => {
      const item = strict(entry, ["label", "value"], `disclosure item ${i}`);
      return {
        label: requireString(item, "label", `disclosure item ${i}`),
        value: requireString(item, "value", `disclosure item ${i}`),
      };
    });
    engine.putDisclosure({
      merchant: requireString(raw, "merchant", "disclosure"),
      // §10a.5. Absent or null is the merchant's standing text.
      product: raw.product === undefined || raw.product === null ? null : requireString(raw, "product", "disclosure"),
      version: requireString(raw, "version", "disclosure"),
      items,
      // Question 72. Absent or null when the merchant gave none.
      contact: parseDisclosureContact(raw),
      signature: requireString(raw, "signature", "disclosure"),
    });
    return json({ ok: true }, 201);
  }

  if (parts[0] === "_identities" && method === "POST") {
    const raw = strict(await body(request), ["key", "public_key", "attested"], "identity");
    // §7.1. `attested` says an identity root endorsed this key. It is a
    // fixture flag here: who endorses a key is clause 2's root and not the
    // engine's business, and a conforming host reads it from that root.
    engine.registerIdentity(
      requireString(raw, "key", "identity"),
      requireString(raw, "public_key", "identity"),
      raw.attested === true
    );
    return json({ ok: true }, 201);
  }

  if (parts[0] === "households" && parts[2] === "offers" && method === "POST") {
    if (!reportAuthenticated(hub, request)) throw unauthenticatedReport("only the engine reports a decided offer to the person's copy");
    const household = segment(parts[1]!);
    const raw = strict(
      await body(request),
      ["id", "household", "presenter", "recorded_at", "offer"],
      "recorded offer"
    );
    if (requireString(raw, "household", "recorded offer") !== household) {
      throw badRequest("malformed", "the body names another household");
    }
    return json(
      engine.householdLedger.recordOffer({
        id: requireString(raw, "id", "recorded offer"),
        household,
        presenter: requireString(raw, "presenter", "recorded offer"),
        recorded_at: requireInteger(raw, "recorded_at", "recorded offer", 0),
        offer: raw.offer,
      }),
      201
    );
  }

  if (parts[0] === "households" && parts[2] === "settled") {
    const household = segment(parts[1]!);
    if (method === "POST" && parts.length === 4 && parts[3] === "reserve") {
      if (!reportAuthenticated(hub, request)) throw unauthenticatedReport("only the engine reserves a payer's daily capacity");
      const raw = strict(await body(request), ["offer", "household", "amount", "settled_at", "since", "ceiling"], "daily reservation");
      const claimed = requireString(raw, "household", "daily reservation");
      const at = Date.now(), day = 86_400_000, since = Math.floor(at / day) * day;
      const settled_at = requireInteger(raw, "settled_at", "daily reservation", 0);
      const amount = requireInteger(raw, "amount", "daily reservation", 1);
      const supplied = raw.ceiling === null ? null : requireInteger(raw, "ceiling", "daily reservation", 0);
      if (claimed !== household || raw.since !== since || Math.floor(settled_at / day) * day !== since ||
          !Number.isSafeInteger(amount) || (supplied !== null && !Number.isSafeInteger(supplied))) {
        throw badRequest("malformed", "invalid settlement day, household or amount");
      }
      const live = tightestDailyCeiling(engine.mandates.forHousehold(household), at);
      const ceiling = supplied === null ? live : live === null ? supplied : Math.min(live, supplied);
      return json(engine.householdLedger.reserveDaily({
        offer: requireString(raw, "offer", "daily reservation"), household, amount, settled_at, since, ceiling,
      }), 201);
    }
    if (parts.length !== 3) throw notFound("no settlement route");
    if (method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      if (!Number.isFinite(since)) {
        throw badRequest("malformed", "since is a timestamp in milliseconds");
      }
      return json({
        household,
        since,
        total: engine.householdLedger.totalSince(household, since),
      });
    }
    if (method === "POST") {
      if (!reportAuthenticated(hub, request)) throw unauthenticatedReport("only the engine reports a settlement to the person's day");
      const raw = strict(
        await body(request),
        ["offer", "household", "amount", "settled_at"],
        "settled"
      );
      if (requireString(raw, "household", "settled") !== household) {
        // The path names whose copy this is. A body that named another
        // household would write one person's settlement into another's day.
        throw badRequest("malformed", "the body names another household");
      }
      const offer = requireString(raw, "offer", "settled");
      const amount = requireInteger(raw, "amount", "settled", 0);
      if (roles.size === 1 && amount > 0 && !engine.householdLedger.hasDailyReservation(offer)) {
        throw conflict("daily_reservation_required", "no daily reservation exists for this settlement");
      }
      return json(engine.householdLedger.record({ offer, household, amount, settled_at: requireInteger(raw, "settled_at", "settled", 0) }), 201);
    }
  }

  if (parts[0] === "_node" && parts[1] === "mandates" && method === "POST") {
    const raw = strict(
      await body(request),
      [
        "id",
        "household",
        "ceiling_out_of_network",
        "ceiling_daily",
        "cooling_seconds",
        "co_signers",
        "lapses_at",
        "version",
        "signatures",
        "assertions",
      ],
      "mandate"
    );
    const coRaw = raw.co_signers;
    if (!Array.isArray(coRaw) || coRaw.some((k) => typeof k !== "string")) {
      throw badRequest("malformed", "co_signers must be an array of keys");
    }
    // §16. Absent is not zero. A missing ceiling_daily is no daily ceiling,
    // where 0 would refuse everything; a missing cooling_seconds is no
    // cooling, where 0 is the same behaviour by a different route.
    const optionalInteger = (field: string): number | null =>
      raw[field] === undefined || raw[field] === null
        ? null
        : requireInteger(raw, field, "mandate", 0);
    // §16.1. A key signs, or its passkey asserts. Either map may be absent;
    // both absent is caught where the key that is missing is named.
    const sigRaw = raw.signatures ?? {};
    if (typeof sigRaw !== "object" || sigRaw === null || Array.isArray(sigRaw)) {
      throw badRequest("malformed", "signatures is an object of key to signature");
    }
    const signatures: Record<string, string> = {};
    for (const [k, v] of Object.entries(sigRaw as Record<string, unknown>)) {
      if (typeof v !== "string") throw badRequest("malformed", `signature for ${k} is not a string`);
      signatures[k] = v;
    }
    const assertRaw = raw.assertions ?? {};
    if (typeof assertRaw !== "object" || assertRaw === null || Array.isArray(assertRaw)) {
      throw badRequest("malformed", "assertions is an object of key to assertion");
    }
    const assertions: Record<string, Assertion> = {};
    for (const [k, v] of Object.entries(assertRaw as Record<string, unknown>)) {
      assertions[k] = readAssertion(v, `mandate signature for ${k}`);
    }
    return json(
      engine.mandates.record({
        mandate: {
          id: requireString(raw, "id", "mandate"),
          household: requireString(raw, "household", "mandate"),
          ceiling_out_of_network: requireInteger(raw, "ceiling_out_of_network", "mandate", 0),
          ceiling_daily: optionalInteger("ceiling_daily"),
          cooling_seconds: optionalInteger("cooling_seconds"),
          co_signers: coRaw as string[],
          lapses_at: requireInteger(raw, "lapses_at", "mandate", 0),
          version: requireInteger(raw, "version", "mandate", 1),
        },
        signatures,
        assertions,
        keyOf: (key) => engine.publicKeyFor(key),
        relyingPartyId: engine.relyingPartyId,
        expectedOrigins: engine.assertionOrigins,
      }),
      201
    );
  }

  // §16.2, question 56. Whether a household has any mandate here, so that an
  // engine that is not this process can refuse an offer naming one it does not.
  if (parts[0] === "_node" && parts[1] === "mandates" && parts.length === 2 && method === "GET") {
    const household = url.searchParams.get("household");
    if (!household) throw badRequest("malformed", "household query parameter required");
    // One bit and not the rows, because a route should carry what its caller
    // needs and no more. **It defends nothing**: `GET /households/{id}/export`
    // already hands every mandate a household has to whoever asks, and a
    // presenter can read this bit by presenting under a label of its own and
    // reading the answer. What closes that read is question 41.
    // Question 60: and the tightest daily ceiling, which a gift's giver is
    // held to at settlement (§12, §16.3).
    // Question 65: and the tightest out-of-network ceiling, which a gift's
    // giver is held to at presentation (clause 46, §12).
    // Question 68, decided 2026-09-19: and the longest cooling window, and
    // the out-of-network ceiling now binds a household's own offers too,
    // whichever of its mandates they name (clause 47, §16.2, §16.5). The
    // route carries three protections and still not the rows.
    const held = engine.mandates.forHousehold(household);
    return json({
      has: held.length > 0,
      ceiling_daily: tightestDailyCeiling(held),
      ceiling_out_of_network: tightestOutOfNetworkCeiling(held),
      cooling_seconds: longestCooling(held),
    });
  }

  if (parts[0] === "_node" && parts[1] === "mandates" && parts[2] && method === "GET") {
    const m = engine.mandates.get(segment(parts[2]));
    if (!m) throw notFound(`no mandate ${parts[2]}`);
    return json(m);
  }

  if (parts[0] === "presenters" && parts[1] && parts[2] === "export" && method === "GET") {
    return json(exportMerchant(engine, segment(parts[1])));
  }

  if (parts[0] === "households" && parts[1] && parts[2] === "duplicate-check" && method === "POST") {
    const household = segment(parts[1]);
    const raw = strict(await body(request), ["product", "asked_by", "asked_from"], "duplicate check");
    const asked_by = requireString(raw, "asked_by", "duplicate check");
    const product = requireString(raw, "product", "duplicate check");
    const asked_from = requireString(raw, "asked_from", "duplicate check");
    if (!permissions.allows({ household, grantee: asked_by, field: "duplicate_check" })) {
      throw unprocessable(
        "no_grant",
        "the recipient alone decides whether this query runs, and has granted nothing to this giver"
      );
    }
    const answered = engine.hasBeenGiven(household, product);
    // The row is written before the answer is returned: a query that could be
    // asked without appearing in the record is a read of the list nobody sees.
    permissions.recordQuery({ household, asked_by, product, asked_from, answered });
    return json({ already_received: answered });
  }

  // §4.2. Who asked what, in the recipient's own record.
  if (parts[0] === "households" && parts[1] && parts[2] === "queries" && method === "GET") {
    return json({ queries: permissions.queriesFor(segment(parts[1])) });
  }

  if (parts[0] === "households" && parts[1] && parts[2] === "permissions") {
    const household = segment(parts[1]);
    if (method === "GET" && parts.length === 3) {
      // Clause 40. Always visible, revoked rows included.
      return json({ permissions: permissions.forHousehold(household) });
    }
    if (method === "POST" && parts.length === 3) {
      const raw = strict(
        await body(request),
        ["grantee", "scope", "purpose", "expires_at", "asked_from", "kind", "result_form"],
        "permission"
      );
      const scope = raw.scope;
      if (!Array.isArray(scope) || scope.some((f) => typeof f !== "string")) {
        throw badRequest("malformed", "scope must be an array of field names");
      }
      return json(
        permissions.grant({
          household,
          grantee: requireString(raw, "grantee", "permission"),
          scope: scope as string[],
          purpose: requireString(raw, "purpose", "permission"),
          expires_at: requireInteger(raw, "expires_at", "permission", 0),
          asked_from: requireString(raw, "asked_from", "permission"),
          kind: raw.kind === undefined ? undefined : (requireString(raw, "kind", "permission") as "party" | "computation"),
          result_form: raw.result_form === undefined ? undefined : requireString(raw, "result_form", "permission"),
        }),
        201
      );
    }
    if (method === "POST" && parts.length === 5 && parts[4] === "revoke") {
      // Clause 40. Each is revoked individually, and revoking appends.
      return json(permissions.revoke(household, parts[3]!));
    }
  }

  if (parts[0] === "households" && parts[1] && parts[2] === "export") {
    // Clause 43, through a hub that carries engine routes. The household signs
    // the moment it asks, and only then is its node handed over: the export
    // carries notes (clause 27) and permissions that no other carried read
    // does, so a hub may not answer it to anyone who knows the identifier.
    if (method === "POST") {
      const household = segment(parts[1]);
      const { at, sent } = await readSignedRequest(request, "this export");
      const generation = engine.householdSignatureGeneration(household);
      checkHouseholdSignature(engine, household, canonicalExport(household, engine.relyingPartyId, at, generation), at, sent);
      await engine.settleWhatOwesNothing(household);
      return json(exportNode(engine, recovery, permissions, engine.mandates, deliveries, household, Date.now(), hub.quotes));
    }
    // Clause 43. Everything the household holds, whatever a surface shows.
    if (method === "GET") {
      // §13.2, question 55. The segment is decoded, as it is on the import
      // beside it: a household identifier carries a colon, so a route that read
      // the raw segment answered for a household nobody has.
      const household = segment(parts[1]);
      // Question 62. What owes nothing is settled at nothing before it is
      // carried, so that a set whose cooling window has closed since it was
      // decided, or one that expired, moves as finished rather than staying
      // behind its reserve.
      await engine.settleWhatOwesNothing(household);
      return json(exportNode(engine, recovery, permissions, engine.mandates, deliveries, household, Date.now(), hub.quotes));
    }
  }

  // §14.3. A household leaves this host. Like every other route here, this one
  // authenticates nobody: the hub in front of it holds the member's signature
  // (§13.1), and a deployment that exposes the engine to anything else has
  // already given away the export beside it.
  if (parts[0] === "households" && parts[1] && parts[2] === "leave") {
    const household = segment(parts[1]);
    const leaveContext = { engine, recovery, permissions, mandates: engine.mandates, deliveries, approvals: hub.approvals, quotes: hub.quotes };
    if (method === "GET") {
      const generation = engine.householdSignatureGeneration(household);
      return json({ household, blockers: leaveBlockers(leaveContext, household, Date.now()), ...(generation === undefined ? {} : { generation }) });
    }
    if (method === "POST") {
      // §14.3. Over HTTP the household signs; the member API holds its own
      // signature and calls the library instead. Without this the hub in front
      // of the engine would delete any household anyone named.
      const { at, sent } = await readSignedRequest(request, "this deletion");
      checkLeaveSignature(leaveContext, household, at, sent);
      return json(leaveHost(leaveContext, household, Date.now()));
    }
  }

  if (parts[0] === "households" && parts[1] && parts[2] === "import") {
    // Clause 52. The receiving host of a move.
    if (method === "POST") {
      const body_ = (await body(request)) as NodeExport;
      // A /4 export predates question 46 and carries no `missing`; its rows
      // import with none, which is what it recorded.
      // A /5 export may carry no `confirmations`, which §14 did not name until
      // /6; an offer it does not name reads as unconfirmed (question 50).
      // A /6 export predates question 61 and carries no `payments` and no
      // `gifts_in_flight`; a giver's record of what it paid did not travel.
      // A /9 export predates question 70 and carries no `corrections`; its
      // settlements arrive uncorrected, which is what they were.
      // A /12 export predates D-1 and carries no `name`/`variant` on any
      // candidate or line; it reads exactly as an entry with no catalogue
      // name already does.
      if (!body_ || (body_.format !== EXPORT_FORMAT_VERSION && body_.format !== "valence-node/12" && body_.format !== "valence-node/11" && body_.format !== "valence-node/10" && body_.format !== "valence-node/9" && body_.format !== "valence-node/8" && body_.format !== "valence-node/7" && body_.format !== "valence-node/6" && body_.format !== "valence-node/5" && body_.format !== "valence-node/4")) {
        throw badRequest("malformed", "unknown export format");
      }
      if ((body_.format === EXPORT_FORMAT_VERSION || body_.format === "valence-node/12" || body_.format === "valence-node/11" || body_.format === "valence-node/9") && !Array.isArray(body_.carriage_quotes)) throw badRequest("malformed", "current archives must carry carriage_quotes");
      // §6.6, question 70. The same shape check the other registers get, and
      // stricter: a correction is a signed record, so every row has exactly
      // the fields the merchant signed and names the offer it is filed under.
      if ((body_.format === EXPORT_FORMAT_VERSION || body_.format === "valence-node/12" || body_.format === "valence-node/11") && body_.corrections === undefined) throw badRequest("malformed", "current archives must carry corrections");
      const arrivingCorrections = body_.corrections ?? {};
      if (arrivingCorrections === null || typeof arrivingCorrections !== "object" || Array.isArray(arrivingCorrections)) {
        throw badRequest("malformed", "corrections must map offer ids to lists of corrections");
      }
      for (const [offerId, list] of Object.entries(arrivingCorrections)) {
        if (!Array.isArray(list) || list.length === 0) throw badRequest("malformed", "each offer's corrections are a non-empty list");
        const ids = new Set<string>();
        for (const c of list as unknown[]) {
          const r = strict(c, ["id", "offer", "merchant", "amount", "kind", "note", "corrected_at", "signature"], "correction");
          requireString(r, "id", "correction"); requireString(r, "merchant", "correction"); requireString(r, "signature", "correction");
          requireInteger(r, "amount", "correction", 1); requireInteger(r, "corrected_at", "correction", 0);
          requireEnum(r, "kind", "correction", CORRECTION_KINDS);
          if (typeof r.note !== "string" || r.note.length > 500) throw badRequest("malformed", "correction: note must be a string of at most 500 characters");
          if (r.offer !== offerId) throw badRequest("malformed", `a correction filed under ${offerId} names ${String(r.offer)}`);
          if (ids.has(r.id as string)) throw badRequest("malformed", `corrections for ${offerId} name ${String(r.id)} twice`);
          ids.add(r.id as string);
        }
      }
      // §6.6a. Required from /12. An older archive carries none, and its
      // corrections arrive with no record that a refund came back; one that
      // does carry the field is held to the same rules as a current one, as
      // `corrections` is.
      const returnsRaw = (body_ as { correction_returns?: unknown }).correction_returns;
      if ((body_.format === EXPORT_FORMAT_VERSION || body_.format === "valence-node/12") && returnsRaw === undefined) throw badRequest("malformed", "current archives must carry correction_returns");
      const arrivingReturns = (returnsRaw ?? {}) as Record<string, CorrectionReturn[]>;
      if (arrivingReturns === null || typeof arrivingReturns !== "object" || Array.isArray(arrivingReturns)) {
        throw badRequest("malformed", "correction_returns must map offer ids to lists of records");
      }
      for (const [offerId, list] of Object.entries(arrivingReturns)) {
        if (!Array.isArray(list) || list.length === 0) throw badRequest("malformed", "each offer's correction_returns are a non-empty list");
        const seen = new Set<string>();
        for (const x of list as unknown[]) {
          const r = strict(x, ["correction", "offer", "merchant", "state", "note", "at", "signature"], "return");
          requireString(r, "correction", "return"); requireString(r, "merchant", "return"); requireString(r, "signature", "return");
          requireEnum(r, "state", "return", RETURN_STATES);
          if (!Number.isSafeInteger(requireInteger(r, "at", "return", 0))) throw badRequest("malformed", "return: at must be a safe integer");
          if (typeof r.note !== "string" || r.note.length > 500) throw badRequest("malformed", "return: note must be a string of at most 500 characters");
          if (r.offer !== offerId) throw badRequest("malformed", `a return filed under ${offerId} names ${String(r.offer)}`);
          const key = `${r.correction as string}\n${r.state as string}`;
          if (seen.has(key)) throw badRequest("malformed", `returns for ${offerId} name ${String(r.state)} for ${String(r.correction)} twice`);
          seen.add(key);
        }
      }
      const arrivingQuotes = body_.carriage_quotes ?? [];
      if (!Array.isArray(arrivingQuotes)) throw badRequest("malformed", "carriage_quotes must be a list");
      if (arrivingQuotes.length && !hub.quotes) throw unprocessable("unsupported_carriage_quotes", "this host cannot retain digital quotations");
      hub.quotes?.checkRows(arrivingQuotes);
      const moving = segment(parts[1]);
      // §13.2, question 55. The identifier on the path is a household's key,
      // and every offer and mandate this body carries names a mandate of that
      // household's. An import does not pass through `createOffer`, so without
      // this the shape holds for an offer made here and not for one that
      // arrived, and a decided set that arrived would go on being verified
      // against whatever key its mandate's name resolved to.
      if (!isHouseholdName(moving)) {
        throw unprocessable("name_is_not_the_key", `${moving} is not a household identifier`);
      }
      // §14.2, question 50. A confirmation names an offer this import carries.
      // Unscoped, a body carrying only `confirmations` put a token on an offer
      // the host already held, which unlocked the withdrawal §16.5 refuses and
      // let the captured signature decide the set again. Checked before any
      // write. Measured by a refutation pass on 2026-09-15.
      for (const field of LISTS_A_NODE_CARRIES) {
        const v = (body_ as Record<string, unknown>)[field];
        if (v !== undefined && (!Array.isArray(v) || v.some((row) => !row || typeof row !== "object"))) {
          throw badRequest("malformed", `${field} must be a list of rows`);
        }
      }
      // A persistent store writes a row to memory and then binds its key to
      // SQLite, so a key that is not a string fails after the row is already
      // in memory: a partial import on every deployment that keeps a disk and
      // on none of the suites, which run in memory. Measured by a refutation
      // pass on 2026-09-15 with `settlements: [{ offer: { a: 1 } }]`.
      for (const [field, key] of ROW_KEYS) {
        for (const row of ((body_ as Record<string, unknown>)[field] as Record<string, unknown>[] | undefined) ?? []) {
          const id = row[key];
          if (typeof id !== "string" || !id || !id.isWellFormed()) {
            throw badRequest("malformed", `each row of ${field} needs a string ${key}`);
          }
        }
      }
      for (const o of body_.offers ?? []) {
        if (!Array.isArray(o.candidates) || o.candidates.some((c) => !c || typeof c !== "object")) {
          throw badRequest("malformed", "an offer's candidates must be a list of rows");
        }
        // §13.2, question 55.
        if (typeof o.mandate !== "string" || householdOfMandate(o.mandate) !== moving) {
          throw unprocessable("name_is_not_the_key", `offer ${o.id} names a mandate that is not this household's`);
        }
        // D-1. Optional, and where present the same text and length rule the
        // catalogue enforces at publication (SPEC §3): a moved candidate is
        // not re-verified against a signature, so a display field arriving
        // from an import gets the same shape check a fresh one gets.
        for (const c of o.candidates as Record<string, unknown>[]) {
          for (const [key, max] of [["name", CATALOGUE_NAME_MAX], ["variant", CATALOGUE_VARIANT_MAX]] as const) {
            const value = c[key];
            if (value === undefined) continue;
            if (typeof value !== "string" || value === "" || [...value].length > max) {
              throw badRequest("malformed", `offer ${String(o.id)}: candidate ${key} must be a non-empty string of at most ${max} Unicode code points`);
            }
          }
        }
      }
      // D-1. The same rule for a settlement's lines.
      for (const s of body_.settlements ?? []) {
        for (const l of (s.lines ?? []) as Record<string, unknown>[]) {
          for (const [key, max] of [["name", CATALOGUE_NAME_MAX], ["variant", CATALOGUE_VARIANT_MAX]] as const) {
            const value = l[key];
            if (value === undefined) continue;
            if (typeof value !== "string" || value === "" || [...value].length > max) {
              throw badRequest("malformed", `settlement ${String(s.offer)}: line ${key} must be a non-empty string of at most ${max} Unicode code points`);
            }
          }
        }
      }
      for (const [field, key] of MERGED_KEYS) {
        const seen = new Set<string>();
        for (const row of ((body_ as Record<string, unknown>)[field] as Record<string, unknown>[] | undefined) ?? []) {
          const id = row[key];
          if (typeof id !== "string" || !id) {
            throw badRequest("malformed", `each row of ${field} needs a string ${key}`);
          }
          // §14.2, question 52. One body naming a row twice wrote both, and a
          // revoked permission beside a live copy of itself reads as revoked
          // and goes on granting. Measured by a refutation pass on 2026-09-15.
          if (seen.has(id)) throw badRequest("malformed", `${field} names ${id} twice`);
          seen.add(id);
        }
      }
      // Clause 9, §14.2. A grant that arrives by a move meets what `grant`
      // asks of one made here: an aggregate for a computation, no result form
      // for a party, and never the household as its own grantee (clause 38).
      for (const g of body_.permissions ?? []) {
        if (typeof g.expires_at !== "number" || typeof g.grantee !== "string" || !g.grantee) {
          throw badRequest("malformed", "a permission needs a grantee and an expiry");
        }
        if (!Array.isArray(g.scope) || g.scope.length === 0 || g.scope.some((f) => typeof f !== "string")) {
          throw badRequest("malformed", "scope must name at least one field");
        }
        if (g.kind !== undefined && g.kind !== "party" && g.kind !== "computation") {
          throw badRequest("malformed", "a grant is to a party or a computation");
        }
        if (g.grantee === moving) throw unprocessable("own_agent", "the household's own agent is the default recipient, not a grantee");
        if (g.kind === "computation") {
          if (g.result_form !== "aggregate") throw unprocessable("no_result_form", "a computation across nodes returns an aggregate and nothing else");
        } else if (g.result_form !== null && g.result_form !== undefined) {
          throw unprocessable("result_form_on_party", "a result form belongs to a computation across nodes, not to a party reading a field");
        }
      }
      for (const e of body_.lineage ?? []) {
        const strings = [e.from, e.to, e.product, e.merchant, e.maker, e.occasion, e.receipt, e.signature];
        if (strings.some((v) => typeof v !== "string") || !LINEAGE_KINDS.includes(e.kind)) {
          throw badRequest("malformed", "an edge's fields are strings and its kind is one of the four");
        }
      }
      for (const m of body_.mandates ?? []) {
        if (!m || !Array.isArray(m.co_signers)) throw badRequest("malformed", "a mandate's co_signers must be a list");
      }
      for (const c of body_.collections ?? []) {
        if (!c || !Array.isArray(c.returned) || !Array.isArray(c.consumed) || (c.missing !== undefined && !Array.isArray(c.missing))) {
          throw badRequest("malformed", "a collection's lines must be lists");
        }
      }
      // §16.5, question 68. The same shape check as `confirmations` below,
      // for the same reason: a store binds a key it was handed, and a value
      // that is not a record leaves a decided set holding something no read
      // can use.
      const protections = body_.decided_protections;
      if (
        protections !== undefined &&
        (protections === null || typeof protections !== "object" || Array.isArray(protections) ||
          Object.values(protections).some((v) => !v || typeof v !== "object" || Array.isArray(v) || typeof (v as { at?: unknown }).at !== "number"))
      ) {
        throw badRequest("malformed", "decided_protections must map offer ids to what each set was decided under");
      }
      const shaped = body_.confirmations;
      if (
        shaped !== undefined &&
        (shaped === null || typeof shaped !== "object" || Array.isArray(shaped) ||
          Object.values(shaped).some((v) => !Array.isArray(v) || v.some((t) => typeof t !== "string")))
      ) {
        throw badRequest("malformed", "confirmations must map offer ids to lists of tokens");
      }
      // §14.2 and §6.4, question 57, decided 2026-09-18 and rebuilt 2026-09-19.
      // **What still has money to move stays at the host that holds its
      // reserve**, with every row that names it, and the answer names what was
      // left. The first build refused an offer arriving in progress, and a third
      // refutation pass measured the cost: one presented offer refused the
      // whole move, so a household with a weekly box could not move at all, and
      // the same reasoning reached every decided offer not yet settled. The
      // worst case was a box awaiting its statement: it moved, the statement
      // was refused `no_reservation` at the new host, and that presenter's next
      // box was refused there for good. **The block is per host now**, which is
      // the cost of this shape: a presenter can deliver at the new host while
      // an unsigned statement waits at the old one.
      for (const quote of arrivingQuotes) if (!(body_.offers ?? []).some(o => o.id === quote.offer && o.binding === "digital")) throw unprocessable("unscoped_carriage_quote", "a quotation must name a carried digital offer");
      const collectionOf = new Map((body_.collections ?? []).map((c) => [c.offer, c]));
      const leftBehind = (body_.offers ?? []).filter((o) => moneyStillToMove(o, collectionOf.get(o.id))).map((o) => o.id);
      if (leftBehind.length) {
        const behind = new Set(leftBehind);
        const behindCandidates = new Set((body_.offers ?? []).filter((o) => behind.has(o.id)).flatMap((o) => o.candidates.map((c) => c.id)));
        body_.offers = (body_.offers ?? []).filter((o) => !behind.has(o.id));
        body_.settlements = (body_.settlements ?? []).filter((r) => !behind.has(r.offer));
        body_.collections = (body_.collections ?? []).filter((r) => !behind.has(r.offer));
        body_.deliveries = (body_.deliveries ?? []).filter((r) => !behind.has(r.offer));
        body_.carriage_quotes = arrivingQuotes.filter(r => !behind.has(r.offer));
        body_.notes = (body_.notes ?? []).filter((r) => !behindCandidates.has(r.candidate));
        if (body_.confirmations) for (const id of leftBehind) delete body_.confirmations[id];
        if (body_.decided_protections) for (const id of leftBehind) delete body_.decided_protections[id];
        for (const id of leftBehind) delete arrivingCorrections[id];
        for (const id of leftBehind) delete arrivingReturns[id];
      }
      const carried = new Set((body_.offers ?? []).map((o) => o.id));
      for (const id of Object.keys(body_.confirmations ?? {})) {
        if (!carried.has(id)) {
          throw unprocessable("unscoped_confirmation", `a confirmation names ${id}, which this import does not carry`);
        }
      }
      // §14.2, question 52. Bound to the offers this body carries, exactly as
      // the register above is: unscoped, a body of nothing but
      // `decided_protections` would put a window on an offer the host already
      // holds, and the window is what `DELETE /offers/{id}/decisions` is open
      // inside.
      // §6.6, §14.2, question 52. Bound to the offers this body carries, as
      // every register is: unscoped, a body of nothing but corrections would
      // lower a bill the host already holds without its merchant's rail.
      for (const id of Object.keys(arrivingCorrections)) {
        if (!carried.has(id)) {
          throw unprocessable("unscoped_correction", `a correction names ${id}, which this import does not carry`);
        }
      }
      // §6.6a. A return record names an offer and a correction this body
      // carries: unscoped, a body of nothing but returns would tell a
      // household a refund it received never arrived, or the reverse.
      for (const [id, list] of Object.entries(arrivingReturns)) {
        if (!carried.has(id)) {
          throw unprocessable("unscoped_return", `a return record names ${id}, which this import does not carry`);
        }
        const carriedCorrections = new Set((arrivingCorrections[id] ?? []).map((c) => c.id));
        for (const r of list) {
          if (!carriedCorrections.has(r.correction)) {
            throw unprocessable("unscoped_return", `a return record names correction ${r.correction} on ${id}, which this import does not carry`);
          }
        }
      }
      for (const id of Object.keys(body_.decided_protections ?? {})) {
        if (!carried.has(id)) {
          throw unprocessable("unscoped_protections", `a record of what a set was decided under names ${id}, which this import does not carry`);
        }
      }
      // §14.2, question 51. Every refusal the rows below can give is decided
      // here, before the first write. The route wrote in order and stopped at
      // the first refusal, so a move refused at an edge kept its offers, lost
      // its collections and mandates, and could not be retried because those
      // offers were now held. An edge whose giver's key this host has not
      // attested is enough to refuse, so that happened with nobody at fault.
      // §14.2, `valence-node/11`. The keys the carried edges verify with. Each
      // is checked against its own name before anything uses it, so a forged
      // entry names itself and is refused; they are registered in the write
      // phase below, because a refused import writes nothing.
      const suppliedKeys: Record<string, string> = {};
      const keysRaw = (body_ as { keys?: unknown }).keys;
      if (keysRaw !== undefined) {
        if (typeof keysRaw !== "object" || keysRaw === null || Array.isArray(keysRaw)) {
          throw badRequest("malformed", "keys is a map from a key's name to its public key");
        }
        for (const [name, pem] of Object.entries(keysRaw as Record<string, unknown>)) {
          if (typeof pem !== "string") throw badRequest("malformed", `the key of ${name} is not a string`);
          // A name that is not the hash of a key proves nothing about the key
          // sent under it, so it is refused rather than trusted.
          let named: string | undefined;
          try { named = nameOf(pem); } catch { named = undefined; }
          if (!claimsToBeAKey(name) || named !== name) throw unprocessable("name_is_not_the_key", `${name} is not the name of the key it arrives with`);
          suppliedKeys[name] = pem;
        }
      }
      engine.checkImport(body_.offers ?? [], moving, body_.lineage ?? [], suppliedKeys);
      deliveries.checkRows(body_.deliveries ?? []);
      // §14.2, question 59. An offer this host holds exactly as it arrives has
      // been carried already, and so have its rows: each must match what this
      // host holds, and one that differs, or one this host does not hold, is
      // refused as the offer would be. Without this an import that repeats an
      // offer could put a settlement on a withdrawn set, a note in the
      // household's hand, or a confirmation token beside a held one, none of
      // which the household made here. A delivery is the exception: its
      // status moves as the parcel does, so only the carriage the household
      // was shown and the code are compared, and the host keeps its own row.
      const alreadyHere = new Set((body_.offers ?? []).filter((o) => engine.alreadyCarried(o)).map((o) => o.id));
      for (const quote of body_.carriage_quotes ?? []) if (alreadyHere.has(quote.offer) && !isDeepStrictEqual(hub.quotes?.find(quote.offer), quote)) throw conflict("bad_state", "a carried offer cannot acquire a quotation by re-import");
      if (alreadyHere.size) {
        const heldCandidates = new Set((body_.offers ?? []).filter((o) => alreadyHere.has(o.id)).flatMap((o) => o.candidates.map((c) => c.id)));
        const differs = (what: string, id: string) =>
          conflict("bad_state", `${what} ${id} differs from what this host holds, and an import does not change it`);
        for (const s_ of body_.settlements ?? []) {
          if (alreadyHere.has(s_.offer) && !isDeepStrictEqual(engine.settlement(s_.offer), s_)) throw differs("settlement for", s_.offer);
        }
        for (const n of body_.notes ?? []) {
          if (heldCandidates.has(n.candidate) && !engine.notesFor(n.candidate).some((h) => isDeepStrictEqual(h, n))) throw differs("note on", n.candidate);
        }
        for (const c of body_.collections ?? []) {
          if (!alreadyHere.has(c.offer)) continue;
          const held = engine.recoveries.for(c.offer);
          const arriving = { ...c, missing: c.missing ?? [], missing_notes: c.missing_notes ?? {} };
          if (!held || !isDeepStrictEqual(held, arriving)) throw differs("collection for", c.offer);
        }
        for (const d of body_.deliveries ?? []) {
          if (!alreadyHere.has(d.offer)) continue;
          const held = deliveries.find(d.offer);
          if (!held || held.carriage !== d.carriage || held.code !== d.code) throw differs("delivery for", d.offer);
        }
        const heldTokens = engine.confirmationsFor([...alreadyHere]);
        for (const id of alreadyHere) {
          const tokens = body_.confirmations?.[id];
          if (tokens && tokens.some((t) => !(heldTokens[id] ?? []).includes(t))) throw differs("confirmation for", id);
        }
        // Nothing of an offer already carried is written again.
        body_.settlements = (body_.settlements ?? []).filter((r) => !alreadyHere.has(r.offer));
        body_.collections = (body_.collections ?? []).filter((r) => !alreadyHere.has(r.offer));
        body_.deliveries = (body_.deliveries ?? []).filter((r) => !alreadyHere.has(r.offer));
        body_.notes = (body_.notes ?? []).filter((r) => !heldCandidates.has(r.candidate));
        for (const id of alreadyHere) {
          const arriving = body_.decided_protections?.[id];
          if (arriving && !isDeepStrictEqual(engine.protectionsOf(id), arriving)) throw differs("record of what was decided for", id);
        }
        if (body_.confirmations) for (const id of alreadyHere) delete body_.confirmations[id];
        if (body_.decided_protections) for (const id of alreadyHere) delete body_.decided_protections[id];
        // §6.6. A carried offer's corrections are compared whole: a host may
        // have appended one after the move, and an import does not add or
        // remove any.
        for (const id of alreadyHere) {
          const arriving = arrivingCorrections[id];
          if (arriving && !isDeepStrictEqual(engine.correctionsFor(id), arriving)) throw differs("corrections for", id);
          delete arrivingCorrections[id];
          // §6.6a. The same for what became of them.
          const arrivingR = arrivingReturns[id];
          if (arrivingR && !isDeepStrictEqual(engine.returnsFor(id), arrivingR)) throw differs("correction returns for", id);
          delete arrivingReturns[id];
        }
      }
      // §6.6. Every correction that will be written meets what one appended
      // here does, against the settlement this body carries for its offer and
      // the carriage its delivery row signed.
      for (const [id, list] of Object.entries(arrivingCorrections) as [string, Correction[]][]) {
        const settlement = (body_.settlements ?? []).find((r) => r.offer === id);
        if (!settlement) throw unprocessable("correction_without_settlement", `a correction names ${id}, whose settlement this import does not carry`);
        const carriage = (body_.deliveries ?? []).find((d) => d.offer === id)?.carriage ?? null;
        list.forEach((c, i) => engine.checkCorrection(c, settlement, carriage, list.slice(0, i)));
      }
      // §6.6a. Every return record that will be written meets what one
      // appended here does, against the corrections this body carries.
      for (const [id, list] of Object.entries(arrivingReturns)) {
        const corrections = arrivingCorrections[id] ?? [];
        list.forEach((r, i) => {
          const correction = corrections.find((c) => c.id === r.correction)!;
          engine.checkReturn(r, correction, list.slice(0, i));
        });
      }
      // §14.2, question 52. Every row names the household on the path or an
      // offer this body carries, and none replaces a row the host holds. Only
      // offers and edges were bound before, so an import posted under one
      // household replaced another's mandate, emptying its co-signers and
      // lifting its ceiling, overwrote another's settlement, appended notes to
      // another's candidates, and planted a delivery at any carriage for an
      // offer not yet held. Measured by a refutation pass on 2026-09-15.
      const carriedCandidates = new Set((body_.offers ?? []).flatMap((o) => o.candidates.map((c) => c.id)));
      const notCarried = (what: string, id: string) =>
        unprocessable("wrong_household", `${what} ${id} names no offer this import carries`);
      for (const s_ of body_.settlements ?? []) if (!carried.has(s_.offer)) throw notCarried("settlement for", s_.offer);
      for (const n of body_.notes ?? []) if (!carriedCandidates.has(n.candidate)) throw notCarried("note on", n.candidate);
      for (const c of body_.collections ?? []) if (!carried.has(c.offer)) throw notCarried("collection for", c.offer);
      for (const d of body_.deliveries ?? []) if (!carried.has(d.offer)) throw notCarried("delivery for", d.offer);
      const seenMandates = new Set<string>();
      const taken = new Set<string>((body_.mandates ?? []).map((m) => m.id));
      for (const m of body_.mandates ?? []) {
        if (m.household !== moving) {
          throw unprocessable("wrong_household", `mandate ${m.id} belongs to ${m.household}`);
        }
        // The same mandate arriving again is not a change, which is what a hub
        // that recorded the mandate before the node moved would send.
        // §16.1. A move carries no signatures, so the host keeps whichever of
        // the two it holds is the tighter, and refuses nothing: refusing here
        // would let a mandate that arrived first block the household's move.
        // The same shapes `record` requires of a mandate recorded here, so a
        // move cannot carry a lapse of -5, a version of 1.5 or a missing
        // ceiling that every later read then trips over.
        const whole = (v: unknown, min: number, nullable = false) =>
          (nullable && (v === null || v === undefined)) || (typeof v === "number" && Number.isInteger(v) && v >= min);
        if (
          !whole(m.lapses_at, 0) || !whole(m.version, 1) ||
          !whole(m.ceiling_out_of_network, 0) || !whole(m.ceiling_daily, 0, true) ||
          !whole(m.cooling_seconds, 0, true) || m.co_signers.some((k) => typeof k !== "string")
        ) {
          throw badRequest("malformed", "a mandate's ceilings, window, lapse and version are whole numbers");
        }
        // §13.2, question 55. A mandate's identifier is its household's with a
        // label, so a row that does not begin with the path's household is not
        // this household's mandate whatever its `household` field says.
        if (householdOfMandate(m.id) !== moving) {
          throw unprocessable("name_is_not_the_key", `mandate ${m.id} is not this household's`);
        }
        // §16.1. A co-signer's name is a key, here as where one is recorded: a
        // loosening of an arriving mandate is checked against whatever key is
        // registered under the name it carries.
        for (const k of m.co_signers) {
          if (!isHouseholdName(k as string)) {
            throw unprocessable("name_is_not_the_key", `co-signer ${k} is not a key`);
          }
        }
        if (seenMandates.has(m.id)) throw badRequest("malformed", `mandates names ${m.id} twice`);
        seenMandates.add(m.id);
        // §14.2, question 56. A claim counts as held here: it is a row under
        // this identifier, and a claim under one household must not be
        // replaced by a claim under another any more than a mandate may.
        const held = engine.mandates.get(m.id) ?? engine.mandates.claimFor(m.id);
        // §16.1. A mandate does not change hands, which `record` refuses and
        // this route did not: an import under one household named another's
        // mandate id with tighter values and took the mandate with it, after
        // which the household's own record was refused as the wrong household.
        // Measured by a refutation pass on 2026-09-15.
        if (held && held.household !== m.household) {
          throw conflict("bad_state", `mandate ${m.id} belongs to ${held.household} on this host`);
        }
        // §16.1, §14.2. A held mandate is not replaced at all. Taking the
        // tighter of the two read well and froze a household out: every value
        // of `{ceiling 0, lapse 1, co_signers + a key nobody holds}` is a
        // tightening, so it was taken unsigned, and undoing it is a loosening
        // that needs the signature of a key `keyOf` never resolves. Measured
        // by a refutation pass on 2026-09-15. A tightening made on another
        // host does not travel, which is the cost of the rule; the household
        // records it here with the signatures §16.1 asks for.
        if (held) taken.delete(m.id);
      }
      // §12, §14, question 61. A giver's payments carry an amount and a
      // receipt and nothing a later read trips over; the gifts still in flight
      // are named, and nothing is written for them.
      for (const p_ of body_.payments ?? []) {
        if (typeof p_.presenter !== "string" || typeof p_.receipt !== "string" ||
            !Number.isSafeInteger(p_.settled_at) || p_.settled_at < 0 || !Number.isSafeInteger(p_.charged) || p_.charged < 0) {
          throw badRequest("malformed", "a payment names its presenter and receipt, and its moment and amount are whole numbers");
        }
      }
      const inFlight = body_.gifts_in_flight;
      if (inFlight !== undefined && (!Array.isArray(inFlight) || inFlight.some((id) => typeof id !== "string" || !id))) {
        throw badRequest("malformed", "gifts_in_flight must be a list of offer ids");
      }
      for (const r of body_.recoveries ?? []) {
        if (r.household !== moving) {
          throw unprocessable("wrong_household", `recovery ${r.id} belongs to ${r.household}`);
        }
      }
      // §14.2, question 53. The writes stand together or not at all. Every
      // refusal is decided above, and what can still fail here is the store
      // itself: a locked database, a full disk, a process killed between two
      // rows. Written a statement at a time, any of those left a move half
      // written, its offers held and its collections and mandates lost.
      atomically(() => {
        const register = body_.confirmations ?? {};
        for (const offer of body_.offers ?? []) {
          engine.importOffer(offer, moving);
          // §10.5. Without this a move resets the one-use rule, and a confirmation
          // captured on the sending host decides the moved offer on this one.
          // Measured 2026-09-11 before the field existed.
          if (Object.hasOwn(register, offer.id)) {
            engine.importConfirmations({ [offer.id]: register[offer.id]! });
          }
        }
        engine.importDecidedProtections(body_.decided_protections ?? {});
        engine.importCorrections(arrivingCorrections);
        engine.importReturns(arrivingReturns);
        for (const s_ of body_.settlements ?? []) engine.importSettlement(s_);
        for (const n of body_.notes ?? []) engine.importNote(n);
        // The keys first: an edge is written only after the key it verifies
        // with is here, and a key this host already holds is left as it is.
        for (const [name, pem] of Object.entries(suppliedKeys)) {
          if (engine.publicKeyFor(name) === undefined) engine.registerIdentity(name, pem);
        }
        for (const e of body_.lineage ?? []) engine.importEdge(e, moving);
        engine.importReceipts(moving, body_.receipts ?? []);
        engine.importPayments(moving, body_.payments ?? []);
        // Until 2026-09-09 the loop stopped above. The export already carried the
        // recovery log, and this end dropped it; the ledger, the queries and the
        // mandates were in neither end. A member who moved kept their offers and
        // arrived with no ceiling, no co-signers, no lapse, no permissions and no
        // record of who had recovered their node, while every probe stayed green
        // because none of them asked.
        recovery.importLog(moving, body_.recoveries ?? []);
        // §6.5, §11. What the route found in each physical box. Without it the
        // moved offers keep their `consumed` valences and the receiving host has
        // no record that a collection happened, so the block of §6.5 lifts on
        // the move and the household's next box comes with a statement unsigned.
        // Measured by a refutation pass on 2026-09-12.
        engine.recoveries.importRows(body_.collections ?? []);
        permissions.importFor(moving, body_.permissions ?? [], body_.queries ?? []);
        for (const m of body_.mandates ?? []) if (taken.has(m.id)) engine.mandates.importMandate(m);
        deliveries.importRows(body_.deliveries ?? []);
        hub.quotes?.importRows(body_.carriage_quotes ?? []);
      });
      // Question 61. A gift this household pays for stays where its reserve
      // is, as its own offers do, and the answer names it with them.
      return json({ imported: true, left_behind: [...new Set([...leftBehind, ...(inFlight ?? [])])] }, 201);
    }
  }

  if (parts[0] === "households" && parts[1] && parts[2] === "recoveries") {
    // Clause 53. The log a person reads after being locked out.
    if (method === "GET") {
      return json({ recoveries: recovery.logFor(segment(parts[1])) });
    }
    if (method === "POST") {
      const raw = strict(await body(request), ["by"], "recovery");
      try {
        return json(
          recovery.recover({
            household: segment(parts[1]),
            by: requireString(raw, "by", "recovery"),
          }),
          201
        );
      } catch (err) {
        throw conflict("recovery_refused", (err as Error).message);
      }
    }
  }

  if (
    parts[0] === "households" &&
    parts[2] === "receipts" &&
    method === "GET" &&
    parts[1]
  ) {
    // §7.6. The fact of receipt, and nothing else.
    return json({ receipts: engine.receiptsFor(segment(parts[1])) });
  }

  // §9.1. /segments, /broadcast, /discounts, /ratings, /events/track are not
  // registered above and are not special-cased here. They are absent for the
  // same reason any other unrouted path is.
  return json(
    { error: "no_such_route", message: `${method} ${path} is not a route` },
    404
  );
}
