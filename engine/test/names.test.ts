import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { CONFIG_VERSION, HOUR, HOUSEHOLD, MANDATE, MANDATE_PAIR, decideSigned, houseFor, makeEngine, presentGift, withdrawSigned} from "./helpers.js";
import { canonicalMandate } from "../src/hub/mandates.js";
import { canonicalGift } from "../src/shared/gift.js";
import { householdOfMandate, isHouseholdName, nameOf } from "../src/common/names.js";
import { createApp } from "../src/http.js";
import { exportNode } from "../src/hub/node.js";
import { ApprovalDesk } from "../src/hub/approval.js";
import { DeliveryRegister } from "../src/hub/delivery.js";
import { RecoveryRegister } from "../src/hub/node.js";
import { PermissionLedger } from "../src/hub/permissions.js";
import { Registry } from "../src/shared/registry.js";

/**
 * §13.2, question 55, decided 2026-09-16. A name a signature is checked
 * against is the key. What this replaces is a registry where a name was free,
 * global and permanent, so whoever registered a household's name first held
 * the key its mandates and its decided sets were checked against.
 */
describe("§13.2, question 55: a name is its key", () => {
  const pemOf = (k: KeyObject) => k.export({ type: "spki", format: "pem" }).toString();

  test("a name is the same for every kind of key the verifier reaches, and does not read the PEM's whitespace", () => {
    // §10.5 verifies ed25519, ECDSA and RSA, which is why the name commits to
    // the key by hash rather than carrying it: a `did:key` with an RSA key
    // inside is about 380 characters in every path and every export.
    const pairs = [
      generateKeyPairSync("ed25519"),
      generateKeyPairSync("ec", { namedCurve: "prime256v1" }),
      generateKeyPairSync("ec", { namedCurve: "secp384r1" }),
      generateKeyPairSync("rsa", { modulusLength: 2048 }),
    ];
    for (const { publicKey } of pairs) {
      const pem = pemOf(publicKey);
      const name = nameOf(pem);
      expect(name.length).toBe(47);
      expect(isHouseholdName(name)).toBe(true);
      // The DER is re-exported before it is hashed, so a PEM that was folded
      // differently on the way is the same key with the same name.
      expect(nameOf(pem.replace(/\n/g, "\r\n").trim() + "\n")).toBe(name);
    }
  });

  test("a name that is not the encoding of 32 bytes is not a household", () => {
    // NOTE (mutation check, 2026-09-16): household_name_not_canonical. §13.2.
    // The last character carries four bits of digest and two that must be
    // zero, so a name that decodes and does not encode back to itself is one
    // no key has and two of them could stand for one household.
    const canonical = "key:" + "A".repeat(43);
    expect(isHouseholdName(canonical)).toBe(true);
    expect(Buffer.from(canonical.slice(4), "base64url").toString("base64url")).toBe(canonical.slice(4));
    for (const tail of ["B", "C", "F", "R", "x", "9"]) {
      const name = "key:" + "A".repeat(42) + tail;
      expect([tail, isHouseholdName(name)]).toEqual([tail, false]);
      expect([tail, householdOfMandate(`${name}.1`)]).toEqual([tail, undefined]);
    }
  });

  test("a mandate names its household and nothing else", () => {
    expect(householdOfMandate(MANDATE)).toBe(HOUSEHOLD);
    expect(householdOfMandate(HOUSEHOLD)).toBeUndefined();
    expect(householdOfMandate(`${HOUSEHOLD}.`)).toBeUndefined();
    expect(householdOfMandate(`${HOUSEHOLD}.a.b`)).toBeUndefined();
    expect(householdOfMandate("mandate-1")).toBeUndefined();
  });

  test("a `key:` name is refused for a key it does not name", () => {
    // NOTE (mutation check, 2026-09-16): identity_name_unchecked stops
    // comparing. This assertion failed with a registration: the squat the
    // whole question is about.
    const { engine } = makeEngine();
    const { publicKey } = generateKeyPairSync("ed25519");
    expect(() => engine.registerIdentity(HOUSEHOLD, pemOf(publicKey)))
      .toThrow(expect.objectContaining({ code: "name_is_not_the_key" }));
    // A key that does not parse has no name, which is the same refusal.
    expect(() => engine.registerIdentity(HOUSEHOLD, "not a key"))
      .toThrow(expect.objectContaining({ code: "name_is_not_the_key" }));
    // A name that claims nothing is still the registry's to hand out: a
    // presenter's and a giver's stay first-come under §5.2's limit.
    expect(() => engine.registerIdentity("merchant-2", pemOf(publicKey))).not.toThrow();
    // NOTE (mutation check, 2026-09-16): identity_pem_text_compared. The same
    // key folded differently answered `409 identity_exists`, so a party that
    // knew a household's public key could file it re-wrapped and the
    // household's own enrolment then failed. Found by a review pass.
    const folded = pemOf(publicKey).replace(/\n/g, "\r\n");
    expect(() => engine.registerIdentity("merchant-2", folded)).not.toThrow();
    expect(() => engine.registerIdentity("merchant-2", pemOf(generateKeyPairSync("ed25519").publicKey)))
      .toThrow(expect.objectContaining({ code: "identity_exists" }));
    // NOTE (mutation check, 2026-09-16): identity_junk_pem_overwrites. A PEM
    // that does not parse has no key, and comparing keys made two such equal
    // to each other, so the second overwrote the first under a free name.
    // Found by reading this change's own diff.
    engine.registerIdentity("merchant-3", "not a key at all");
    expect(() => engine.registerIdentity("merchant-3", "some other rubbish"))
      .toThrow(expect.objectContaining({ code: "identity_exists" }));
    expect(() => engine.registerIdentity("merchant-3", "not a key at all")).not.toThrow();
  });

  test("a mandate is not recorded under an identifier that is not its household's", () => {
    // NOTE (mutation check, 2026-09-16): mandate_record_shape_unchecked.
    const { engine } = makeEngine();
    const record = (id: string, household: string) =>
      engine.mandates.record({
        mandate: { id, household, ceiling_out_of_network: 1, co_signers: [], ceiling_daily: null,
          cooling_seconds: null, lapses_at: Date.now() + 3_600_000, version: 1 },
        signatures: {}, assertions: {}, keyOf: () => undefined, relyingPartyId: "unit.example",
      });
    expect(() => record("mandate-1", "owner"))
      .toThrow(expect.objectContaining({ code: "name_is_not_the_key" }));
    expect(() => record("mandate-1", HOUSEHOLD))
      .toThrow(expect.objectContaining({ code: "name_is_not_the_key" }));
    // Its own household's identifier with a label gets past the shape and is
    // then refused for the signature it does not carry, which is §16.1's.
    expect(() => record(MANDATE, HOUSEHOLD))
      .toThrow(expect.objectContaining({ code: "unsigned" }));
  });

  test("a co-signer is named by the key it signs with", () => {
    // NOTE (mutation check, 2026-09-16): cosigner_name_unchecked. A stranger
    // registers `mum`; the household records its first version naming `mum`,
    // which needs nobody else's signature; and every loosening after that is
    // the stranger's to sign. Clause 47 rests on who the named people are.
    // Found by a refutation pass over the question 55 work.
    const { engine } = makeEngine();
    const family = houseFor("mum").household;
    const version = (co: string[]) => ({
      id: MANDATE, household: HOUSEHOLD, ceiling_out_of_network: 1, co_signers: co,
      ceiling_daily: null, cooling_seconds: null, lapses_at: Date.now() + 3_600_000, version: 1,
    });
    const record = (co: string[]) => engine.mandates.record({
      mandate: version(co) as never, signatures: {}, assertions: {},
      keyOf: () => undefined, relyingPartyId: "unit.example",
    });
    expect(() => record(["mum"])).toThrow(expect.objectContaining({ code: "name_is_not_the_key" }));
    // A key-shaped co-signer gets past the shape and is then refused for the
    // signature it does not carry.
    expect(() => record([family])).toThrow(expect.objectContaining({ code: "unsigned" }));
  });

  test("a mandate still does not change hands, on a row that predates the shape", () => {
    // NOTE (mutation check, 2026-09-16): record_mandate_changes_hands.
    // §16.1's `wrong_household` is unreachable through the shape above, since
    // an identifier that begins with this household cannot be held for
    // another. It stays as the guard it was and is reached here the way a host
    // running the older rule would hold one, because an unreachable guard is
    // one nothing proves.
    const { engine } = makeEngine();
    const elsewhere = houseFor("somebody-else").household;
    // A claim is inert and an identifier that carries a household is that
    // household's, so the row a host running the older rule holds is a
    // **mandate** and is planted as one: there is no route that writes it.
    (engine.mandates as unknown as { rows: Map<string, unknown> }).rows.set(MANDATE, {
      id: MANDATE, household: elsewhere, ceiling_out_of_network: 1, co_signers: [],
      ceiling_daily: null, cooling_seconds: null, lapses_at: Date.now() + 3_600_000, version: 1,
    });
    expect(() => engine.mandates.record({
      mandate: { id: MANDATE, household: HOUSEHOLD, ceiling_out_of_network: 1, co_signers: [], ceiling_daily: null,
        cooling_seconds: null, lapses_at: Date.now() + 3_600_000, version: 2 } as never,
      signatures: {}, assertions: {}, keyOf: () => undefined, relyingPartyId: "unit.example",
    })).toThrow(expect.objectContaining({ code: "wrong_household" }));
  });
});

describe("§14.2, question 57: a move carries what happened", () => {
  const arriving = (over: Record<string, unknown> = {}) => ({
    id: "o-q57", household: HOUSEHOLD, mandate: MANDATE, state: "decided",
    purpose: "replenish", binding: "digital", config_version: CONFIG_VERSION,
    expires_at: Date.now() + HOUR, presenter: "merchant-1", price_band: null, giver: null,
    disclosures: [{ merchant: "maker-a", product: null, version: "d-1" }],
    candidates: [{ id: "c-q57", product: "tea-a", quantity: 1, unit_price: 1200, merchant: "maker-a",
      maker: "made-by-tea", ships: "carrier-a", category: null, predicted_conversion: 0.5,
      is_exploration: true, given_by: null, valence: "kept" }],
    ...over,
  });

  test("an offer whose money has not finished moving stays where its reserve is", () => {
    // NOTE (mutation check, 2026-09-19): import_takes_an_offer_in_progress.
    // Measured when it was decided: the import took an offer at `presented`
    // with a 201 and no reservation on the receiving ledger, and §6.4's upper
    // bound was one that ledger had never seen. A third refutation pass then
    // showed the same of every decided offer not yet settled.
    const { engine } = makeEngine();
    for (const state of ["drafted", "presented", "decided"]) {
      expect(() => engine.importOffer(arriving({ state }) as never, HOUSEHOLD))
        .toThrow(expect.objectContaining({ code: "bad_state" }));
    }
    // What has finished moving money still travels.
    engine.importOffer(arriving({ state: "settled" }) as never, HOUSEHOLD);
    expect(engine.mustGet("o-q57").state).toBe("settled");
  });

  test("the route leaves such an offer behind and names it, rather than refusing the move", async () => {
    // NOTE (mutation check, 2026-09-19): import_refuses_the_whole_move. The
    // first build refused the body, and a third pass measured that one
    // presented offer then stopped the whole move: a household with a weekly
    // box could not move at all.
    const { engine } = makeEngine();
    const handle = createApp(engine, {
      deliveries: new DeliveryRegister(), approvals: new ApprovalDesk(), recovery: new RecoveryRegister(),
      permissions: new PermissionLedger(), registry: new Registry(),
    });
    const r = await handle(new Request(`https://unit.example/households/${encodeURIComponent(HOUSEHOLD)}/import`, {
      method: "POST",
      body: JSON.stringify({ format: "valence-node/6", offers: [
        arriving({ id: "o-behind", state: "presented", candidates: [{ ...arriving().candidates[0], id: "c-behind", valence: "offered" }] }),
        arriving({ id: "o-moves", state: "settled", candidates: [{ ...arriving().candidates[0], id: "c-moves" }] }),
      ] }),
    }));
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ imported: true, left_behind: ["o-behind"] });
    expect(engine.mustGet("o-moves").state).toBe("settled");
    expect(() => engine.mustGet("o-behind")).toThrow();
  });

  test("an expired offer that still owes a settlement stays behind too", () => {
    // NOTE (mutation check, 2026-09-19): expired_owing_travels. A fourth
    // refutation pass measured two the first rule let travel: a digital offer
    // kept in part and then expired, and a ceremonial offer defaulted. Each
    // held a reserve at the host it left and could never settle where it
    // arrived; on an adapter that commits without a reserve it was charged
    // at both.
    const { engine } = makeEngine();
    for (const valence of ["kept", "defaulted", "consumed", "lost"]) {
      expect(() => engine.importOffer(arriving({ state: "expired", candidates: [{ ...arriving().candidates[0], valence }] }) as never, HOUSEHOLD))
        .toThrow(expect.objectContaining({ code: "bad_state" }));
    }
    // An expired offer with nothing to charge has finished moving money.
    engine.importOffer(arriving({ id: "o-returned", state: "expired", binding: "digital", candidates: [{ ...arriving().candidates[0], id: "c-returned", valence: "returned" }] }) as never, HOUSEHOLD);
    expect(engine.mustGet("o-returned").state).toBe("expired");
  });

  test("every row naming an offer left behind stays behind with it", async () => {
    // NOTE (mutation check, 2026-09-19): left_behind_keeps_its_deliveries,
    // left_behind_keeps_its_notes, left_behind_keeps_its_collections,
    // left_behind_keeps_its_settlements and left_behind_keeps_its_register.
    // A fourth pass measured that removing any one of these filters was caught
    // by nothing, and that without the delivery filter a delivered box alone
    // refused the whole move again: the row named an offer the body no longer
    // carried.
    const { engine } = makeEngine();
    const handle = createApp(engine, {
      deliveries: new DeliveryRegister(), approvals: new ApprovalDesk(), recovery: new RecoveryRegister(),
      permissions: new PermissionLedger(), registry: new Registry(),
    });
    const behind = arriving({ id: "o-box", state: "presented", binding: "physical", candidates: [{ ...arriving().candidates[0], id: "c-box", valence: "offered" }] });
    const r = await handle(new Request(`https://unit.example/households/${encodeURIComponent(HOUSEHOLD)}/import`, {
      method: "POST",
      body: JSON.stringify({
        format: "valence-node/6",
        offers: [behind],
        deliveries: [{ offer: "o-box", carriage: 550, code: "dc-box", status: "delivered", updated_at: 1 }],
        collections: [{ offer: "o-box", due_at: 1, grace_days: 3, collected_at: null, returned: [], consumed: [], missing: [], missing_notes: {} }],
        settlements: [{ offer: "o-box", settled_at: 1, kept_amount: 0, consumed_amount: 0 }],
        notes: [{ candidate: "c-box", author: HOUSEHOLD, text: "left with the box", shared_with: [], created_at: 1 }],
        confirmations: { "o-box": ["token"] },
      }),
    }));
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ imported: true, left_behind: ["o-box"] });
    expect(() => engine.mustGet("o-box")).toThrow();
    expect(engine.notesFor("c-box")).toEqual([]);
  });

  test("a set with no confirmation behind it cannot be taken back, on a row an older host holds", async () => {
    // NOTE (mutation check, 2026-09-19): withdraw_a_set_nobody_signed. Its only
    // probe built a decided set that arrived by a move without its register,
    // and question 57 rebuilt made that unreachable: a decided set no longer
    // moves. A fourth refutation pass measured the mutation caught by nothing
    // afterwards, so the guard is reached the way this project reaches every
    // guard the routes no longer can, by planting the row a host running the
    // older rule would hold. An unreachable guard is one nothing proves.
    const { engine } = makeEngine();
    const offer = engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "replenish", config_version: CONFIG_VERSION,
      expires_at: Date.now() + HOUR, mandate: MANDATE, price_band: null, giver: null,
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never);
    await engine.present(offer.id);
    // Kept, so that it owes a settlement: a set that owes nothing settles at
    // once since question 62, and a settled set is not taken back at all.
    await decideSigned(engine, offer.id, offer.candidates.map((c) => ({ candidate: c.id, valence: "kept" as const, kept_as: "self" as const })) as never);
    (engine as unknown as { confirmations: Map<string, string[]> }).confirmations.delete(offer.id);
    await expect(withdrawSigned(engine, offer.id)).rejects.toMatchObject({ code: "not_withdrawable" });
    expect(engine.mustGet(offer.id).state).toBe("decided");
  });

  test("a candidate that arrives with no verdict is refused", () => {
    // NOTE (mutation check, 2026-09-18): import_candidate_without_a_verdict.
    // `decide` reads a candidate whose valence is not `offered` as one already
    // decided, so a candidate arriving with none could never be decided and
    // its line settled at nothing. Measured on a body the shape check took.
    const { engine } = makeEngine();
    const withNone = arriving({ state: "settled" });
    delete (withNone.candidates[0] as { valence?: unknown }).valence;
    expect(() => engine.importOffer(withNone as never, HOUSEHOLD))
      .toThrow(expect.objectContaining({ code: "malformed" }));
  });
});

describe("§14.2, question 56: a mandate that arrives by a move is a claim", () => {
  const terms = (over: Record<string, unknown> = {}) => ({
    id: MANDATE, household: HOUSEHOLD, ceiling_out_of_network: 1_000_000, ceiling_daily: null,
    cooling_seconds: null, co_signers: [], lapses_at: Date.now() + 10 * HOUR, version: 1, ...over,
  });
  const offerFor = (mandate: string, product: string, household = HOUSEHOLD) => ({
    binding: "digital" as const, household, purpose: "replenish" as const,
    config_version: CONFIG_VERSION, expires_at: Date.now() + HOUR, mandate, price_band: null, giver: null,
    candidates: [{ product, quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
  });
  const signedBy = (m: ReturnType<typeof terms>) => ({
    mandate: m as never,
    signatures: { [HOUSEHOLD]: sign(null, canonicalMandate(m as never, "unit.example"), MANDATE_PAIR.privateKey).toString("base64") },
    assertions: {}, keyOf: (k: string) => undefined as string | undefined, relyingPartyId: "unit.example",
  });

  test("a claim does nothing at all, and the household that has not signed has set nothing here", async () => {
    // NOTE (mutation check, 2026-09-18): claim_is_held_for_the_household. A
    // claim counted as a mandate this household held, so that a move would
    // fail closed, and a refutation pass measured what that bought: **one
    // unsigned POST froze any household on the host**, including one that held
    // no mandate at all and had never moved. Every offer naming any label was
    // refused, a settlement already decided could not be paid, and nothing
    // removed a claim.
    const { engine } = makeEngine();
    engine.mandates.importMandate(terms() as never);
    expect(engine.mandates.get(MANDATE)).toBeUndefined();
    expect(engine.mandates.claimFor(MANDATE)).toMatchObject({ ceiling_out_of_network: 1_000_000 });
    // It is the household's to read and to sign, and nothing else reads it.
    expect(engine.mandates.claimsFor(HOUSEHOLD).map((m) => m.id)).toEqual([MANDATE]);
    expect(engine.mandates.forHousehold(HOUSEHOLD)).toEqual([]);
    // So the household is one that has set no protection here, which is what
    // §16.2 already says of every household before its first mandate.
    const named = engine.createOffer(offerFor(MANDATE, "tea-a") as never);
    expect((await engine.present(named.id)).state).toBe("presented");
  });

  test("a claim that has already lapsed is not kept", () => {
    // Re-measured 2026-09-20: admission-only removal was masked by claimFor's
    // expiry check. Retargeting both exposes this claim and fails this test.
    // NOTE (mutation check, 2026-09-18): import_keeps_a_lapsed_claim. A claim
    // that can never be signed is a row nobody can act on, and the import
    // route's own shape check admits `lapses_at: 0` where `record` refuses it.
    const { engine } = makeEngine();
    engine.mandates.importMandate(terms({ lapses_at: 0 }) as never);
    expect(engine.mandates.claimFor(MANDATE)).toBeUndefined();
  });

  test("signing the claim itself records it at the version it carries", async () => {
    // NOTE (mutation check, 2026-09-18): record_ignores_the_claims_version.
    const { engine } = makeEngine();
    const claim = terms({ version: 3 });
    engine.mandates.importMandate(claim as never);
    const keyOf = (k: string) => engine.publicKeyFor(k);
    engine.mandates.record({ ...signedBy(claim), keyOf });
    expect(engine.mandates.get(MANDATE)).toMatchObject({ version: 3 });
    expect(engine.mandates.claimFor(MANDATE)).toBeUndefined();
    const named = engine.createOffer(offerFor(MANDATE, "tea-a") as never);
    expect((await engine.present(named.id)).state).toBe("presented");
  });

  test("a claim is an offer to sign and never a constraint", () => {
    // NOTE (mutation check, 2026-09-18): record_takes_the_claims_version_alone.
    // Checking the version and not the terms let a household record **its own**
    // terms at the claim's version, which dropped the co-signers it had named
    // where it came from: clause 47 escaped by relocation, measured 2026-09-18.
    // Binding the claim's terms instead would let a planted row with a
    // co-signer nobody holds freeze that identifier for ever, which is what
    // question 56's first attempt was refused for. So the claim counts only
    // when what is submitted is the claim itself.
    const { engine } = makeEngine();
    const co = houseFor("mum").household;
    engine.mandates.importMandate(terms({ version: 3, co_signers: [co] }) as never);
    const keyOf = (k: string) => engine.publicKeyFor(k);
    // Anything but the claim is an ordinary record with no signed history here,
    // so it starts at version 1. For a day the household could state any
    // version wherever a claim was held, and a third refutation pass measured
    // what that reopened: a raw signature is not bound to a host, so any looser
    // version the household ever signed could be recorded over its own tighter
    // claim. **The cost is a number and not a protection.**
    // NOTE (mutation check, 2026-09-19): claim_lets_any_version.
    expect(() => engine.mandates.record({ ...signedBy(terms({ version: 3, co_signers: [] })), keyOf }))
      .toThrow(expect.objectContaining({ code: "stale_version" }));
    engine.mandates.record({ ...signedBy(terms({ version: 1, co_signers: [] })), keyOf });
    expect(engine.mandates.get(MANDATE)).toMatchObject({ version: 1, co_signers: [] });
    // And the claim is gone, because the identifier now holds a mandate.
    expect(engine.mandates.claimFor(MANDATE)).toBeUndefined();

    // And with nothing held at all, a mandate still starts at version 1.
    const fresh = makeEngine().engine;
    expect(() => fresh.mandates.record({ ...signedBy(terms({ version: 3 })), keyOf: (k: string) => fresh.publicKeyFor(k) }))
      .toThrow(expect.objectContaining({ code: "stale_version" }));
  });

  test("the export carries the claims beside the signed rows", () => {
    // NOTE (mutation check, 2026-09-18): export_drops_claims. An offer that
    // moved with its mandate names a mandate the next archive would not carry,
    // which makes that archive invalid, and the record of what the household
    // had would stop at the first host it left. The MUST had no test at all
    // until a refutation pass measured that deleting the line changed nothing.
    const { engine } = makeEngine();
    engine.mandates.importMandate(terms() as never);
    const exported = exportNode(engine, new RecoveryRegister(), new PermissionLedger(),
      engine.mandates, new DeliveryRegister(), HOUSEHOLD);
    expect(exported.mandates.map((m) => m.id)).toEqual([MANDATE]);
  });

  test("a claim that lapses after it arrives is not one this host offers", () => {
    // NOTE (mutation check, 2026-09-18): claim_outlives_its_lapse. A claim can
    // only be signed while it is live, because `record` refuses a lapsed
    // mandate, and nothing removed one that died after it was written. The
    // acceptance flow writes a claim with a week's fuse, and a household that
    // approved late was locked out for good. **No attacker, only a week.**
    const { engine } = makeEngine();
    const soon = Date.now() + 50;
    engine.mandates.importMandate(terms({ lapses_at: soon }) as never);
    expect(engine.mandates.claimFor(MANDATE)).toBeDefined();
    expect(engine.mandates.claimFor(MANDATE, soon + 1)).toBeUndefined();
    expect(engine.mandates.claimsFor(HOUSEHOLD, soon + 1)).toEqual([]);
    // And the identifier is free again, so a live claim can take its place.
    engine.mandates.importMandate(terms({ ceiling_out_of_network: 7 }) as never, soon + 1);
    expect(engine.mandates.claimFor(MANDATE, soon + 2)).toMatchObject({ ceiling_out_of_network: 7 });
  });

  test("a claim at a version no household reaches is not kept", () => {
    // NOTE (mutation check, 2026-09-19): claim_version_unbounded. A third
    // refutation pass measured a claim at MAX_SAFE_INTEGER - 1 accepted and,
    // once signed as itself, a mandate every later change was refused on,
    // tightenings included: the next version had no room. The bound leaves room
    // for every version a household could ever record.
    const { engine } = makeEngine();
    engine.mandates.importMandate(terms({ version: 2 ** 20 + 1 }) as never);
    expect(engine.mandates.claimFor(MANDATE)).toBeUndefined();
    engine.mandates.importMandate(terms({ version: 2 ** 20 }) as never);
    expect(engine.mandates.claimFor(MANDATE)).toMatchObject({ version: 2 ** 20 });
  });

  test("record refuses an invalid version even in a claim held by an older host", () => {
    // NOTE (mutation check, 2026-09-20): version_ceiling_unchecked fails
    // this test and the signed-history boundary test below.
    // The import bound now rejects these claims before record sees them. Seed
    // historical held claims directly so the first-version check cannot mask
    // the independent version guard. Use exactly the same terms for the claim
    // and signature, including its lapse, so canonical matching is exercised.
    for (const version of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, 0, 1.5]) {
      const { engine } = makeEngine();
      const m = terms({ version });
      (engine.mandates as unknown as { claims: Map<string, unknown> }).claims.set(MANDATE, m);
      expect(engine.mandates.claimFor(MANDATE)).toEqual(m);
      expect(() => engine.mandates.record({ ...signedBy(m), keyOf: (k: string) => engine.publicKeyFor(k) }))
        .toThrow(expect.objectContaining({ code: "stale_version" }));
      expect(engine.mandates.get(MANDATE)).toBeUndefined();
      expect(engine.mandates.claimFor(MANDATE)).toEqual(m);
    }
  });

  test("the last recordable version succeeds but its successor leaves signed history intact", () => {
    const { engine } = makeEngine();
    const m = terms({ version: Number.MAX_SAFE_INTEGER - 1 });
    (engine.mandates as unknown as { claims: Map<string, unknown> }).claims.set(MANDATE, m);
    const record = (value: ReturnType<typeof terms>) => engine.mandates.record({
      ...signedBy(value), keyOf: (k: string) => engine.publicKeyFor(k),
    });
    record(m);
    expect(engine.mandates.get(MANDATE)).toMatchObject(m);
    expect(engine.mandates.claimFor(MANDATE)).toBeUndefined();
    expect(() => record({ ...m, version: Number.MAX_SAFE_INTEGER }))
      .toThrow(expect.objectContaining({ code: "stale_version" }));
    expect(engine.mandates.get(MANDATE)).toMatchObject(m);
  });

  test("a claim signed by anything but the household's own key is refused", () => {
    // The claim is a stranger's to write and the household's alone to sign,
    // which is the whole of what question 56's second half decides.
    const { engine } = makeEngine();
    engine.mandates.importMandate(terms() as never);
    const stranger = generateKeyPairSync("ed25519");
    const m = terms();
    expect(() => engine.mandates.record({
      mandate: m as never,
      signatures: { [HOUSEHOLD]: sign(null, canonicalMandate(m as never, "unit.example"), stranger.privateKey).toString("base64") },
      assertions: {}, keyOf: (k: string) => engine.publicKeyFor(k), relyingPartyId: "unit.example",
    })).toThrow(expect.objectContaining({ code: "bad_signature" }));
    expect(engine.mandates.get(MANDATE)).toBeUndefined();
  });
});

describe("§16.2, question 56: an offer names a mandate this household has", () => {
  test("a label the household never recorded is refused, and one it has is not", async () => {
    // NOTE (mutation check, 2026-09-16): offer_names_any_label. The phantom
    // offer settled at once, with the household's daily ceiling of 0 and its
    // cooling window of a day both unapplied.
    //
    // Measured before the rule: a presenter naming any label after the
    // household's own prefix got an offer with no out-of-network ceiling, no
    // daily ceiling and no cooling window, having recorded nothing, imported
    // nothing and forged nothing. It is invisible to the member, because the
    // decided set's signed bytes name the offer and its candidates and not
    // the mandate.
    const { engine } = makeEngine();
    const m = {
      id: MANDATE, household: HOUSEHOLD, ceiling_out_of_network: 1_000_000,
      ceiling_daily: 0, cooling_seconds: 86_400, co_signers: [],
      lapses_at: Date.now() + 10 * HOUR, version: 1,
    };
    engine.mandates.record({
      mandate: m as never,
      signatures: { [HOUSEHOLD]: sign(null, canonicalMandate(m as never, "unit.example"), MANDATE_PAIR.privateKey).toString("base64") },
      assertions: {}, keyOf: (k: string) => engine.publicKeyFor(k), relyingPartyId: "unit.example",
    });
    const offerFor = (mandate: string, product: string) => ({
      binding: "digital" as const, household: HOUSEHOLD, purpose: "replenish" as const,
      config_version: CONFIG_VERSION, expires_at: Date.now() + HOUR, mandate, price_band: null, giver: null,
      candidates: [{ product, quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    });
    const phantom = engine.createOffer(offerFor(`${HOUSEHOLD}.presenter-chose-this`, "tea-b") as never);
    await expect(engine.present(phantom.id)).rejects.toMatchObject({ code: "mandate_unknown" });
    // The household's own mandate still presents, so the refusal above is not
    // a rule that refuses everything.
    const real = engine.createOffer(offerFor(MANDATE, "tea-a") as never);
    expect((await engine.present(real.id)).state).toBe("presented");
    // And a household that has set no protection here is left alone, which is
    // every household before its first mandate.
    const stranger = houseFor("no-mandate-yet");
    const theirs = engine.createOffer({ ...offerFor(`${stranger.household}.1`, "coffee-a"), household: stranger.household } as never);
    expect((await engine.present(theirs.id)).state).toBe("presented");
  });

  test("a mandate recorded after an offer was presented still reaches it", async () => {
    // NOTE (mutation check, 2026-09-16): offer_names_any_label. The offer
    // settled, with the cooling window the household had set unapplied.
    //
    // The refusal belongs wherever the mandate is read and not at presentation
    // alone. It was at presentation alone for an hour: a presenter had only to
    // present before the household set its first protection, which is the
    // ordinary order for a new member.
    const { engine } = makeEngine();
    const offer = engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "replenish",
      config_version: CONFIG_VERSION, expires_at: Date.now() + HOUR,
      mandate: `${HOUSEHOLD}.presenter-chose-this`, price_band: null, giver: null,
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never);
    expect((await engine.present(offer.id)).state).toBe("presented");
    const m = {
      id: MANDATE, household: HOUSEHOLD, ceiling_out_of_network: 1_000_000,
      ceiling_daily: 0, cooling_seconds: 86_400, co_signers: [],
      lapses_at: Date.now() + 10 * HOUR, version: 1,
    };
    engine.mandates.record({
      mandate: m as never,
      signatures: { [HOUSEHOLD]: sign(null, canonicalMandate(m as never, "unit.example"), MANDATE_PAIR.privateKey).toString("base64") },
      assertions: {}, keyOf: (k: string) => engine.publicKeyFor(k), relyingPartyId: "unit.example",
    });
    const c = engine.mustGet(offer.id).candidates[0]!;
    await decideSigned(engine, offer.id, [{ candidate: c.id, valence: "kept", kept_as: "self" }] as never);
    await expect(engine.settle(offer.id, Date.now())).rejects.toMatchObject({ code: "mandate_unknown" });
  });
});

describe("§13.2: a path segment a caller wrote", () => {
  test("a malformed percent sequence is refused by name, not by a 500", async () => {
    // NOTE (mutation check, 2026-09-16): path_segment_unnamed_failure. The
    // answer was `500 internal`, which tells a caller nothing and tells a
    // probe less. Six routes gained a decoded segment with question 55 and two
    // had one already.
    const { engine } = makeEngine();
    const handle = createApp(engine, {
      deliveries: new DeliveryRegister(),
      approvals: new ApprovalDesk(),
      recovery: new RecoveryRegister(),
      permissions: new PermissionLedger(),
      registry: new Registry(),
    });
    for (const path of ["/households/%zz/export", "/households/%zz/import", "/_node/mandates/%zz"]) {
      const r = await handle(new Request(`https://unit.example${path}`, { method: path.endsWith("import") ? "POST" : "GET", body: path.endsWith("import") ? "{}" : undefined }));
      expect([path, r.status]).toEqual([path, 400]);
      expect([path, ((await r.json()) as { error: string }).error]).toEqual([path, "malformed"]);
    }
  });
});

describe("§12, §14, question 61: a giver's payments move with the giver", () => {
  /**
   * A settlement lives with the recipient's offer, so a giver who moved took no
   * record of what it paid, and a gift in flight at the old host was named in
   * nobody's `left_behind`. Measured by the fifth refutation pass over
   * question 57: the giver's move answered `left_behind: []`, the gift then
   * settled at the old host charging the giver, and the giver's export at the
   * new host had no settlement before or after.
   */
  const giverHouse = houseFor("q61-giver");
  const giver = giverHouse.household;
  const hub = () => ({
    deliveries: new DeliveryRegister(), approvals: new ApprovalDesk(), recovery: new RecoveryRegister(),
    permissions: new PermissionLedger(), registry: new Registry(),
  });
  const giftFrom = async (engine: ReturnType<typeof makeEngine>["engine"]) => {
    const offer = engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "ceremonial", config_version: CONFIG_VERSION,
      expires_at: Date.now() + HOUR, mandate: MANDATE, price_band: { min: 0, max: 1_000_000 }, giver,
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never);
    await presentGift(engine, offer.id, Date.now(), giverHouse);
    return offer;
  };
  const exportOf = async (handle: ReturnType<typeof createApp>, who: string) =>
    (await handle(new Request(`https://unit.example/households/${encodeURIComponent(who)}/export`))).json() as Promise<Record<string, unknown>>;
  const importTo = (handle: ReturnType<typeof createApp>, who: string, body: unknown) =>
    handle(new Request(`https://unit.example/households/${encodeURIComponent(who)}/import`, { method: "POST", body: JSON.stringify(body) }));

  test("a gift in flight is named in the giver's move, and a settled one arrives as a payment without its lines", async () => {
    // NOTE (mutation check, 2026-09-19): export_drops_payments and
    // gifts_in_flight_unnamed.
    const { engine } = makeEngine();
    const a = createApp(engine, hub());
    const offer = await giftFrom(engine);

    const inFlight = await exportOf(a, giver);
    expect(inFlight.format).toBe("valence-node/13");
    expect(inFlight.gifts_in_flight).toEqual([offer.id]);
    expect(inFlight.payments).toEqual([]);
    const { engine: engineB } = makeEngine();
    const b = createApp(engineB, hub());
    const moved = await importTo(b, giver, inFlight);
    expect(moved.status).toBe(201);
    expect(((await moved.json()) as { left_behind: string[] }).left_behind).toEqual([offer.id]);

    await decideSigned(engine, offer.id, offer.candidates.map((c) => ({ candidate: c.id, valence: "kept" as const, kept_as: "self" as const })) as never);
    const settlement = await engine.settle(offer.id);
    expect(settlement.payer).toBe(giver);
    const after = await exportOf(a, giver);
    expect(after.gifts_in_flight).toEqual([]);
    expect(after.payments).toEqual([{ offer: offer.id, presenter: settlement.signed_by, settled_at: settlement.settled_at, charged: settlement.charged, receipt: settlement.receipt }]);
    expect(JSON.stringify(after.payments)).not.toContain("tea-a");

    const { engine: engineC } = makeEngine();
    const c = createApp(engineC, hub());
    expect((await importTo(c, giver, after)).status).toBe(201);
    expect((await exportOf(c, giver)).payments).toEqual(after.payments);
  });

  test("a payment that is not whole numbers is refused before anything is written", async () => {
    const { engine } = makeEngine();
    const a = createApp(engine, hub());
    for (const bad of [
      { offer: "o-1", presenter: "p", settled_at: 1, charged: -1, receipt: "r" },
      { offer: "o-1", presenter: "p", settled_at: 1.5, charged: 1, receipt: "r" },
      { offer: "o-1", presenter: 1, settled_at: 1, charged: 1, receipt: "r" },
    ]) {
      const r = await importTo(a, giver, { format: "valence-node/7", payments: [bad] });
      expect(r.status).toBe(400);
    }
    expect((await importTo(a, giver, { format: "valence-node/7", gifts_in_flight: [1] })).status).toBe(400);
    expect((await exportOf(a, giver)).payments).toEqual([]);
  });

  test("a payment arriving with more than its five fields keeps only the five", async () => {
    // NOTE (mutation check, 2026-09-19): imported_payment_kept_whole. A row
    // posted with `lines` was stored and exported again as it came, so an
    // export stopped being proof of the shape §14 gives a payment.
    const { engine } = makeEngine();
    const a = createApp(engine, hub());
    const row = { offer: "o-planted", presenter: "p", settled_at: 1, charged: 5, receipt: "r" };
    const r = await importTo(a, giver, { format: "valence-node/7", payments: [{ ...row, lines: [{ product: "secret" }], anything: { deep: true } }] });
    expect(r.status).toBe(201);
    expect((await exportOf(a, giver)).payments).toEqual([row]);
  });

  test("a recipient's import does not put a payment into its giver's record (question 61)", async () => {
    // NOTE (mutation check, 2026-09-19): carried_settlement_is_a_payment. The
    // giver's export listed a payment of 999,999 it never made.
    const { engine } = makeEngine();
    const a = createApp(engine, hub());
    const recipient = houseFor("q61-planting-recipient").household;
    const planted = {
      id: "planted-gift", household: recipient, mandate: `${recipient}.1`, presenter: "merchant-1", giver,
      purpose: "ceremonial", binding: "digital", state: "settled", candidates: [{ id: "planted-gift-c", valence: "kept" }],
    };
    const settlement = { offer: "planted-gift", settled_at: 3, charged: 999_999, payer: giver, signed_by: "merchant-1", receipt: "planted" };
    expect((await importTo(a, recipient, { format: "valence-node/7", offers: [planted], settlements: [settlement] })).status).toBe(201);
    expect((await exportOf(a, giver)).payments).toEqual([]);
  });
});

describe("§14.2, §16.5: what a decided set was decided under moves with it", () => {
  /**
   * §16.5 makes recording the window a MUST and reading the recorded one a
   * MUST, and nothing carried the record across §14, so a household lost
   * both by exercising clause 43. **That is the shape of question 50's
   * `confirmations`**, a register that lived only in what a host remembered
   * and was dropped on the way, and that one cost four refutation rounds.
   * Named by the third refutation pass over question 68.
   *
   * **No money moves on it today** and the pass says so: question 57 leaves
   * an unfinished set at the host that holds its reserve, so a set that
   * arrives has settled and has nothing left for a window to bar. What is
   * carried is the household's own record of what it was held to.
   */
  const hub = () => ({
    deliveries: new DeliveryRegister(), approvals: new ApprovalDesk(), recovery: new RecoveryRegister(),
    permissions: new PermissionLedger(), registry: new Registry(),
  });
  const exportOf = async (handle: ReturnType<typeof createApp>, who: string) =>
    (await handle(new Request(`https://unit.example/households/${encodeURIComponent(who)}/export`))).json() as Promise<Record<string, unknown>>;
  const importTo = (handle: ReturnType<typeof createApp>, who: string, body: unknown) =>
    handle(new Request(`https://unit.example/households/${encodeURIComponent(who)}/import`, { method: "POST", body: JSON.stringify(body) }));

  test("the record is exported with the offer and arrives at the next host", async () => {
    // NOTE (mutation check, 2026-09-20): export_drops_decided_protections.
    // The export carried none, and the receiving host held none.
    const now = Date.now();
    const { engine } = makeEngine();
    const a = createApp(engine, hub());
    const offer = engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "replenish", config_version: CONFIG_VERSION,
      expires_at: now + HOUR, mandate: MANDATE, price_band: null, giver: null,
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never);
    await engine.present(offer.id, now);
    await decideSigned(engine, offer.id, engine.mustGet(offer.id, now).candidates.map((c) => ({ candidate: c.id, valence: "kept" as const, kept_as: "self" as const })));
    await engine.settle(offer.id, now);
    const held = engine.protectionsOf(offer.id);
    expect(held).toBeDefined();

    const leaving = await exportOf(a, HOUSEHOLD);
    expect(leaving.format).toBe("valence-node/13");
    expect((leaving.decided_protections as Record<string, unknown>)[offer.id]).toEqual(held as never);

    const { engine: engineB } = makeEngine();
    const b = createApp(engineB, hub());
    expect((await importTo(b, HOUSEHOLD, leaving)).status).toBe(201);
    expect(engineB.protectionsOf(offer.id)).toEqual(held as never);
  });

  test("a record naming an offer the import does not carry is refused", async () => {
    // NOTE (mutation check, 2026-09-20): import_protections_unscoped. The
    // import answered 201 and put a window on an offer of the host's own.
    //
    // §14.2, question 52's rule. Unscoped, a body of nothing but
    // `decided_protections` would fix a window on an offer this host already
    // holds, and the window is the interval `DELETE /offers/{id}/decisions`
    // is open inside (§16.5).
    const { engine } = makeEngine();
    const a = createApp(engine, hub());
    const r = await importTo(a, HOUSEHOLD, {
      format: "valence-node/8",
      decided_protections: { "offer-not-carried": { at: 1, cooling_seconds: 99 } },
    });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: string }).error).toBe("unscoped_protections");
  });
});

describe("§12, question 64: a gift is presented only on its giver's signature", () => {
  /**
   * A ceremonial offer charges its giver, and the giver was whatever household
   * the presenter wrote. Measured by a refutation pass on 2026-09-19: a
   * household named as giver was charged 1500 without any act of its own.
   */
  const giver = houseFor("q64-giver");
  const draft = (engine: ReturnType<typeof makeEngine>["engine"]) => engine.createOffer({
    binding: "digital", household: HOUSEHOLD, purpose: "ceremonial", config_version: CONFIG_VERSION,
    expires_at: Date.now() + HOUR, mandate: MANDATE, price_band: { min: 0, max: 1_000_000 }, giver: giver.household,
    candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
  } as never);

  test("unsigned, or signed by another key, or over other terms, it is refused and nothing is held", async () => {
    // NOTE (mutation check, 2026-09-19): gift_presented_unsigned and
    // gift_signature_unchecked.
    const { engine, ledger } = makeEngine();
    engine.registerIdentity(giver.household, giver.pem);
    const offer = draft(engine);
    await expect(engine.present(offer.id)).rejects.toMatchObject({ code: "gift_unsigned" });
    const other = houseFor("q64-stranger");
    const terms = engine.giftTerms(offer.id);
    await expect(engine.present(offer.id, Date.now(), { signature: other.sign(canonicalGift(terms)) }))
      .rejects.toMatchObject({ code: "bad_signature" });
    await expect(engine.present(offer.id, Date.now(), { signature: giver.sign(canonicalGift({ ...terms, upper_bound: terms.upper_bound + 1 })) }))
      .rejects.toMatchObject({ code: "bad_signature" });
    expect(ledger.get(offer.id)).toBeUndefined();
    expect(engine.mustGet(offer.id).state).toBe("drafted");
  });

  test("signed over its own terms, it presents and the reserve is the giver's", async () => {
    const { engine, ledger } = makeEngine();
    const offer = draft(engine);
    await presentGift(engine, offer.id, Date.now(), giver);
    expect(engine.mustGet(offer.id).state).toBe("presented");
    expect(ledger.get(offer.id)!.household).toBe(giver.household);
  });

  test("an offer that is not a gift carries no giver's signature, and the route serves the terms", async () => {
    const { engine } = makeEngine();
    const plain = engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "replenish", config_version: CONFIG_VERSION,
      expires_at: Date.now() + HOUR, mandate: MANDATE, price_band: null, giver: null,
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never);
    await expect(engine.present(plain.id, Date.now(), { signature: "x" })).rejects.toMatchObject({ code: "malformed" });
    const offer = draft(engine);
    const handle = createApp(engine, {
      deliveries: new DeliveryRegister(), approvals: new ApprovalDesk(), recovery: new RecoveryRegister(),
      permissions: new PermissionLedger(), registry: new Registry(),
    });
    const r = await handle(new Request(`https://unit.example/offers/${offer.id}/gift`));
    expect(r.status).toBe(200);
    const body = await r.json() as Record<string, unknown>;
    expect(body.giver).toBe(giver.household);
    expect(body.recipient).toBe(HOUSEHOLD);
    expect(typeof body.challenge).toBe("string");
  });
});

describe("§16.1 and §12, question 58: what a household signs names the host", () => {
  /**
   * Decided 2026-09-19. A raw signature carried nothing that tied it to a
   * host, so a mandate version signed for one host recorded at any other
   * holding none of the household's history, and a gift's signature was held
   * to one host only because that host minted the offer id.
   */
  const terms = () => ({
    id: MANDATE, household: HOUSEHOLD, ceiling_out_of_network: 1_000_000, ceiling_daily: null,
    cooling_seconds: null, co_signers: [], lapses_at: Date.now() + 10 * HOUR, version: 1,
  });
  const recordAt = (engine: ReturnType<typeof makeEngine>["engine"], signedFor: string) => {
    const m = terms();
    return engine.mandates.record({
      mandate: m as never,
      signatures: { [HOUSEHOLD]: sign(null, canonicalMandate(m as never, signedFor), MANDATE_PAIR.privateKey).toString("base64") },
      assertions: {}, keyOf: (k: string) => engine.publicKeyFor(k), relyingPartyId: "unit.example",
    });
  };

  test("a mandate version signed for another host is refused here, and the one signed for this host records", () => {
    // NOTE (mutation check, 2026-09-19): mandate_names_no_host. The version
    // signed for `elsewhere.example` recorded here.
    const { engine } = makeEngine();
    expect(() => recordAt(engine, "elsewhere.example")).toThrow(expect.objectContaining({ code: "bad_signature" }));
    expect(engine.mandates.get(MANDATE)).toBeUndefined();
    expect(recordAt(engine, "unit.example").version).toBe(1);
  });

  test("a gift signed for another host is refused here", async () => {
    // NOTE (mutation check, 2026-09-19): gift_names_no_host. The gift signed
    // for `elsewhere.example` presented here.
    const giver = houseFor("q58-giver");
    const { engine, ledger } = makeEngine();
    engine.registerIdentity(giver.household, giver.pem);
    const offer = engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "ceremonial", config_version: CONFIG_VERSION,
      expires_at: Date.now() + HOUR, mandate: MANDATE, price_band: { min: 0, max: 1_000_000 }, giver: giver.household,
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never);
    const here = engine.giftTerms(offer.id);
    expect(here.host).toBe("unit.example");
    await expect(engine.present(offer.id, Date.now(), { signature: giver.sign(canonicalGift({ ...here, host: "elsewhere.example" })) }))
      .rejects.toMatchObject({ code: "bad_signature" });
    expect(ledger.get(offer.id)).toBeUndefined();
    expect((await engine.present(offer.id, Date.now(), { signature: giver.sign(canonicalGift(here)) })).state).toBe("presented");
  });

  test("a giver that is not a key is refused when the gift is made", () => {
    // NOTE (mutation check, 2026-09-19): gift_giver_any_name. A presenter
    // made a gift from `grandmother-tanaka`, registered its own key under
    // that name, signed and presented it.
    const { engine } = makeEngine();
    expect(() => engine.createOffer({
      binding: "digital", household: HOUSEHOLD, purpose: "ceremonial", config_version: CONFIG_VERSION,
      expires_at: Date.now() + HOUR, mandate: MANDATE, price_band: { min: 0, max: 1_000_000 }, giver: "grandmother-tanaka",
      candidates: [{ product: "tea-a", quantity: 1, predicted_conversion: 0.5, is_exploration: true, given_by: null }],
    } as never)).toThrow(expect.objectContaining({ code: "name_is_not_the_key" }));
  });

  test("a name holding the separator does not make two sets of terms one", () => {
    // NOTE (mutation check, 2026-09-19): gift_names_unescaped.
    const base = { host: "unit.example", offer: "o", giver: "key:g", recipient: "key:r", presenter: "p", price_band: { min: 0, max: 1 }, upper_bound: 1, expires_at: 1 };
    // Joined unescaped, these two are the same bytes.
    const one = canonicalGift({ ...base, giver: "key:g\nkey:r", recipient: "p" });
    const two = canonicalGift({ ...base, giver: "key:g", recipient: "key:r\np" });
    expect(one.equals(two)).toBe(false);
  });
});
