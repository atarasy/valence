import { verifyMemberWithdrawal, type MemberWithdrawalEnvelope, type MemberWithdrawalScope } from '../shared/member-withdrawal.js';
import { verifyMemberDecision, type MemberDecisionEnvelope, type MemberDecisionScope } from '../shared/member-decision.js';
import { verifyMemberStatement, memberStatementIdentity, type MemberStatementEnvelope, type MemberStatementScope } from '../shared/member-statement.js';
import { validateAndroidAppOrigins } from '../shared/assertion-origins.js';
import { randomUUID, createHash, createPublicKey } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ValenceError, badRequest, conflict, notFound, unprocessable } from "../common/errors.js";
import type { Ledger } from "./ledger.js";
import { canonical as canonicalEdge, verifyEdge } from "../shared/lineage.js";
import { disclosureKey, verifyDisclosure, type Disclosure } from "../shared/disclosure.js";
import { verifyCorrection, type Correction } from "../shared/correction.js";
import { verifyCorrectionReturn, type CorrectionReturn } from "../shared/correction-return.js";
import { canonicalStatement, disputable, needsStatement, owesSettlement, statementLines } from "../shared/statement.js";
import { canonicalGift, type GiftTerms } from "../shared/gift.js";
import {
  canonicalDecisions,
  canonicalWithdrawal,
  confirmationToken,
  verifyBy,
  verifyDecisions,
  verifyDecisionAssertion,
  verifyPersonal,
  type Assertion,
  type PersonalSignature,
} from "../shared/decisions.js";
import { MandateRegister } from "../hub/mandates.js";
import { claimsToBeAKey, householdOfMandate, isHouseholdName, nameOf } from "../common/names.js";
import { LocalMandates, boundedCeiling, boundedCooling, type MandateSource } from "./mandate-source.js";
import type { Mandate } from "../hub/mandates.js";
import { LocalDay, type DaySource } from "./day-source.js";
import { type DeliverySource } from "./delivery-source.js";
import type { Delivery } from "../hub/delivery.js";
import { inMemoryStore, type Store, transientMap } from "../common/store.js";
import { HouseholdLedger } from "../hub/household-ledger.js";
import {
  applyRecovery,
  ineligibleReason,
  RecoveryLedger,
} from "./physical.js";
import type {
  Binding,
  Candidate,
  KeptAs,
  LineageEdge,
  LineageKind,
  Note,
  Offer,
  PresenterConfig,
  Purpose,
  Settlement,
  Payment,
  Valence,
  SettlementLine,
  PriceBand,
  NoteParty,
  Recovery,
} from "../common/types.js";

export type EngineConfig = {
  /**
   * §5. The exploration rate. It is a deployment parameter with no
   * recommended figure, so there is no default here: an engine constructed
   * without one refuses to start rather than inheriting a number that would
   * become a standard by accident. It must be greater than zero, and there is
   * no setter, so nothing at runtime can reach zero or bypass the check.
   */
  explorationRate: number;
  /** §10.4. At most one reminder. Kept configurable downward, never upward. */
  reminderLimit: 0 | 1;
  /**
   * §11. Days after the recovery deadline before an uncollected candidate is
   * `lost`. A deployment parameter with no recommended figure, like the
   * exploration rate, so it is required rather than defaulted.
   */
  recoveryGraceDays: number;
  /**
   * Clause 46. Whether a merchant is one the registry lists, which is what
   * "in the network" means. A deployment without a registry treats every
   * merchant as in it, and the ceiling then binds nothing, which is the
   * honest default rather than a silent one.
   */
  isInNetwork?: (merchant: string) => boolean;
  /**
   * §10.5, §14b. The name a member's device signs for when it confirms with a
   * passkey, which is the hub's own hostname. It has no default: an engine
   * that cannot tell whom an assertion was made for cannot check one, and
   * §10.5 requires every implementation to accept the assertion shape, so
   * there is no conforming deployment that does not need this. On a split
   * deployment the name is the hub's and the engine is told it.
   */
  relyingPartyId: string;
  /** Exact browser origins allowed to submit a protocol assertion. */
  decisionOrigins?: readonly string[];
  /** Appendix A: internal contextual statement opt-in; no HTTP route. */
  memberStatementScope?: MemberStatementScope;
  /** Deployment-bound authenticated digital decisions; absent means disabled. */
  memberDecisionScope?: MemberDecisionScope;
  memberWithdrawalScope?: MemberWithdrawalScope;
  /**
   * §16.3. Where the deployment puts the start of a household's day, for the
   * daily ceiling. The specification does not name one: a household's day
   * needs a time zone, and choosing it here would make when a person's day
   * starts this engine's business. The default is UTC midnight, which is a
   * declared choice rather than an absent one, and a deployment MUST apply
   * the same boundary to every household it holds.
   */
  dayStart?: (now: number) => number;
};

/** §16.3. The default day boundary: UTC midnight, declared rather than assumed. */
function utcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * §16.3, §16.5, decided 2026-09-19 after the first refutation pass over
 * question 68. The cooling window and the daily ceiling a decided set was
 * decided under, read from the mandates live at that moment. `ceiling_daily`
 * is absent where the set could owe nothing when it was decided, because a
 * value that can never refuse is not worth a round trip.
 *
 * **A read that fails falls back to the last value this host read for that
 * household**, decided 2026-09-20 after the third refutation pass over
 * question 68. The second pass's decision was that a decision is never
 * refused because the source could not answer, and the first build met it by
 * recording `"unknown"` and applying nothing: the third pass measured what
 * that is worth to the party that holds the connection. On a split
 * deployment (§13.1) the engine is the presenter's side and the hub is the
 * household's, and one silent read at one moment, which is a moment that
 * party knows because the decision arrives through it, removed a day-long
 * cooling window and a ceiling of 500 from a set that then charged 900.
 * **The read that has to fail belonged to the party that profits from it
 * failing.** A last reading cannot be chosen that way: it is whatever the
 * household last set, and switching the network off leaves it in place.
 *
 * `stale` names the values that came from an earlier reading, because §16.5's
 * record is what a person and a presenter are later told the set was decided
 * under, and "this was not read at the decision" is part of that answer.
 */
type Fixed = number | null;
export type FixedProtections = {
  at: number;
  cooling_seconds: Fixed;
  ceiling_daily?: Fixed;
  stale?: ("cooling_seconds" | "ceiling_daily")[];
};

/** What a record holds of a value, or null where it holds nothing usable. */
function known(value: Fixed | undefined): number | null {
  return typeof value === "number" ? value : null;
}

/** The longer of two windows, where null is no window. */
function longerWindow(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

/** The tighter of two ceilings, where null is no ceiling. */
function tighterCeiling(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

import { canonicalConfig, catalogueHasDisplayFields } from "../shared/catalogue.js";
export { canonicalConfig } from "../shared/catalogue.js";

/** Local verification provenance, never accepted from a publication payload. */
type StoredPresenterConfig = PresenterConfig & { __catalogueSignatureFormat?: 2 | 3 };

export function explorationFloor(candidateCount: number, rate: number): number {
  return Math.max(1, Math.ceil(candidateCount * rate));
}

/**
 * §14.3. The audit fact of a household leaving, kept seven years. `left` is
 * every time it left; `returned_at` is when the same key was registered again,
 * because an identifier is the name of a key and the same passkey enrolling
 * again is the same household (a refutation pass, 2026-09-22, measured the
 * stale row deleting a returned household's key on someone else's departure).
 */
export type Departure = { household: string; left_at: number; left: number[]; returned_at: number | null; signature_generation?: string };

export class ValenceEngine {
  private readonly offers: Map<string, Offer>;
  private readonly notes: Map<string, Note[]>;
  private readonly settlements: Map<string, Settlement>;
  /**
   * §14.2, question 66. The settlements a move carried here, which this host
   * did not make. A reservation on the ledger said the same thing until the
   * first refutation pass over question 66 measured the Meter adapter, whose
   * holds are memory only: after a restart every settlement read as carried.
   */
  /**
   * §14.2, question 66. The settlements this host made, written as it makes
   * them. **The record is positive**, because the absence of one is the only
   * thing a store can be sure of: a settlement that carries no record of
   * where it was made is one this host will not report and will not list as a
   * giver's payment. The fifth refutation pass measured the other way round:
   * a store written before any of this named nothing, every settlement in it
   * read as made here, and an unauthenticated settle then told the payer's
   * day 999,999 on a settlement a stranger had imported.
   */
  private readonly settledHere: Map<string, true>;
  /**
   * §16.3, §16.5, decided 2026-09-19. **What a decided set was decided under,
   * recorded with the decision.** Question 68 read the tightest window and
   * ceiling among the mandates live at settlement, so a lapse ended both for
   * sets already decided: measured by the first refutation pass, a set decided
   * inside a day's window was settled 11 seconds later, past a daily ceiling
   * of 500, because the mandate that set both had lapsed meanwhile, whether by
   * its own date or because the household brought the date forward. Recording
   * rather than recomputing against the decision's moment, because a
   * recomputation reads the rows as they stand at settlement, and a version
   * recorded after the decision replaces the one the set was decided under.
   */
  private readonly decidedProtections: Map<string, FixedProtections>;
  /**
   * §16.3, §16.5, decided 2026-09-20. **The last answer this host had from
   * the mandate source for each household**, one row per household and kind,
   * which a decision falls back to where the source cannot be reached. It is
   * on the store rather than in memory because an outage that follows a
   * restart is the same outage, and a cache that empties with the process
   * would hand the party holding the connection the switch again.
   */
  private readonly lastProtectionRead: Map<string, Fixed>;
  private readonly memberStatementConfirmations: Map<string, string>;
  /** §16.3, question 66. The tail of each payer's settlements in flight. Memory only: it orders, it records nothing. */
  private readonly settling = new Map<string, Promise<void>>();
  private readonly changingOffers = new Map<string, "decision" | "transition">();
  private readonly configs: Map<string, StoredPresenterConfig>;
  private readonly presenterConfigs: Map<string, StoredPresenterConfig>;
  private readonly edges: Map<string, LineageEdge>;
  private readonly identities: Map<string, string>;
  /** §10a. Each merchant's own disclosure, as that merchant signed it. */
  private readonly disclosures: Map<string, Disclosure>;
  /**
   * §10.5. What has already confirmed each offer. A confirmation is used
   * once: the canonical form binds a decided set to an offer and to nothing
   * else, so without this the bytes that confirmed a set stay good after the
   * person takes it back, and anything that saw them once can undo the
   * withdrawal. Measured on 2026-09-11 before it was closed.
   */
  private readonly confirmations: Map<string, string[]>;
  /**
   * §6.6, question 70. Corrections appended to a signed settlement, by offer,
   * in the order they arrived. The settlement itself is never rewritten.
   */
  private readonly corrections: Map<string, Correction[]>;
  /**
   * §6.6a. What became of a refund correction after it was made: returned by
   * the card issuer, then repaid another way. By offer, in arrival order.
   */
  private readonly correctionReturns: Map<string, CorrectionReturn[]>;
  /** §7.1. Keys an identity root endorsed, as against keys merely registered here. */
  private readonly rootEndorsed: Map<string, true>;
  /**
   * §14.3. The audit fact a household's deletion leaves behind: that its
   * identifier was deleted, and when, and nothing else about it, kept for
   * seven years (法人税法施行規則 59条) so that a question about one of its
   * past purchases can still be answered with when it left. Keyed by the
   * household identifier, one row per household, never rewritten once it has
   * a `left_at`, so a later call for the same household does not move it.
   */
  private readonly departedHouseholds: Map<string, Departure>;
  /**
   * §7.6 and clause 19. The value stored beside the time is an opaque token,
   * not the edge's identifier.
   *
   * Returning the edge id looked like the fact of receipt and was a purchase
   * history one hop long: an edge carries a product and a merchant, so the
   * moment any route resolves the identifier the record stops being the bare
   * fact. Nothing resolves this token, and no route accepts it.
   */
  private readonly receipts: Map<string, { ref: string; at: number }[]>;
  /** Question 61. Payments a giver brought from another host, by household. */
  private readonly carriedPayments: Map<string, Payment[]>;
  // Journaled, because it is derived from the offers an atomic block may take back.
  private readonly candidateIndex = transientMap<string>();

  /**
   * §11. The physical binding's operations. Empty for a digital-only
   * deployment, which is why it is a member rather than a constructor
   * argument: an implementation that never places goods never touches it.
   */
  readonly recoveries: RecoveryLedger;
  readonly mandates: MandateRegister;
  /**
   * §13.1. Where protections are read from. A deployment presenting both roles
   * reads its own register; one presenting the engine alone is given a source
   * that asks the hub.
   */
  private mandateSource: MandateSource;
  /**
   * §16.3. The person's own copy of what settled for them. A deployment
   * presenting both roles keeps it here; one presenting the engine alone
   * reports to the hub and asks the hub for the day's total.
   */
  readonly householdLedger: HouseholdLedger;
  private daySource: DaySource;
  private deliverySource: DeliverySource;
  private approvalCarriageSource?: {find(offer:string):Promise<{carriage:number}|undefined>};

  /**
   * §16, question 54. The mandate an offer names, read as the offer's
   * household's. Nothing bound the two until 2026-09-16: an offer named any
   * mandate id and read its ceilings, its cooling window and its co-signers
   * through it, whoever they belonged to. A mandate of another household is no
   * mandate here, which §16.2 already says an unknown mandate is.
   */
  /**
   * §13.2, question 55. The key a decided set, a settlement statement and a
   * physical confirmation are checked against is the household's, named by the
   * mandate identifier up to its full stop. Nothing is registered under a
   * mandate's own name, so nobody holds that key by taking the name first.
   */
  private householdKeyFor(offer: Offer): string | undefined {
    const household = householdOfMandate(offer.mandate);
    return household === undefined ? undefined : this.identities.get(household);
  }

  /**
   * **This returns a mandate or nothing, and it also throws.** §16.2's
   * `mandate_unknown` is refused here rather than at each caller, because the
   * refusal belongs wherever the mandate is read; a caller added later
   * inherits it from a name that does not say so.
   */
  private async mandateFor(offer: Offer): Promise<Mandate | undefined> {
    const mandate = await this.mandateSource.get(offer.mandate);
    if (mandate && mandate.household !== offer.household) return undefined;
    // §16.2, question 56. **The refusal is here and not at presentation
    // alone.** It was at presentation for an hour, and an offer presented
    // while the household had set no protection still settled without the one
    // it set afterwards, which is the ordinary order for a new member: the
    // presenter had only to present first. §16.5 already says a window is
    // read when a set is taken back or settled and not when it was signed, so
    // the mandate has to be the household's wherever it is read.
    if (mandate === undefined && (await this.mandateSource.holdsAny(offer.household))) {
      throw unprocessable(
        "mandate_unknown",
        `this household has a mandate here and this offer names ${offer.mandate}, which is not one of them`
      );
    }
    return mandate;
  }

  /**
   * §16.1, decided 2026-09-20 after the third refutation pass over question
   * 68. **Every protection this engine uses is read through here**, so that
   * the bound §16 puts on what a mandate may hold is applied where the value
   * is used and not only where it is written. The pass measured the bound in
   * one place and the value in three: `MandateRegister.record` refused a
   * window above 30 days, and a source that is not this register, or a row
   * written before the bound, still fixed a set for thirty years.
   *
   * Out of range is read as the nearest value in range rather than refused,
   * for the reason `boundedCooling` gives.
   */
  private async coolingRead(household: string, now: number): Promise<number | null> {
    return boundedCooling(await this.mandateSource.coolingSecondsOf(household, now));
  }

  /** §16.3. The same reading for the payer's daily ceiling. */
  private async dailyCeilingRead(household: string, now: number): Promise<number | null> {
    return boundedCeiling(await this.mandateSource.dailyCeilingOf(household, now));
  }

  /** §16.2, clause 46. And for the out-of-network ceiling read at presentation. */
  private async outOfNetworkRead(household: string, now: number): Promise<number | null> {
    return boundedCeiling(await this.mandateSource.outOfNetworkCeilingOf(household, now));
  }

  /**
   * §16.3, §16.5, decided 2026-09-19. The protections a set is decided under:
   * the longest window among the household's live mandates, and, where the
   * set may owe something, the tightest daily ceiling among its payer's.
   *
   * A failed read uses the last successful reading for that household on
   * this host, and records which values were stale. If this host has never
   * read the value, the decision is refused. This is the correction decided
   * after the third pass on 2026-09-20: the earlier fallback to `"unknown"`
   * silently removed a fixed protection during one failed round trip.
   * `readOrLast` below records the remaining cost of having no earlier read.
   */
  private async protectionsAt(offer: Offer, now: number, mayOwe: boolean): Promise<FixedProtections> {
    const stale: ("cooling_seconds" | "ceiling_daily")[] = [];
    const cooling = await this.readOrLast("cooling_seconds", offer.household, () => this.coolingRead(offer.household, now));
    if (cooling.stale) stale.push("cooling_seconds");
    const fixed: FixedProtections = { at: now, cooling_seconds: cooling.value };
    if (mayOwe) {
      const payer = offer.giver ?? offer.household;
      const ceiling = await this.readOrLast("ceiling_daily", payer, () => this.dailyCeilingRead(payer, now));
      if (ceiling.stale) stale.push("ceiling_daily");
      fixed.ceiling_daily = ceiling.value;
    }
    if (stale.length > 0) fixed.stale = stale;
    return fixed;
  }

  /**
   * §16.3, §16.5, decided 2026-09-20 after the third refutation pass over
   * question 68. **One read for the record: the source's answer, or the last
   * answer this host had from it for this household.**
   *
   * A read that has never succeeded here has no last answer, and **that
   * decision is refused** rather than made under no protection at all. It is
   * the one case the second pass's decision does not cover, and its cost is
   * measured in `old-hub.test.ts`: against a hub that has never carried
   * `cooling_seconds`, a recipient cannot decline a gift, so §12 defaults it
   * at the expiry and the giver is charged. What the fallback buys is that a
   * hub which answered once goes on protecting the household through an
   * outage, which is the case the pass could switch on at will.
   *
   * Every refusal is caught and not only the hub's: the record exists to hold
   * what was read, and a source that throws for its own reasons is still a
   * source that did not answer.
   */
  private async readOrLast(
    kind: "cooling_seconds" | "ceiling_daily",
    household: string,
    read: () => Promise<number | null>
  ): Promise<{ value: Fixed; stale: boolean }> {
    const key = `${kind}|${household}`;
    try {
      const value = await read();
      this.lastProtectionRead.set(key, value);
      return { value, stale: false };
    } catch (err) {
      if (!this.lastProtectionRead.has(key)) throw err;
      return { value: this.lastProtectionRead.get(key) ?? null, stale: true };
    }
  }

  /** §13.1. Point the engine at a hub it does not share a process with. */
  readMandatesFrom(source: MandateSource): void {
    this.mandateSource = source;
  }

  /**
   * §13.1, §7.5b. Point the carriage at the hub that holds the register. The
   * approval and the statement both render it and both are answered under an
   * offer's path, which is the engine's; the register is the hub's.
   */
  readDeliveriesFrom(source: DeliverySource): void {
    this.deliverySource = source;
  }

  /** §6.5, §10a.5. The delivery this offer's screens render the carriage from. */
  async deliveryFor(offerId: string): Promise<Delivery | undefined> {
    return this.deliverySource.find(offerId);
  }

  /** Digital approval may quote carriage before any parcel exists. Statements still require delivery. */
  readApprovalCarriageFrom(source:{find(offer:string):Promise<{carriage:number}|undefined>}):void {
    this.approvalCarriageSource=source;
  }
  async approvalCarriageFor(offerId:string):Promise<{carriage:number}|undefined> {
    return this.approvalCarriageSource ? this.approvalCarriageSource.find(offerId) : this.deliveryFor(offerId);
  }

  /** §16.3. Point the day's total at the hub that holds the person's copy. */
  readTheDayFrom(source: DaySource): void {
    this.daySource = source;
  }

  readonly config: EngineConfig;

  constructor(
    private readonly ledger: Ledger,
    config: EngineConfig,
    // §13.2. Where this engine keeps what it holds. Unset is in memory, which
    // is what the conformance suites run against.
    store: Store = inMemoryStore()
  ) {
    this.offers = store.map("offers");
    this.receipts = store.map("bare_receipts");
    this.carriedPayments = store.map("carried_payments");
    // Appendix B: candidate lookup is derived; opaque receipt references are not.
    for (const [id, offer] of this.offers) {
      if (id !== offer.id) throw new Error('Stored offer identity mismatch');
      this.assertCandidateIdentifiers(offer);
      for (const candidate of offer.candidates) this.candidateIndex.set(candidate.id, id);
    }
    this.notes = store.map("notes");
    this.settlements = store.map("settlements");
    this.settledHere = store.map("settled_here");
    this.decidedProtections = store.map("decided_protections");
    this.lastProtectionRead = store.map("mandate_reads");
    // §14.2, question 66. **What a store says about itself is written when
    // it is opened, not inferred later.** A store that predates the record of
    // where a settlement was made cannot say which of its settlements a move
    // carried, and is one to rebuild; one opened empty after this says so
    // instead. The fifth refutation pass measured the inference: a new store
    // is empty at its first open, so nothing was written, and the open after
    // its first settlement labelled it as predating the record.
    const provenance = store.map<string>("provenance");
    if (!provenance.has("settled_here")) {
      let settledBefore = 0;
      for (const _ of this.settlements.keys()) settledBefore += 1;
      provenance.set("settled_here", settledBefore > 0 ? "unrecorded: this store predates the record" : "recorded from the first settlement");
      if (settledBefore > 0) {
        console.warn(`valence: ${settledBefore} settlements predate the record of where a settlement was made; this store cannot say which of them a move carried, and is one to rebuild (§14.2, question 66)`);
      }
    }
    this.memberStatementConfirmations = store.map("member_statement_confirmations");
    this.configs = store.map("configs");
    this.presenterConfigs = store.map("presenter_configs");
    this.edges = store.map("edges");
    this.identities = store.map("identities");
    this.disclosures = store.map("disclosures");
    this.confirmations = store.map("confirmations");
    this.corrections = store.map("corrections");
    this.correctionReturns = store.map("correction_returns");
    this.rootEndorsed = store.map("root_endorsed");
    this.departedHouseholds = store.map("departed_households");
    this.recoveries = new RecoveryLedger(store);
    this.mandates = new MandateRegister(store);
    this.mandates.departed = (k) => this.isDeparted(k);
    this.householdLedger = new HouseholdLedger(store);
    this.mandateSource = new LocalMandates(this.mandates);
    this.daySource = new LocalDay(this.householdLedger);
    // §13.1. The register is the hub's, so an engine that has not been pointed
    // at one holds nothing. The composition root wires it; the quiet default
    // is the behaviour that was here before the source existed, and what makes
    // an unwired deployment loud is §6.5's refusal to settle a physical box
    // with goods used and no delivery, rather than a screen rendering null.
    this.deliverySource = { async find() { return undefined; } };
    if (
      typeof config.explorationRate !== "number" ||
      !(config.explorationRate > 0)
    ) {
      throw new Error(
        "explorationRate must be greater than zero (SPEC §5). " +
          "There is no default and no bypass."
      );
    }
    if (config.explorationRate > 1) {
      throw new Error("explorationRate must not exceed 1");
    }
    if (typeof config.relyingPartyId !== "string" || config.relyingPartyId.trim() === "") {
      throw new Error(
        "relyingPartyId must be the name a member's device signs for (SPEC §14b). " +
          "There is no default: an engine that cannot place an assertion cannot check one."
      );
    }
    const decisionOrigins = config.decisionOrigins ?? [`https://${config.relyingPartyId}`];
    if (!Array.isArray(decisionOrigins) || decisionOrigins.length === 0 || !decisionOrigins.every(value => {
      const origin = typeof value === "string" ? URL.parse(value) : null;
      return origin !== null && origin.origin === value && (origin.protocol === "https:" ||
        (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)));
    })) {
      throw new Error("Decision origins must be exact HTTPS or HTTP loopback origins.");
    }
    if (!Number.isInteger(config.recoveryGraceDays) || config.recoveryGraceDays < 0) {
      throw new Error("recoveryGraceDays must be an integer of at least zero");
    }
    // OPS-01: the one exception to https is a scope whose own environment is
    // exactly 'local', serving http://127.0.0.1. Nothing else weakens; every
    // other check (exact origin match, hostname equal to relyingPartyId) still
    // applies, and a hostname of anything but the loopback literal still fails.
    const isLocalScopeOrigin = (scope: { environment: string }, origin: URL) =>
      scope.environment === 'local' && origin.protocol === 'http:' && origin.hostname === '127.0.0.1';
    const memberScope = config.memberStatementScope;
    if (memberScope !== undefined) {
      const origin = new URL(memberScope.origin);
      if (Object.keys(memberScope).sort().join(',') !== 'androidAppOrigins,environment,origin' || typeof memberScope.environment !== 'string' || !memberScope.environment || (origin.protocol !== 'https:' && !isLocalScopeOrigin(memberScope, origin)) || origin.origin !== memberScope.origin || origin.hostname !== config.relyingPartyId) {
        throw new Error('Invalid member statement deployment scope');
      }
      try { validateAndroidAppOrigins(memberScope.androidAppOrigins); } catch { throw new Error('Invalid member statement deployment scope'); }
    }
    const decisionScope = config.memberDecisionScope;
    if (decisionScope !== undefined) {
      const origin = new URL(decisionScope.origin);
      if (Object.keys(decisionScope).sort().join(',') !== 'androidAppOrigins,environment,origin' || typeof decisionScope.environment !== 'string' || !decisionScope.environment || (origin.protocol !== 'https:' && !isLocalScopeOrigin(decisionScope, origin)) || origin.origin !== decisionScope.origin || origin.hostname !== config.relyingPartyId) {
        throw new Error('Invalid member decision deployment scope');
      }
      try { validateAndroidAppOrigins(decisionScope.androidAppOrigins); } catch { throw new Error('Invalid member decision deployment scope'); }
    }
    const withdrawalScope = config.memberWithdrawalScope;
    if (withdrawalScope !== undefined) {
      const origin = new URL(withdrawalScope.origin);
      if (Object.keys(withdrawalScope).sort().join(',') !== 'androidAppOrigins,environment,origin' || typeof withdrawalScope.environment !== 'string' || !withdrawalScope.environment || (origin.protocol !== 'https:' && !isLocalScopeOrigin(withdrawalScope, origin)) || origin.origin !== withdrawalScope.origin || origin.hostname !== config.relyingPartyId) {
        throw new Error('Invalid member withdrawal deployment scope');
      }
      try { validateAndroidAppOrigins(withdrawalScope.androidAppOrigins); } catch { throw new Error('Invalid member withdrawal deployment scope'); }
    }
    const freezeScope = <T extends { androidAppOrigins: readonly string[] }>(scope: T): T => Object.freeze({ ...scope, androidAppOrigins: Object.freeze([...scope.androidAppOrigins]) });
    this.config = { ...config, decisionOrigins: Object.freeze([...decisionOrigins]), ...(withdrawalScope === undefined ? {} : { memberWithdrawalScope: freezeScope(withdrawalScope) }), ...(memberScope === undefined ? {} : { memberStatementScope: freezeScope(memberScope) }),
      ...(decisionScope === undefined ? {} : { memberDecisionScope: freezeScope(decisionScope) }) };
    Object.freeze(this.config);
  }

  // ---- presenter catalogue -------------------------------------------------

  /**
   * §5.4. A catalogue is published by the presenter it names, or not at all.
   * The presenter's key signs a canonical form of the version, its name and
   * its products, so nobody else registers catalogues under a presenter's
   * name and a presenter cannot disown one it registered.
   */
  /**
   * §10a. Record the block a merchant composed. **Nothing here reads an item**:
   * what a seller must say is the seller's law, and an engine that judged the
   * contents would be composing them. What is checked is that the merchant's
   * own key signed these bytes, which is what makes the block provable later.
   *
   * It is deployment plumbing, like registering a catalogue or attesting a key,
   * so the specification routes none of it.
   */
  putDisclosure(d: Disclosure): Disclosure {
    const pem = this.identities.get(d.merchant);
    if (!pem) {
      throw unprocessable("unknown_merchant", `no key is registered for ${d.merchant}`);
    }
    let ok = false;
    try {
      ok = verifyDisclosure(d, pem);
    } catch {
      ok = false;
    }
    if (!ok) {
      throw unprocessable("bad_signature", `this disclosure is not signed by ${d.merchant}`);
    }
    const stored: Disclosure = { ...d, items: d.items.map((i) => ({ ...i })) };
    // §10a.5. A product block sits beside the merchant's standing text and
    // never in its place: a block for one product filed under the merchant
    // would replace the terms every other product is shown.
    this.disclosures.set(disclosureKey(d.merchant, d.product), stored);
    return stored;
  }

  private storedConfig(presenter: string, version: string): StoredPresenterConfig | undefined {
    const scoped = this.presenterConfigs.get(JSON.stringify([presenter, version]));
    const legacy = this.configs.get(version);
    if (scoped?.presenter === presenter && scoped.version === version) return scoped;
    return legacy?.presenter === presenter ? legacy : undefined;
  }

  private *catalogues(): IterableIterator<StoredPresenterConfig> {
    yield* this.configs.values();
    yield* this.presenterConfigs.values();
  }

  registerConfig(config: PresenterConfig, signature?: string): PresenterConfig {
    if (this.storedConfig(config.presenter, config.version)) {
      throw conflict("config_exists", `config ${config.version} already exists`);
    }
    const pem = this.identities.get(config.presenter);
    if (!pem) {
      throw unprocessable(
        "unknown_presenter",
        `no key is registered for presenter ${config.presenter}`
      );
    }
    let ok = false;
    try {
      ok =
        signature !== undefined &&
        verifyBy(pem, canonicalConfig(config), Buffer.from(signature, "base64"));
    } catch {
      ok = false;
    }
    if (!ok) {
      throw unprocessable(
        "bad_signature",
        `this catalogue is not signed by ${config.presenter}`
      );
    }
    // One persisted row contains the payload and its local verification marker.
    // Separate snapshots prevent callers or exports from changing verified data.
    // D-1. Revision 3 only when a product entry actually carries a name or a
    // variant; a publication with neither is marked 2, byte-for-byte the same
    // marker it held before revision 3 existed.
    const frozen = structuredClone(config);
    const revision = catalogueHasDisplayFields(config) ? 3 : 2;
    this.presenterConfigs.set(JSON.stringify([config.presenter, config.version]), { ...frozen, __catalogueSignatureFormat: revision });
    return structuredClone(frozen);
  }

  /**
   * Whether two PEMs carry the same key, whatever their line breaks. A PEM
   * that does not parse has no key, and two such are compared as the text
   * they are: without that they were equal to each other, and the second
   * overwrote the first under a free name.
   */
  private static sameKey(a: string, b: string): boolean {
    const der = (pem: string) => {
      try {
        return createPublicKey(pem).export({ type: "spki", format: "der" }).toString("base64");
      } catch {
        return undefined;
      }
    };
    const one = der(a), two = der(b);
    return one === undefined || two === undefined ? a === b : one === two;
  }

  registerIdentity(key: string, publicKeyPem: string, attested = false): void {
    // A key, once attested, is not replaced by a later caller: whoever could
    // overwrite it could sign as the person (clauses 22, 35).
    // §13.2, question 55. A name that claims to be a key is checked against
    // the key. Whoever registers first no longer decides who holds a name.
    if (claimsToBeAKey(key)) {
      let named: string | undefined;
      // A key that does not parse has no name, which is the same refusal: the
      // name claims to be this key's and it is not.
      try { named = nameOf(publicKeyPem); } catch { named = undefined; }
      if (named !== key) {
        throw unprocessable("name_is_not_the_key", `${key} is not the name of this key`);
      }
    }
    const existing = this.identities.get(key);
    // **The same key in a different wrapping is the same key.** A PEM folds at
    // 64 characters by convention and not by rule, so comparing the text made
    // a second registration of the identical key a `409`: a party that knew a
    // household's public key could file it re-wrapped and the household's own
    // enrolment then failed, taking nothing but stopping the member. Found by
    // a review pass on 2026-09-16.
    if (existing !== undefined && !ValenceEngine.sameKey(existing, publicKeyPem)) {
      throw conflict("identity_exists", `a key is already registered for ${key}`);
    }
    // §14.3. The same key registering again is the same household coming back.
    if (this.isDeparted(key)) {
      const row = this.departedHouseholds.get(key)!;
      this.departedHouseholds.set(key, {
        ...row, returned_at: Math.max(Date.now(), row.left_at + 1), signature_generation: randomUUID(),
      });
    }
    this.identities.set(key, publicKeyPem);
    if (attested) this.rootEndorsed.set(key, true);
  }

  /** §7.1. Whether an identity root endorsed this key (clause 2). */
  isRootEndorsed(key: string): boolean {
    return this.rootEndorsed.has(key);
  }

  // ---- offers --------------------------------------------------------------

  createOffer(input: {
    presenter?: string;
    binding: Binding;
    household: string;
    purpose: Purpose;
    config_version: string;
    expires_at: number;
    mandate: string;
    price_band: PriceBand | null;
    giver: string | null;
    candidates: {
      product: string;
      quantity: number;
      predicted_conversion: number | null;
      is_exploration: boolean;
      given_by: string | null;
    }[];
  }): Offer {
    // §13.2, question 55. The shape is refused here and not only where a
    // mandate is recorded: a decided set is verified against whatever key the
    // offer's mandate names, so an offer naming a mandate outside this shape
    // is one a presenter can confirm on the household's behalf.
    if (!isHouseholdName(input.household)) {
      throw unprocessable("name_is_not_the_key", `${input.household} is not a household identifier`);
    }
    if (householdOfMandate(input.mandate) !== input.household) {
      throw unprocessable("name_is_not_the_key", `mandate ${input.mandate} is not this household's`);
    }
    const versions = input.presenter === undefined
      ? [...this.catalogues()].filter(config => config.version === input.config_version)
      : [this.storedConfig(input.presenter, input.config_version)];
    if (versions.length > 1) {
      throw conflict("ambiguous_catalogue", "more than one presenter uses this catalogue version");
    }
    const config = versions[0];
    if (!config) {
      throw notFound(`no presenter config ${input.config_version}`);
    }
    if (config.__catalogueSignatureFormat !== 2 && config.__catalogueSignatureFormat !== 3) {
      throw conflict("catalogue_republication_required", "republish a fresh catalogue version using valence.catalogue.2 or valence.catalogue.3 before creating an offer");
    }
    if (input.candidates.length < 1) {
      throw badRequest("malformed", "an offer needs at least one candidate");
    }
    // One line per product. A product listed twice is one novelty counted
    // twice toward the floor, and a quantity is what a line carries.
    const products = new Set<string>();
    for (const c of input.candidates) {
      // §11.1, question 49, decided 2026-09-15. A collection gives a line one
      // verdict, so two of a thing with one used was `consumed` and charged
      // for both, and the same product may not be split across two lines.
      if (input.binding === "physical" && c.quantity !== 1) {
        throw unprocessable("physical_quantity", `a physical line carries one of ${c.product}; a collection cannot record part of a line`);
      }
      if (products.has(c.product)) {
        throw badRequest("malformed", `product ${c.product} appears twice; use quantity`);
      }
      products.add(c.product);
    }

    const candidates: Candidate[] = input.candidates.map((c) => {
      const entry = Object.hasOwn(config.products, c.product) ? config.products[c.product] : undefined;
      if (!entry) {
        throw notFound(`no product ${c.product} in config ${config.version}`);
      }
      if (input.binding === "physical") {
        // §11.1. Refused at creation rather than at placement: a lorry is a
        // bad place to discover that a product cannot go in a home.
        const periodDays = Math.max(
          1,
          Math.ceil((input.expires_at - Date.now()) / 86_400_000)
        );
        const reason = ineligibleReason(entry.physical, periodDays);
        if (reason) {
          throw unprocessable(
            "not_eligible_for_placement",
            `${c.product} cannot be placed in a home: ${reason}`
          );
        }
      }
      if (c.is_exploration) {
        // §5.1. Exploration is what this household has never been offered by
        // this presenter. A low prediction on a known product is a known
        // dislike, not exploration, and marking a known product would let a
        // presenter satisfy the floor with what it already expects.
        if (this.householdHasSeen(input.household, config.presenter, c.product)) {
          throw unprocessable(
            "not_exploration",
            `candidate ${c.product} does not qualify as exploration`
          );
        }
      }
      return {
        id: randomUUID(),
        product: c.product,
        quantity: c.quantity,
        // §3.1. Taken from the frozen catalogue, never from the request.
        unit_price: entry.price,
        merchant: entry.merchant,
        // Clause 12. Who made it, from the catalogue with the price.
        maker: entry.maker,
        ships: entry.ships,
        // §8. The category travels with the price and the merchant, from
        // the catalogue and never from the request.
        category: entry.category ?? null,
        // D-1. Copied from the catalogue exactly as merchant/maker/ships are;
        // no request field sets it (validate.ts already refuses one that
        // tries, as an unknown field). Spread rather than a plain `name:
        // entry.name` so the key is truly absent when the catalogue gave
        // none, not present with an `undefined` value: the difference
        // matters to `isDeepStrictEqual`, which the node-import dedup checks
        // use to compare a live settlement against a JSON-parsed one.
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.variant !== undefined ? { variant: entry.variant } : {}),
        predicted_conversion: c.predicted_conversion,
        is_exploration: c.is_exploration,
        given_by: c.given_by,
        valence: "offered",
        decided_at: null,
        kept_as: null,
        lineage: null,
      };
    });

    // §5. The floor is checked before anything is written.
    // §5. The floor is the rate's, and it does not bend to what the presenter
    // has left. A presenter that has shown this household everything it has
    // owes it an offer only once its range grows: selling out is not a state
    // a conforming implementation reaches, and a cap that let the floor fall
    // to zero made that sentence false for any small catalogue.
    // Novelty is counted over every catalogue this presenter has registered,
    // not the one this offer names, so a narrower version cannot shrink it.
    const everyProduct = new Set<string>();
    for (const cfg of this.catalogues()) {
      if (cfg.presenter === config.presenter) {
        for (const ref of Object.keys(cfg.products)) everyProduct.add(ref);
      }
    }
    const novelLeft = [...everyProduct].filter(
      (ref) => !this.householdHasSeen(input.household, config.presenter, ref)
    ).length;
    const required = explorationFloor(
      candidates.length,
      this.config.explorationRate
    );
    if (novelLeft === 0) {
      throw unprocessable(
        "nothing_new",
        "this presenter has offered this household everything it has; the floor cannot be met until its range grows"
      );
    }
    const marked = candidates.filter((c) => c.is_exploration).length;
    if (marked < required) {
      throw unprocessable(
        "exploration_floor",
        `offer has ${marked} exploration candidates; ${required} are required for ${candidates.length} candidates`
      );
    }

    // Clause 23. A ceremonial offer carries the band the giver chose, and no
    // candidate in it lies outside that band. A band on any other purpose is
    // a field with no meaning, and is refused as such.
    if (input.purpose === "ceremonial") {
      // §12, §6.5. **A ceremonial box is refused, and the reason is that the
      // payer and the signer are different people.** Clause 25 makes the giver
      // the party charged; §6.5 makes the household's signature over the
      // settlement statement the application for a consumed line. On a
      // physical ceremonial offer the person charged takes no act at
      // settlement and the person who acts pays nothing, which is the premise
      // §6.5 rests on. **Giving the statement to the giver instead is shut**:
      // it lists what the recipient used, which is the candidates clause 24
      // keeps from the giver and the signal clause 16 and §7.2 forbid.
      //
      // A shape that would work is recorded rather than built, because nothing
      // asks for this combination today: the giver's choice of band is an
      // authorisation made in advance and bounded by the band, so a consumed
      // line could settle as a kept line inside it. Refusing is one line and
      // opens again; the alternative is a design nothing exercises.
      if (input.binding === "physical") {
        throw unprocessable(
          "ceremonial_is_digital",
          "a ceremonial offer is digital: the giver pays and the recipient signs, so a physical box would charge a party that signed nothing (§12, §6.5)"
        );
      }
      if (!input.price_band) {
        throw badRequest("malformed", "a ceremonial offer carries a price_band");
      }
      if (!input.giver) {
        throw badRequest("malformed", "a ceremonial offer names its giver, who pays");
      }
      // §13.2, question 58. The giver is the name its signature is checked
      // against (question 64), so it is a key, as the recipient is. A name
      // that is not one was first-come at `/_identities`, and the third
      // refutation pass over question 64 measured a presenter registering its
      // own key under `grandmother-tanaka`, signing, presenting and settling
      // 2,100 against that name.
      if (!isHouseholdName(input.giver)) {
        throw unprocessable("name_is_not_the_key", `giver ${input.giver} is not a household identifier`);
      }
      for (const c of candidates) {
        // The band bounds what a recipient's choice costs the giver: the line,
        // not the unit. Five units inside the band is five times the band.
        const line = c.unit_price * c.quantity;
        if (line < input.price_band.min || line > input.price_band.max) {
          throw unprocessable(
            "outside_band",
            `candidate ${c.product} at ${line} lies outside the band ${input.price_band.min} to ${input.price_band.max}`
          );
        }
      }
    } else if (input.price_band || input.giver) {
      throw badRequest("malformed", "price_band and giver belong to a ceremonial offer only");
    }

    const offer: Offer = {
      id: randomUUID(),
      binding: input.binding,
      household: input.household,
      presenter: config.presenter,
      purpose: input.purpose,
      // §5.4. Whether an identity root endorsed this presenter's key, or the
      // key is merely registered here. A rename is a second identity, and a
      // household is entitled to see which kind it is dealing with.
      presenter_attested: this.rootEndorsed.has(config.presenter),
      price_band: input.price_band,
      giver: input.giver,
      config_version: config.version,
      presented_at: null,
      expires_at: input.expires_at,
      state: "drafted",
      exploration_floor_met: true,
      mandate: input.mandate,
      candidates,
      // §10a. Frozen here, like the prices, so that what a person decided on is
      // what they were shown. One per merchant named on a candidate; a merchant
      // with none makes the offer refusable at the decision (§10a.3) rather
      // than at creation, because a presenter composing an offer is not the
      // party that can fix another merchant's missing block.
      disclosures: [
        ...new Map(
          candidates
            // §10a.5. The merchant's standing text, and beside it the block
            // for this product where the merchant registered one. The
            // product block carries only what differs, and the screen
            // renders it beside that product's line and nothing else.
            .flatMap((c) => [
              this.disclosures.get(disclosureKey(c.merchant, null)),
              this.disclosures.get(disclosureKey(c.merchant, c.product)),
            ])
            .filter((d): d is Disclosure => d !== undefined)
            .map((d) => [disclosureKey(d.merchant, d.product), d] as const)
        ).values(),
      ],
      reminders_sent: 0,
      decided_at: null,
    };
    this.assertCandidateIdentifiers(offer);
    this.offers.set(offer.id, offer);
    for (const c of candidates) this.candidateIndex.set(c.id, offer.id);
    return offer;
  }

  /**
   * §12, question 64. The terms a gift's giver signs, as this host reads them.
   * The giver recomputes them from the offer rather than trusting these.
   */
  giftTerms(offerId: string): GiftTerms {
    const offer = this.mustGet(offerId);
    if (!offer.giver || !offer.price_band) throw conflict("not_a_gift", `offer ${offerId} names no giver`);
    return {
      host: this.config.relyingPartyId,
      offer: offer.id, giver: offer.giver, recipient: offer.household, presenter: offer.presenter,
      price_band: { min: offer.price_band.min, max: offer.price_band.max },
      upper_bound: this.upperBound(offer), expires_at: offer.expires_at,
    };
  }

  async present(offerId: string, now = Date.now(), giverSignature?: PersonalSignature): Promise<Offer> {
    return this.changeOffer(offerId, undefined, () => this.presentOffer(offerId, now, giverSignature));
  }

  private async presentOffer(offerId: string, now: number, giverSignature?: PersonalSignature): Promise<Offer> {
    const offer = this.mustGet(offerId);
    if (offer.state !== "drafted") {
      throw conflict("bad_state", `cannot present an offer in ${offer.state}`);
    }
    if (offer.expires_at <= now) {
      throw unprocessable("already_expired", "expires_at is in the past");
    }
    // §10a.3. Every merchant named on this offer has a disclosure on it.
    //
    // **This is the point where refusing costs least**, and the first version
    // of §10a refused at the decision instead. Its stated reason was that
    // refusing at creation would let one merchant's omission stop a presenter
    // offering anything at all, and a refutation pass on 2026-09-12 showed the
    // reasoning backwards: refusing at creation costs the presenter one
    // candidate, and refusing at the decision costs a household the whole
    // signed set, because `decide` is all-or-nothing. The person had already
    // read it, decided and signed.
    //
    // Presentation is the third option neither version considered. The offer
    // is complete, the presenter is still the party acting, and the household
    // has not seen anything yet. **The check at the decision stays**, because
    // an offer imported under §14.2 never passed through this host's `present`.
    for (const candidate of offer.candidates) {
      const block = offer.disclosures.find(
        (d) => d.merchant === candidate.merchant && d.product === null
      );
      if (!block) {
        throw unprocessable(
          "disclosure_missing",
          `${candidate.merchant} has no disclosure on this offer`
        );
      }
    }
    // §6.5, §11.2. **This presenter's** next box does not come while its last
    // one's statement stands unsigned. A household whose collection found
    // goods used owes a signature over that statement before anything is
    // charged, and the weekly swap is the only pressure this specification
    // puts on it. Nothing accrues on the rail.
    if (
      offer.binding === "physical" &&
      this.hasUnsignedStatement(offer.household, offer.presenter, offer.id)
    ) {
      // The refusal names nothing. Naming the waiting offer put an id in a
      // message, and the message is now about this presenter's own offer
      // anyway, so there is nothing here another party could learn.
      throw unprocessable(
        "statement_unsigned",
        "an earlier box this presenter sent was collected with goods used and its settlement statement is not signed"
      );
    }
    // §6.4. The reserve is the upper bound of what this offer can ever settle
    // at: every candidate kept, at the frozen price.
    // Clauses 46 and 58. The mandate is checked at presentation: it has not
    // lapsed, and what this offer could cost at merchants the registry does
    // not list is inside the ceiling the person signed. A mandate with no
    // record is left alone, because a deployment may carry mandates outside
    // this engine, and refusing every offer would be a gate rather than a
    // protection.
    const mandate = await this.mandateFor(offer);
    if (mandate && mandate.lapses_at <= now) {
      throw unprocessable("mandate_lapsed", `mandate ${offer.mandate} lapsed and was not renewed`);
    }
    // Clause 46, question 65, decided 2026-09-19. **The ceiling is the payer's.**
    // A gift charges its giver, so the giver's tightest out-of-network ceiling
    // is read and the recipient's is not, as question 60 did for the daily
    // ceiling; the recipient's lapse above is still its own mandate's. A giver
    // that holds no mandate here sets no ceiling, as an unknown mandate does.
    //
    // Clause 47 and §16.2, question 68, decided the same day. **A household's
    // own offers are held to the tightest ceiling across every mandate it
    // holds, and not to the one the offer names.** `MandateRegister.record`
    // asks for co-signers only where the identifier already has a row, so a
    // household holding `.1` with a ceiling of 0 and a co-signer recorded
    // `.2` at version 1, alone, with any ceiling it liked: measured
    // 2026-09-19, loosening `.1` was refused `unsigned` and an offer of
    // 1,200 entirely out of network presented under `.2`. Recording a
    // second label is still the household's alone, which is why question
    // 56's first attempt was refused. **A mandate naming a co-signer nobody
    // holds does now bind every label**, which the first refutation pass over
    // question 68 measured and this comment had denied: the household is held
    // until that mandate lapses, which §16.1 bounds at 400 days.
    //
    // The named mandate is live here and is one of this household's, so the
    // minimum is the tightest of the two views even where the source's
    // reading of "live" differs from this one. **Which mandates are live is
    // read against two different clocks depending on the deployment.** The
    // local source reads its rows against this engine's `now`, as it does for
    // a giver (question 66's fifth refutation pass). The remote source does
    // not send `now`: each of its reads is a separate request answered at the
    // hub's own clock, so on a split deployment the hub decides when a lapse
    // takes effect, and two reads within one settlement can be answered at two
    // different moments. The first refutation pass over question 68 found
    // this comment claiming otherwise. A household with no mandate here is
    // left alone, as before both questions.
    const ceiling = offer.giver
      ? await this.outOfNetworkRead(offer.giver, now)
      : mandate
        ? Math.min(
            mandate.ceiling_out_of_network,
            (await this.outOfNetworkRead(offer.household, now)) ?? Infinity
          )
        : null;
    if (ceiling !== null) {
      // What a maker or merchant gave is never charged (clause 10), so it is
      // nothing the payer could spend outside the network either, as it is
      // nothing in §6.4's upper bound. Named by the first refutation pass
      // over question 65.
      const outside = offer.candidates
        .filter((c) => !c.given_by && !(this.config.isInNetwork ?? (() => true))(c.merchant))
        .reduce((sum, c) => sum + c.unit_price * c.quantity, 0);
      if (outside > ceiling) {
        throw unprocessable(
          // §16.6 names this refusal `mandate_ceiling_out_of_network`, and the
          // engine answered to `over_ceiling` from the day the section was
          // written. **The section's whole subject is that a person must be
          // able to tell one `422` from another**, and a name it does not list
          // is one nobody can look up. A conformance probe asserted the wrong
          // one, so the suites were certifying the departure. Measured and
          // corrected 2026-09-13 by `scripts/refusals.py`, which exists
          // because no mutation can find a refusal that answers to the wrong
          // word: stopping a refusal breaks a probe, renaming it breaks none.
          "mandate_ceiling_out_of_network",
          `this offer could cost ${outside} at merchants outside the network, above the ceiling of ${ceiling}`
        );
      }
    }

    // §12, question 64, decided 2026-09-19. **A gift is presented only on its
    // giver's signature**, because the reserve below is held against the giver
    // and the giver was whatever household the presenter wrote. Checked last
    // among the refusals, so that a giver is asked to sign only an offer that
    // would otherwise present, and before the reserve, so that nothing is
    // held against a giver who did not sign.
    if (offer.giver) {
      if (!giverSignature) {
        throw unprocessable("gift_unsigned", "a ceremonial offer is presented on its giver's signature over the gift (§12)");
      }
      const key = this.identities.get(offer.giver);
      if (!key) throw unprocessable("unsigned", `no key is registered for giver ${offer.giver}`);
      const giftOrigins = [...this.assertionOrigins, ...(this.config.memberDecisionScope?.androidAppOrigins ?? [])];
      if (!verifyPersonal(canonicalGift(this.giftTerms(offer.id)), giverSignature, key, this.config.relyingPartyId, giftOrigins)) {
        throw unprocessable("bad_signature", "the signature does not cover this gift");
      }
    } else if (giverSignature) {
      throw badRequest("malformed", "only a ceremonial offer carries a giver's signature");
    }

    await this.ledger.reserve({
      requestId: offer.id,
      // Clause 25. A ceremonial offer is the giver's to pay; the recipient of
      // a return gift is never the party charged.
      household: offer.giver ?? offer.household,
      amount: this.upperBound(offer),
      expiresAt: offer.expires_at,
    });
    offer.state = "presented";
    offer.presented_at = now;
    if (offer.binding === "physical") {
      this.recoveries.open({
        offer: offer.id,
        dueAt: offer.expires_at,
        graceDays: this.config.recoveryGraceDays,
      });
    }
    return this.commit(offer);
  }

  /** A contextual assertion is never accepted through the legacy decision API. */
  async decideMember(envelope: MemberDecisionEnvelope, decisions: Parameters<ValenceEngine['decide']>[1], assertion: Assertion, now = Date.now()): Promise<Offer> {
    const fixed = structuredClone(envelope), lines = structuredClone(decisions), proof = structuredClone(assertion);
    return this.changeOffer(fixed.offer, now, () => this.decideInternal(fixed.offer, lines, proof, now, fixed), "decision");
  }

  async decide(
    offerId: string,
    decisions: { candidate: string; valence: Valence; kept_as?: KeptAs; lineage?: string }[],
    signature: string | Assertion,
    now = Date.now()
  ): Promise<Offer> {
    const lines = structuredClone(decisions), proof = structuredClone(signature);
    return this.changeOffer(offerId, now, () => this.decideInternal(offerId, lines, proof, now), "decision");
  }

  private async decideInternal(
    offerId: string,
    decisions: { candidate: string; valence: Valence; kept_as?: KeptAs; lineage?: string }[],
    signature: string | Assertion,
    now: number,
    memberEnvelope?: MemberDecisionEnvelope
  ): Promise<Offer> {
    const offer = this.mustGet(offerId, now);
    if (offer.state !== "presented") {
      throw conflict("bad_state", `cannot decide an offer in ${offer.state}`);
    }
    // Clause 35. A confirmation is the person's signature over the decided
    // set. The key is the one registered for the offer's mandate; a set with
    // no key, no signature, or a signature over some other set is refused
    // before anything is written.
    const mandateKey = this.householdKeyFor(offer);
    if (!mandateKey) {
      throw unprocessable("unsigned", `no key is registered for the household of mandate ${offer.mandate}`);
    }
    // §10.5. Two shapes, and the canonical form is what is signed in both:
    // once directly, and once as the challenge inside an authenticator's own
    // client data. A passkey cannot sign bytes a caller hands it.
    if (memberEnvelope && (offer.binding !== "digital" || decisions.length !== offer.candidates.length ||
        new Set(decisions.map(d => d.candidate)).size !== offer.candidates.length ||
        decisions.some(d => !offer.candidates.some(c => c.id === d.candidate) ||
          !["kept", "returned"].includes(d.valence) || (d.valence === "kept" && d.kept_as !== "self") || d.lineage !== undefined))) {
      throw badRequest("malformed", "member decisions require an explicit self-keep or refusal for every digital candidate");
    }
    const covered = memberEnvelope
      ? typeof signature !== "string" && verifyMemberDecision(memberEnvelope, signature, mandateKey,
          this.config.memberDecisionScope, this.config.relyingPartyId, canonicalDecisions(offerId, decisions).toString(), offer, now)
      : typeof signature === "string"
        ? verifyDecisions(offerId, decisions, signature, mandateKey)
        : verifyDecisionAssertion(offerId, decisions, signature, mandateKey, this.config.relyingPartyId, this.config.decisionOrigins);
    if (!covered) {
      throw unprocessable("bad_signature", "the signature does not cover this decided set");
    }
    // §10.5. A confirmation is used once. The cost is named in the
    // specification rather than hidden: an ed25519 signature over the same
    // set is the same bytes, so a person who withdraws and confirms the
    // identical set again with a bare signature is refused and signs a
    // changed set or signs again with a device whose signature differs.
    const used = this.confirmations.get(offerId) ?? [];
    const confirmation = confirmationToken(
      mandateKey,
      typeof signature === "string" ? signature : signature.signature
    );
    if (used.includes(confirmation)) {
      throw unprocessable(
        "confirmation_reused",
        "this confirmation has already been used for this offer"
      );
    }
    // What this decision spends. Written only if every check below passes,
    // because §10.5 says nothing is written on refusal.
    const spent = [confirmation];
    // §10.5: nothing is written on refusal. Every line is checked before any
    // line is applied, so a set that is refused leaves the offer as it was
    // and the written set is always the signed set.
    const plan: { candidate: Candidate; d: (typeof decisions)[number] }[] = [];
    const seen = new Set<string>();
    for (const d of decisions) {
      const candidate = offer.candidates.find((c) => c.id === d.candidate);
      if (!candidate) throw notFound(`no candidate ${d.candidate} in this offer`);
      if (seen.has(d.candidate)) {
        throw badRequest("malformed", `candidate ${d.candidate} decided twice in one set`);
      }
      seen.add(d.candidate);
      if (candidate.valence !== "offered") {
        throw conflict(
          "already_decided",
          `candidate ${d.candidate} is already ${candidate.valence}`
        );
      }
      this.assertValenceAllowed(offer, d.valence);
      if (d.valence === "kept") {
        if (!d.kept_as) {
          throw badRequest("malformed", "kept requires kept_as");
        }
        if (d.kept_as === "gift") {
          if (!d.lineage) {
            throw badRequest("malformed", "kept_as gift requires a lineage edge");
          }
          if (!this.edges.has(d.lineage)) {
            throw notFound(`no lineage edge ${d.lineage}`);
          }
        }
      } else if (d.kept_as || d.lineage) {
        throw badRequest(
          "malformed",
          "kept_as and lineage are only present when kept"
        );
      }
      plan.push({ candidate, d });
    }
    // §10a.3. Every merchant named in the decided set has a disclosure on this
    // offer, and it still verifies against that merchant's key. The check runs
    // after the plan is built and before anything is written, so a refusal
    // leaves the offer as it was.
    //
    // **It is checked here rather than at creation** because the party that
    // composes an offer is not the party that can supply another merchant's
    // block, and refusing at creation would let one merchant's omission stop a
    // presenter from offering anything at all.
    for (const { candidate } of plan) {
      // §10a.5. The merchant's standing text is what is required; a product
      // block sits beside it and never stands in for it.
      const block = offer.disclosures.find(
        (d) => d.merchant === candidate.merchant && d.product === null
      );
      if (!block) {
        throw unprocessable(
          "disclosure_missing",
          `${candidate.merchant} has no disclosure on this offer`
        );
      }
      // **This second check is not the same check as the one at registration**,
      // and the difference is §14.2's import. `putDisclosure` verifies against
      // the merchant's key and an identity cannot be replaced, so a block this
      // host recorded will always verify again. **An imported offer carries the
      // blocks the sending host froze onto it**, signed by keys this host may
      // not hold and may never have held, and nothing on that route verifies
      // them. So the check fires exactly where it is needed and nowhere else.
      //
      // Written down on 2026-09-12 because a refutation pass asked what probe
      // reaches it, and the answer is that no probe in the conformance suite
      // can: the suite cannot present a block signed by a key the host lacks
      // without importing an offer, which `exit/` does and `disclosure/` does
      // not. It is proven by `engine/test/` instead.
    }
    // **Every block on the offer is verified, not one per candidate.**
    // §10a.5's product blocks reach the approval and the statement as the
    // merchant's word, and the loop above finds only the standing text, so a
    // product block that arrived by import signed for another product, or
    // signed by nobody, was rendered unverified. Found by a refutation pass on
    // 2026-09-12, hours after the product key was added.
    for (const block of offer.disclosures) {
      const pem = this.identities.get(block.merchant);
      let ok = false;
      try {
        ok = pem !== undefined && verifyDisclosure(block, pem);
      } catch {
        ok = false;
      }
      if (!ok) {
        throw unprocessable(
          "disclosure_missing",
          `the disclosure for ${block.merchant} does not verify`
        );
      }
    }
    // §16.3, §16.5, decided 2026-09-19. **A set that this decision completes
    // keeps the window and the ceiling live at this moment**, whatever lapses
    // afterwards. Read before anything is written, so that a decision is
    // never half-applied, and then checked again, because the read is the one
    // wait in this method and another decision could have reached the same
    // lines during it. A read that fails records the last value this host
    // read for that household and refuses nothing; one it has never read for
    // that household refuses (`readOrLast`, decided 2026-09-20).
    const planned = new Map(plan.map(({ candidate, d }) => [candidate.id, d.valence]));
    const completes = offer.candidates.every((c) => c.valence !== "offered" || planned.has(c.id));
    // A physical box can owe what its collection finds, whatever the household
    // said of its lines, so its ceiling is always read.
    const mayOwe = offer.binding === "physical" || offer.candidates.some((c) => {
      const v = planned.get(c.id) ?? c.valence;
      return (v === "kept" || v === "defaulted") && !c.given_by;
    });
    const fixed = completes ? await this.protectionsAt(offer, now, mayOwe) : undefined;
    const current = this.offers.get(offerId);
    if (
      !current || current.state !== "presented" ||
      current.candidates.some((c) => planned.has(c.id) && c.valence !== "offered") ||
      (this.confirmations.get(offerId) ?? []).includes(confirmation)
    ) {
      throw conflict("already_decided", "another decision reached this set while it was being checked");
    }
    for (const { candidate, d } of plan) {
      if (d.valence === "kept") {
        candidate.kept_as = d.kept_as!;
        candidate.lineage = d.lineage ?? null;
      }
      candidate.valence = d.valence;
      candidate.decided_at = now;
    }
    if (offer.candidates.every((c) => c.valence !== "offered")) {
      offer.state = "decided";
      // §16.5. The cooling window starts when the set is signed, not when the
      // offer was presented.
      offer.decided_at = now;
      // Clause 8. The person's own copy of what they were shown and what they
      // said to each of it. Reported here rather than at settlement, because a
      // copy that arrived only when something was bought would hold the
      // purchases and lose the refusals, which are the half no merchant holds
      // across merchants.
      await this.daySource.reportOffer({
        id: offer.id,
        household: offer.household,
        presenter: offer.presenter,
        recorded_at: now,
        offer: structuredClone(offer),
      });
    }
    this.confirmations.set(offerId, [...used, ...spent]);
    // §10.5: nothing is written on refusal. **The record went in before the
    // day was told**, which is the last thing here that can fail, so a day
    // source that threw left `decided_protections` on the disk of a set the
    // disk still held as `presented`. Measured by the second refutation pass
    // over question 68. It is written beside the commit instead, past every
    // wait, so the two land together or neither does.
    if (offer.state === "decided") this.decidedProtections.set(offer.id, fixed!);
    this.commit(offer);
    if (offer.state === "decided") await this.settleIfNothingOwed(offer, now, true);
    return offer;
  }

  /**
   * §6.4, question 62, decided 2026-09-19. **A set that owes nothing settles
   * at nothing, at once, and releases its reserve.** Before this, a set the
   * household decided with every line returned, or one that expired with
   * nothing kept, held its reserve until the presenter settled it at 0, and
   * nothing obliged the presenter to. §6.4's table already said expiry with
   * nothing kept releases. Measured by the fifth refutation pass over
   * question 57: such a set could not move, because its reserve was here, so
   * the household's record of what it refused did not reach the host it moved
   * to, and a presenter that wanted that record gone had only to leave the
   * zero-settle unmade.
   *
   * **Where it happens**: at the decision itself, and at the household's
   * export for everything else, which is a set whose cooling window has
   * closed since, an offer that expired, and a box a collection resolved with
   * nothing used. A set inside a cooling window can be taken back and decided
   * again, so it waits. Nothing here settles on a timer, so a reserve on an
   * expired offer is still held until the presenter settles or the household
   * exports; §6.4's release at expiry is met at the first of those. A refusal
   * of any kind leaves the set as it was, because this is the engine tidying
   * up and not a party asking.
   */
  private async settleIfNothingOwed(offer: Offer, now: number, insideTransition = false): Promise<boolean> {
    if (offer.state !== "decided" && offer.state !== "expired") return false;
    // What a household kept and a maker or merchant gave is never charged
    // (clause 10), so a set of gifts kept owes nothing either; a second
    // refutation pass found it waiting for its presenter like the declines.
    const owes = offer.candidates.some((c) =>
      ((c.valence === "kept" || c.valence === "defaulted") && !c.given_by) || c.valence === "consumed" || c.valence === "lost");
    if (owes || this.settlements.has(offer.id)) return false;
    // **A box is not finished until it has been collected.** §11.2 lets the
    // household say `returned` of a line, and the collection overrules that
    // with what it finds. A first refutation pass measured this settling a
    // box at 0 on the household's word alone, after which the collection was
    // refused on a settled offer: a household ate the box for free.
    if (offer.binding === "physical" && (this.recoveries.for(offer.id)?.collected_at ?? null) === null) return false;
    if (this.ledger.get(offer.id)?.status !== "held") return false;
    try {
      await this.settleInternal(offer.id, now, {}, undefined, insideTransition);
      return true;
    } catch (err) {
      if (err instanceof ValenceError) return false;
      throw err;
    }
  }

  /**
   * Question 62. Settle at nothing every set of this household's, or one it
   * pays for as a giver, that owes nothing and still holds a reserve here.
   * The export asks first, so that what a move carries is what has finished.
   */
  async settleWhatOwesNothing(household: string, now = Date.now()): Promise<number> {
    this.sweep(now);
    let settled = 0;
    for (const offer of [...this.offers.values()]) {
      if (offer.household !== household && offer.giver !== household) continue;
      if (await this.settleIfNothingOwed(offer, now)) settled++;
    }
    return settled;
  }

  /**
   * §16.5. The person takes back a signed set inside its cooling window. It is
   * theirs alone and needs no co-signer: withdrawing removes a commitment, and
   * every rule about second signatures is about adding one.
   */
  memberWithdrawalReview(offerId: string, now = Date.now()): { offer: string; decidedAt: number; decisionRevision: string; canonical: string } {
    const offer = this.mustGet(offerId, now), confirmations = this.confirmations.get(offerId) ?? [];
    if (offer.binding !== 'digital' || offer.state !== 'decided' || offer.decided_at === null || !confirmations.length || this.settlements.has(offerId)) {
      throw conflict('not_withdrawable', 'a signed unsettled digital decision is required');
    }
    // A new assertion appends to the retained confirmation register even if
    // the same choices are decided again in the very same millisecond.
    const decisionRevision = createHash('sha256').update(JSON.stringify([
      'valence.member-decision-generation.1', offer.id, offer.decided_at,
      offer.candidates.map(c => [c.id, c.valence, c.kept_as, c.lineage, c.decided_at]), confirmations
    ])).digest('hex');
    const canonical = ['valence.member-withdrawal.1', offer.id, String(offer.decided_at), decisionRevision].join('\n');
    return { offer: offer.id, decidedAt: offer.decided_at, decisionRevision, canonical };
  }

  /** Read eligibility before asking for a ceremony; withdrawMember checks it again at dispatch. */
  async memberWithdrawalEligibility(offerId: string, now = Date.now()) {
    const review = this.memberWithdrawalReview(offerId, now), offer = this.mustGet(offerId, now);
    await this.mandateFor(offer);
    const cooling = longerWindow(await this.coolingRead(offer.household, now), known(this.decidedProtections.get(offer.id)?.cooling_seconds));
    if (cooling === null) throw unprocessable('no_cooling', 'this decision has no cooling window');
    const coolingEndsAt = review.decidedAt + cooling * 1000;
    if (!Number.isSafeInteger(coolingEndsAt) || now >= coolingEndsAt) throw unprocessable('cooling_over', 'the cooling window has closed');
    return { ...review, coolingEndsAt };
  }

  /** The deployment adapter supplies the complete envelope, never a verification boolean. */
  async withdrawMember(envelope: MemberWithdrawalEnvelope, assertion: Assertion, now = Date.now()): Promise<Offer> {
    const fixed = structuredClone(envelope), proof = structuredClone(assertion);
    return this.changeOffer(fixed.offer, now, () => this.withdrawDecisionsInternal(fixed.offer, { assertion: proof }, now, fixed));
  }

  async withdrawDecisions(offerId: string, sent: PersonalSignature, now = Date.now()): Promise<Offer> {
    const proof = structuredClone(sent);
    return this.changeOffer(offerId, now, () => this.withdrawDecisionsInternal(offerId, proof, now));
  }

  private async withdrawDecisionsInternal(offerId: string, sent: PersonalSignature, now: number, memberEnvelope?: MemberWithdrawalEnvelope): Promise<Offer> {
    const offer = this.mustGet(offerId, now);
    if (offer.state !== "decided") {
      throw conflict("bad_state", `cannot withdraw decisions on an offer in ${offer.state}`);
    }
    if (this.settlements.get(offer.id)) {
      throw conflict("bad_state", "this offer has settled");
    }
    // §16.5, §11.2, question 46, decided 2026-09-14. **A collection fixes what
    // is in the home, and a withdrawal cannot re-narrate it.** A physical box
    // whose collection is recorded may not have its decisions taken back:
    // otherwise a household that kept an item, waited for the collection, then
    // withdrew and re-decided it `returned`, kept the goods and paid nothing,
    // with the collection already past and unable to contradict it. That is the
    // silent loss question 46 removes from the merchant, reappearing on the
    // household's side. The household's recourse after a collection is the
    // statement: it confirms or disputes the collection's lines (§6.5), it does
    // not withdraw them. A refutation pass measured the hole on 2026-09-14.
    //
    // Before this, the guard refused only a box with no confirmation at all,
    // which caught a box resolved purely by a collection and missed one the
    // household had also signed a line of.
    if (offer.binding === "physical" && this.recoveries.for(offer.id)?.collected_at != null) {
      throw conflict(
        "not_withdrawable",
        "a collection has recorded what is in the home; dispute the statement rather than withdrawing the decision"
      );
    }
    // §16.5, §14, question 50, decided 2026-09-15. A set that arrived by a move
    // with no confirmation recorded is refused here too: the register is what
    // keeps §10.5 from being replayed once a set is taken back, so a set that
    // lost it on the way stays as it is rather than reopening that replay.
    if ((this.confirmations.get(offer.id) ?? []).length === 0) {
      throw conflict(
        "not_withdrawable",
        "no confirmation is recorded for this set, because a collection resolved it or it arrived without one, so there is nothing to withdraw"
      );
    }
    // §16.5, decided 2026-09-20 after the third refutation pass over question
    // 68. **A signed decision is taken back by a signature over taking it
    // back.** This route asked for nothing, and the guard above is the only
    // reason that was ever tolerable: a set nobody signed is refused there,
    // so what reaches this line is always a set the household signed, and
    // whoever held the offer id could void it. The pass measured a recipient
    // signing `returned` on every line of a gift, which owed nothing and was
    // final, and a caller holding nothing but the offer id taking that back
    // five days later: §12 defaulted the first line at the expiry and charged
    // the giver 1,200 for a gift refused **in writing**. `main` refuses it,
    // because there the window came from the label the offer names and had
    // closed; question 68 made the window the longest across every mandate
    // the household holds, so **the change lengthened the interval in which
    // an unsigned request can void a signed set**, and nothing in three
    // passes had asked what the window's own length is worth to somebody
    // holding an offer id.
    //
    // The moment the set was decided is inside the signed bytes, so a
    // signature covers the set that stands and not the next one. It is not
    // §15's nonce, which binds a request to a person for every route at once.
    const householdKey = this.householdKeyFor(offer);
    if (!householdKey) {
      throw unprocessable("unsigned", `no key is registered for the household of mandate ${offer.mandate}`);
    }
    const withdrawalCovered = memberEnvelope
      ? 'assertion' in sent && verifyMemberWithdrawal(memberEnvelope, sent.assertion, householdKey,
          this.config.memberWithdrawalScope, this.config.relyingPartyId, this.memberWithdrawalReview(offerId, now).canonical, offer, now)
      : verifyPersonal(canonicalWithdrawal(offer.id, offer.decided_at ?? 0), sent, householdKey, this.config.relyingPartyId, this.assertionOrigins);
    if (!withdrawalCovered) {
      throw unprocessable("bad_signature", "the signature does not cover taking this set back");
    }
    // §16.5, question 47, decided 2026-09-15. **A box past its expiry cannot
    // have its signed set taken back.** The reset returns every line the
    // collection did not name to `offered`, and on a box past its expiry the
    // next read turns those lines `lost` once the grace has passed, which is
    // never billed. A household that signed `kept`, let the box expire
    // uncollected and withdrew inside a long cooling window kept the goods and
    // settled at nothing (measured: kept 0, lost 3100, charged 0). Refusing
    // from the expiry rather than from the end of the grace also closes the
    // same move made inside the grace, where the reset lines go `lost` later.
    if (offer.binding === "physical" && now >= offer.expires_at) {
      throw conflict(
        "not_withdrawable",
        "this box is past its expiry, so the signed set stands; what was kept is settled as kept"
      );
    }
    // §16.5, question 68, decided 2026-09-19. **The window is the tightest,
    // which is the longest, across every mandate this household holds**, and
    // not the one the offer's mandate names. `mandateFor` is still called, and
    // called first, because §16.2's `mandate_unknown` belongs wherever the
    // mandate is read: an offer naming a label this household never recorded
    // is refused here as it is at presentation. Its result is not read: the
    // window below comes from every mandate and not from that one.
    await this.mandateFor(offer);
    // §16.5, decided 2026-09-19. **And never shorter than the window the set
    // was decided under.** A lapse since the decision does not end it: the
    // first refutation pass over question 68 measured a take-back 11 seconds
    // into a day's window refused `no_cooling`, because the one mandate that
    // set the window had lapsed.
    const cooling = longerWindow(
      await this.coolingRead(offer.household, now),
      known(this.decidedProtections.get(offer.id)?.cooling_seconds)
    );
    if (cooling === null) {
      throw unprocessable(
        "no_cooling",
        "this mandate has no cooling window, so a signed set is final"
      );
    }
    if (offer.decided_at !== null && now >= offer.decided_at + cooling * 1000) {
      throw unprocessable(
        "cooling_over",
        "the cooling window has closed and the set is final"
      );
    }
    // §16.5, §11.2. **A cooling window takes back what the person signed, and
    // nothing else.** A physical offer reaches `decided` when the collection
    // resolves its last candidate, so this route used to reset the
    // collection's own verdicts too: `consumed` went back to `offered`, the
    // household then signed `returned` over goods it had eaten, and `settle`
    // charged nothing because no candidate said `consumed` any more. The
    // receipt said the goods came back unopened. §11.2's "the household
    // cannot name the verdict" was true of `decide` and false of the system.
    // Found by a refutation pass on 2026-09-12, hours after §6.5 was written
    // to close the same hole on the other side.
    const recovery = this.recoveries.for(offer.id);
    const recorded = new Set([...(recovery?.returned ?? []), ...(recovery?.consumed ?? []), ...(recovery?.missing ?? [])]);
    for (const c of offer.candidates) {
      if (recorded.has(c.id)) continue;
      c.valence = "offered";
      c.kept_as = null;
      c.lineage = null;
      c.decided_at = null;
    }
    offer.state = "presented";
    offer.decided_at = null;
    return this.commit(offer);
  }

  remind(offerId: string, now = Date.now()): Offer {
    this.requireIdleOffer(offerId);
    const offer = this.mustGet(offerId, now);
    if (offer.state !== "presented") {
      throw conflict("bad_state", `cannot remind an offer in ${offer.state}`);
    }
    if (offer.reminders_sent >= this.config.reminderLimit) {
      // Clause 33. Not a rate limit that a caller waits out.
      throw conflict("reminder_limit", "this offer has had its reminder");
    }
    offer.reminders_sent += 1;
    return this.commit(offer);
  }

  async withdraw(offerId: string, now = Date.now()): Promise<Offer> {
    return this.changeOffer(offerId, now, () => this.withdrawOffer(offerId, now));
  }

  private async withdrawOffer(offerId: string, now: number): Promise<Offer> {
    const offer = this.mustGet(offerId);
    // §2.1: withdraw leaves from drafted or presented. A signed decision is
    // the person's, and the presenter cannot void it by withdrawing under it.
    if (offer.state !== "drafted" && offer.state !== "presented") {
      throw conflict("bad_state", `cannot withdraw an offer in ${offer.state}`);
    }
    if (this.ledger.get(offer.id)) {
      await this.ledger.release({ requestId: offer.id, reason: "withdrawn" });
    }
    for (const c of offer.candidates) {
      if (c.valence === "offered") {
        c.valence = "returned";
        c.decided_at = now;
      }
    }
    offer.state = "withdrawn";
    return this.commit(offer);
  }

  /**
   * §6.5. Whether **this presenter** has an earlier physical offer to this
   * household that is waiting for a statement the household could sign now.
   *
   * **The scope is the presenter's own offers, and that is a constitutional
   * requirement rather than a convenience.** Clause 8: a merchant holds what
   * was declined to it and nothing declined elsewhere, and no party but the
   * person holds the union. A block computed across presenters is an engine
   * computing that union and answering a merchant out of it, which is the same
   * objection §16.3 records against the daily ceiling. Suppressing the offer
   * id in the refusal does not cure it: what leaks is the fact that something
   * is unsettled elsewhere, and only the narrower scope removes it. It is also
   * the only version that means the same thing on a split deployment, where
   * each engine holds its own offers and a cross-presenter block silently
   * reaches nothing. Narrowed 2026-09-12 on the founder's decision, after a
   * refutation pass measured the leak.
   *
   * **Only an offer the household can actually settle counts**, which is one
   * in `decided` or `expired`. A refutation pass measured both ends of the
   * alternative. An offer still `presented` after a partial collection refuses
   * `settle` with `409`, so a block that counted it was one the household was
   * forbidden to cure. And a presenter that withdrew such an offer left it
   * unsettleable forever, so the block never lifted and that household could
   * be offered no physical box by anyone, on this engine, for good.
   */
  private hasUnsignedStatement(household: string, presenter: string, except: string): boolean {
    for (const other of this.offers.values()) {
      if (other.id === except || other.household !== household) continue;
      if (other.presenter !== presenter) continue;
      if (other.binding !== "physical" || this.settlements.has(other.id)) continue;
      if (other.state !== "decided" && other.state !== "expired") continue;
      const recovery = this.recoveries.for(other.id);
      if (recovery && recovery.collected_at !== null) {
        // A consumed line owes money and holds the next box. A box with only
        // `missing` lines owes nothing and does not (question 46, R1). A box
        // that also carries a kept, defaulted or consumed line has a statement
        // the household must still sign or dispute, and it holds too, so a
        // household cannot receive the next box by never signing (question 46,
        // decided 2026-09-14). A missing-only box still does not.
        if (recovery.consumed.length > 0) return true;
        if (
          recovery.missing.length > 0 &&
          other.candidates.some((c) => c.valence === "kept" || c.valence === "defaulted" || c.valence === "consumed")
        ) {
          return true;
        }
      }
    }
    return false;
  }

  async settleMemberStatement(envelope: MemberStatementEnvelope, assertion: Assertion, disputed: string[] = [], now = Date.now()): Promise<Settlement> {
    const fixed = structuredClone(envelope), proof = structuredClone(assertion);
    return this.settleInternal(fixed.offer, now, { signed: { assertion: proof }, disputed: [...disputed] }, fixed);
  }

  async settle(offerId: string, now = Date.now(), confirmation: { signed?: PersonalSignature; disputed?: string[] } = {}): Promise<Settlement> {
    return this.settleInternal(offerId, now, confirmation);
  }

  /**
   * §16.3, question 66, decided 2026-09-19. **One payer's settlements run one
   * at a time.** The daily ceiling is read, the ledger is told and the day is
   * told, with awaits between them, so wherever one of those waits on I/O (a
   * ledger whose commit is a round trip, a day read over HTTP) two settles of
   * one payer both read the day before either wrote it. Measured by the third
   * refutation pass over question 64: 2,700 charged against a ceiling of
   * 2,000. This closes it inside one process; two processes settling for one
   * payer are §16.3's standing caveat.
   */
  private async settleInternal(
    offerId: string,
    now = Date.now(),
    confirmation: { signed?: PersonalSignature; disputed?: string[] } = {},
    memberEnvelope?: MemberStatementEnvelope,
    insideTransition = false
  ): Promise<Settlement> {
    if (!insideTransition) this.requireIdleOffer(offerId);
    const offer = this.mustGet(offerId, now);
    const payer = offer.giver ?? offer.household;
    const prior = this.settling.get(payer) ?? Promise.resolve();
    const settle = () => this.settleUnserialised(offerId, now, confirmation, memberEnvelope);
    const run = prior.then(() => insideTransition ? settle() : this.changeOffer(offerId, now, settle));
    const tail = run.then(() => undefined, () => undefined);
    this.settling.set(payer, tail);
    try {
      return await run;
    } finally {
      if (this.settling.get(payer) === tail) this.settling.delete(payer);
    }
  }

  private async settleUnserialised(
    offerId: string,
    now = Date.now(),
    // §6.5. The household's signature over the statement, and the consumed
    // lines it disputes. Both are absent for the digital binding and for a
    // physical box that came back with nothing used.
    confirmation: { signed?: PersonalSignature; disputed?: string[] } = {},
    memberEnvelope?: MemberStatementEnvelope
  ): Promise<Settlement> {
    const offer = this.mustGet(offerId, now);
    // Question 46. Which `lost` lines a collection recorded, and so which are
    // on the statement; the offer alone cannot tell them from the deadline's.
    const missing = this.recoveries.for(offer.id)?.missing ?? [];
    let memberIdentity: string | undefined;
    if (memberEnvelope) {
      const delivery = await this.deliverySource.find(offer.id), key = this.householdKeyFor(offer), sent = confirmation.signed;
      if (!needsStatement(offer, missing) || !delivery || !key || !sent || !("assertion" in sent) ||
          !verifyMemberStatement(memberEnvelope, sent.assertion, key, this.config.memberStatementScope, this.config.relyingPartyId,
            canonicalStatement(offer.id, delivery.carriage, statementLines(offer, confirmation.disputed ?? [], missing)).toString(), offer, now)) {
        throw unprocessable("bad_signature", "Invalid contextual member statement.");
      }
      memberIdentity = memberStatementIdentity(memberEnvelope, sent.assertion);
    }
    const existing = this.settlements.get(offer.id);
    if (existing && offer.state !== "settled") {
      // A settlement written and its offer never marked: what a failed report
      // to the day source left behind before 2026-09-19, when the state moved
      // ahead of it. Found by a second refutation pass over question 62.
      offer.state = "settled";
      this.commit(offer);
    }
    if (existing) {
      const recorded = this.memberStatementConfirmations.get(offer.id);
      if (memberIdentity !== undefined || (recorded !== undefined && confirmation.signed)) {
        if (memberIdentity !== undefined && recorded === memberIdentity) return this.reportDay(existing);
        throw conflict("already_settled", "A different operation settled this offer.");
      }
      // §6.5. Settling is idempotent for the party that only asks for it: a
      // presenter retrying after a timeout gets the settlement that stands.
      // **A household signing is not asking, it is applying**, and handing it
      // the first settlement tells it that the set it signed went through.
      // Two tabs of the same statement, the second disputing a line: the
      // second signature was discarded, the screen read "Signed" and named
      // the first settlement's charge, and the dispute was never recorded.
      // Found by a refutation pass over the reference hub on 2026-09-12.
      if (confirmation.signed) {
        // **The one thing that has to be asked before refusing: is this the
        // signature that settled it?** A household whose signed settle lost
        // its answer re-sends the same bytes, and this told it that its
        // signature "was not what settled it" when it is, byte for byte, with
        // the engine holding the proof. The hub carries no settlement read
        // that could have corrected the impression either. Measured by the
        // second refutation round on 2026-09-12, the night after the refusal
        // itself was written to close the two-tabs hole.
        const sent = confirmation.signed;
        const offered = "signature" in sent ? sent.signature : sent.assertion.signature;
        if (existing.confirmation !== null && existing.confirmation === offered) {
          return this.reportDay(existing);
        }
        throw conflict(
          "already_settled",
          "this box has already settled, and this signature was not what settled it"
        );
      }
      return this.reportDay(existing);
    }
    if (offer.state !== "decided" && offer.state !== "expired") {
      throw conflict("bad_state", `cannot settle an offer in ${offer.state}`);
    }
    const disputed = confirmation.disputed ?? [];
    for (const id of disputed) {
      const candidate = offer.candidates.find((c) => c.id === id);
      if (!candidate) throw notFound(`no candidate ${id} in this offer`);
      // A household disputes the collection's verdict and nothing else: a
      // kept line is one it signed itself at the decision. Since question 46
      // that verdict includes an item the collection recorded missing.
      if (!disputable(offer, id, missing)) {
        throw unprocessable(
          "not_disputable",
          `candidate ${id} is ${candidate.valence}; only a consumed or missing line can be disputed`
        );
      }
    }
    // Question 36, decided 2026-09-12. The collection's record is a proposal,
    // and the household's signature over the settlement statement is what
    // makes a consumed line a purchase. A physical box with goods used
    // settles on that signature or not at all; the household still cannot
    // choose the verdict (§11.2), only confirm the collection's or dispute a
    // line of it.
    let signed: string | null = null;
    if (needsStatement(offer, missing)) {
      // §6.5, 法11条1号. The statement is the screen this application is made
      // on, and the carriage belongs on it. **`null` and `0` are different
      // facts**: 1号 asks for the carriage beside the price 「販売価格に商品の
      // 送料が含まれない場合には」, so a merchant whose price includes it owes
      // no separate figure and records `0`, while `null` is an implementation
      // that never recorded what it did. For a statement the goods have by
      // definition been delivered and collected, so there is a delivery to
      // record. Added 2026-09-12 after a sufficiency pass found the screen
      // rendering null with nothing refusing.
      const carried = await this.deliverySource.find(offer.id);
      if (carried === undefined) {
        throw unprocessable(
          "delivery_missing",
          "a physical box with goods used settles on a statement, and the statement carries the carriage from the delivery record (§6.5, §7.5b)"
        );
      }
      const householdKey = this.householdKeyFor(offer);
      if (!householdKey) {
        throw unprocessable("unsigned", `no key is registered for the household of mandate ${offer.mandate}`);
      }
      const lines = statementLines(offer, disputed, missing);
      // §6.5, question 40. The carriage is inside what the household signed,
      // so a signature made against a different figure no longer verifies.
      const bytes = canonicalStatement(offer.id, carried.carriage, lines);
      const sent = confirmation.signed;
      if (!sent) {
        throw unprocessable(
          "statement_unsigned",
          "a physical box with goods used settles on the household's signature over its statement"
        );
      }
      if (memberEnvelope) {
        if (memberEnvelope.canonical !== bytes.toString()) throw unprocessable("bad_signature", "Statement changed during verification.");
      } else {
        if (!verifyPersonal(bytes, sent, householdKey, this.config.relyingPartyId, this.assertionOrigins)) {
          throw unprocessable("bad_signature", "the signature does not cover this settlement statement");
        }
      }
      signed = "signature" in sent ? sent.signature : sent.assertion.signature;
    } else if (disputed.length > 0) {
      throw unprocessable("not_disputable", "nothing in this settlement was recorded by a collection");
    }
    // §16.5 and §16.3. Both refusals name themselves: four refusals in this
    // section share a status code, and a `422` that says only "unprocessable"
    // is one a person cannot act on and a probe cannot tell from another.
    //
    // Question 68: the call stands for §16.2's `mandate_unknown`, which
    // belongs wherever the mandate is read, and its result is not read; both
    // protections below come from every mandate this household holds.
    await this.mandateFor(offer);
    // §16.5, question 42, decided 2026-09-13. **A cooling window belongs to a
    // set the household signed and to nothing else.** §11 moves a box out of
    // `presented` when a collection resolves its last line, stamping
    // `decided_at` with the collection's own moment, so a box the household
    // never answered sat inside a window: its signature over the statement
    // was refused for the whole window and discarded, while §6.5's block on
    // that presenter's next box stood. A member who set a day lost a day of
    // deliveries after every swap with anything used, and the window
    // protected a decision nobody had made. Where the statement is the
    // application, there is nothing to take back and nothing to cool.
    //
    // **The message no longer promises a settle.** It read "this set settles
    // at N", and nothing in this engine settles on a timer: `sweep` applies
    // expiry and the only settle is the route.
    //
    // §16.5, question 68, decided 2026-09-19. **The window is the tightest,
    // which is the longest, across every mandate this household holds.** A
    // household that had set one on the label its offers named settled at
    // once under a second label it recorded alone.
    //
    // §16.5, decided 2026-09-19. **Never shorter than the window the set was
    // decided under**, which a lapse since the decision does not end.
    //
    // §16.5, decided 2026-09-20 after the third refutation pass over question
    // 68. **The window is asked for only where it can bar the settlement.**
    // It was read before this test and not inside it, on the reasoning that a
    // rule with nothing to disturb rests on nothing a break could catch. What
    // that bought instead: a hub predating question 68 answers the household
    // route without `cooling_seconds`, so the read refuses `hub_refused`, and
    // on a statement settlement that refusal leaves the statement unsigned
    // and §6.5 blocks that presenter's next box. Measured by the pass on a
    // household holding **no mandate at all**: its weekly boxes stop until
    // its host is upgraded, over a protection it has not set. The rule that
    // a window never bars a statement is proven by
    // `statement_ignores_the_window` instead, which is a break of this test.
    const fixed = this.decidedProtections.get(offer.id);
    if (!needsStatement(offer, missing) && offer.decided_at !== null) {
      const coolingSeconds = longerWindow(
        await this.coolingRead(offer.household, now),
        known(fixed?.cooling_seconds)
      );
      if (coolingSeconds != null) {
        const opens = offer.decided_at + coolingSeconds * 1000;
        if (now < opens) {
          throw unprocessable(
            "mandate_cooling",
            `this set cannot settle before ${opens}, the cooling window the person set`
          );
        }
      }
    }

    let kept = 0;
    let consumed = 0;
    let disputedAmount = 0;
    let lost = 0;
    const config = this.storedConfig(offer.presenter, offer.config_version);
    if (!config) {
      // §6.3. A settlement uses the version stamped at creation. A missing
      // version is a failure, never a fallback to the current catalogue.
      throw conflict(
        "config_missing",
        `config ${offer.config_version} is no longer available`
      );
    }
    const lines: SettlementLine[] = [];
    // D-1. `name`/`variant` ride with the candidate they describe, absent
    // when it carried none (see the comment on `Candidate.name`).
    const line = (c: Candidate, amount: number, isDisputed = false) =>
      lines.push({
        candidate: c.id, product: c.product, merchant: c.merchant, maker: c.maker, ships: c.ships,
        ...(c.name !== undefined ? { name: c.name } : {}),
        ...(c.variant !== undefined ? { variant: c.variant } : {}),
        valence: c.valence, amount, disputed: isDisputed,
      });
    for (const c of offer.candidates) {
      if (c.valence === "kept" || c.valence === "defaulted") {
        // §6.2, clause 10. **A gift is never billed to the person who received
        // it, and keeping one is not different from using one.** This branch
        // charged every line at its price and asked nothing about `given_by`,
        // while the branch below had asked since 2026-09-09, so a gift a
        // household kept was charged and a gift it used was free: the rule
        // exactly backwards. Measured on 2026-09-12 by a refutation pass over
        // the hub, on a settlement that read 900 on the screen and committed
        // 3,300 at the ledger, because §6.5's statement puts 0 on a gift
        // whatever its valence. **What a person signs and what they are
        // charged had come apart on the first night of the section written to
        // keep them together.** Every test until then consumed the gift and
        // none kept one.
        const amount = c.given_by ? 0 : c.unit_price * c.quantity;
        kept += amount;
        line(c, amount);
      } else if (c.valence === "consumed") {
        // §6.2. A gift is never billed to the person who received it; anything
        // else used is bought at the merchant's price. No cost basis exists.
        const amount = c.given_by ? 0 : c.unit_price * c.quantity;
        if (disputed.includes(c.id)) {
          // §6.5. A disputed line leaves the rail: it is not charged, and
          // what is owed for it is between the merchant and the household.
          disputedAmount += amount;
          line(c, amount, true);
        } else {
          consumed += amount;
          line(c, amount);
        }
      } else if (c.valence === "lost") {
        // §3.2. Reported for the stock holder and never charged. A missing
        // line the household disputed says so and moves nothing (question 46).
        lost += c.unit_price * c.quantity;
        line(c, c.unit_price * c.quantity, missing.includes(c.id) && disputed.includes(c.id));
      }
    }

    const charged = kept + consumed;

    // §16.3. The daily ceiling is the household's own union across every
    // presenter, so it is summed here and read by nobody else: a presenter
    // learns that this settlement was refused, which is what it learns when a
    // household declines (clause 38).
    //
    // **It is asked before the ledger commits, and it used to be asked
    // after.** §6 says nothing is written on refusal, and that was false at
    // the ledger: the commit went through, the throw followed, the settlement
    // was never written and the offer stayed `decided`, so a second attempt
    // returned the already-committed row and could not undo it. On an adapter
    // that moves money, the household had been charged by a settlement that
    // does not exist. Found by a refutation pass on 2026-09-12; the reserve
    // stays held on refusal, which is what the person's authorisation is for.
    // Question 57: money moves at the host that holds its reserve, and that
    // includes a settlement of nothing. `present` reserves every offer, so an
    // offer this ledger has no row for arrived by a move, and its reserve is
    // at the host it came from. Settling it here as well wrote a second
    // settlement with a second receipt for one offer, and the two hosts then
    // answered `GET /offers/{id}/settlement` differently. Found by the fifth
    // refutation pass on 2026-09-19: an expired offer with every line returned
    // travels, and was settled at 0 at both hosts. `commit` already refused a
    // charge here; this refuses the zero as well, before anything is read.
    // The Meter adapter keeps its holds in memory, so after a restart it
    // refuses here what it already refused at `commit`.
    if (!this.ledger.get(offer.id)) {
      throw conflict("no_reservation", `no reservation for ${offer.id} on this host; it settles where it was presented`);
    }

    // §12 and §16.3, question 60, decided 2026-09-19. **The ceiling is the
    // payer's.** A ceremonial offer names the recipient's mandate and charges
    // the giver, and until this question the recipient's ceiling was read and
    // the recipient's day was counted: a giver with a ceiling of 500 was
    // charged 1200, and a recipient with a ceiling of 500 had a gift it pays
    // nothing for refused. A daily ceiling protects the person whose money
    // moves. The recipient's mandate still governs what the recipient does:
    // the cooling window above, and whether the offer names a mandate at all.
    const payer = offer.giver ?? offer.household;
    // A settlement of nothing adds nothing to the day, so it is not refused
    // on a day already past the ceiling: that refused question 62's own
    // zero-settle for a household that had tightened its ceiling, and the set
    // stayed behind its reserve. Nor is the giver's ceiling asked for, so a
    // hub that predates question 60 cannot refuse a declined gift.
    // §16.3, question 68, decided 2026-09-19. **A household's own settlement
    // reads the tightest ceiling across every mandate it holds**, which is
    // what the giver's branch already does, and for the same reason: a
    // household that had tightened one label settled freely under a second it
    // recorded alone. The payer of an offer with no giver is the household.
    //
    // §16.3, decided 2026-09-19. **And never looser than the ceiling the set
    // was decided under.** Measured by the first refutation pass over question
    // 68: a set decided under a daily ceiling of 500 was charged 900 once the
    // mandate that set it had lapsed, with nobody acting at all.
    const ceilingDaily = charged === 0
      ? null
      : tighterCeiling(
          await this.dailyCeilingRead(offer.giver ?? offer.household, now),
          known(fixed?.ceiling_daily)
        );
    let settledAt = now;
    if (charged > 0 && this.daySource.reserveDaily) {
      settledAt = await this.daySource.reserveDaily({
        offer: offer.id, household: payer, amount: charged, settled_at: now,
        since: (this.config.dayStart ?? utcMidnight)(now), ceiling: ceilingDaily,
      });
    } else if (ceilingDaily != null && charged > 0) {
      const dayStart = (this.config.dayStart ?? utcMidnight)(now);
      // §16.3. The sum comes from the person's own copy, not from this
      // engine's settlements: an engine summing its own is a merchant
      // computing a household's union (clause 38), and two engines would give
      // one household two ceilings.
      const already = await this.daySource.totalSince(payer, dayStart);
      if (already + charged > ceilingDaily) {
        throw unprocessable(
          "mandate_ceiling_daily",
          `${already + charged} would settle for this payer today, above the daily ceiling of ${ceilingDaily}`
        );
      }
    }

    // Past every refusal, so what the ledger is told and what the settlement
    // records are the same event.
    if (charged > 0) {
      await this.ledger.commit({ requestId: offer.id, amount: charged });
    } else {
      await this.ledger.release({ requestId: offer.id, reason: "nothing_kept" });
    }

    const settlement: Settlement = {
      offer: offer.id,
      settled_at: settledAt,
      kept_amount: kept,
      consumed_amount: consumed,
      // §6.5. Not charged here; the merchant's to pursue outside the rail.
      disputed_amount: disputedAmount,
      // §3.2. Reported so the stock holder can see it. Not in `charged`.
      lost_amount: lost,
      charged,
      lines,
      // §6.5. The household's signature over the statement, where one was
      // needed. Null for the digital binding and for a box with nothing used.
      confirmation: signed,
      payer,
      // Clause 11. The presenter is not the seller; it signs for the
      // merchants named on the lines, as their disclosed agent.
      signed_by: offer.presenter,
      signed_as: "agent",
      receipt: createHash("sha256")
        .update(`${offer.id}:${settledAt}:${kept}:${consumed}:${offer.presenter}`)
        .digest("hex"),
    };
    // §14.2, question 66. Made here, said so here, **and said first**: the two
    // writes are separate autocommits on the reference store, and a failure
    // between them left a settlement this host made with no mark, so its day
    // was never told and its giver lost the payment, in silence. A mark with
    // no settlement beside it is read by nothing. Measured by the sixth
    // refutation pass.
    this.settledHere.set(offer.id, true);
    this.settlements.set(offer.id, settlement);
    if (memberIdentity !== undefined) this.memberStatementConfirmations.set(offer.id, memberIdentity);
    // §16.3. The person's own copy, written as the settlement is made. It
    // carries an amount and a date and nothing about what was in the offer: a
    // copy that carried products would be a second vertical ledger on the
    // person's side rather than the person's own.
    // Persist the settlement before reporting so a report failure can be
    // retried without another charge. In a split deployment the hub keeps
    // counting the pending reservation against the payer until it is reported.
    offer.state = "settled";
    this.commit(offer);
    return this.reportDay(settlement);
  }

  /**
   * §16.3. Tell the payer's day what was settled, and answer with the
   * settlement. Question 60: counted to the day of whoever paid.
   *
   * **A retry reports again**, and the day's `record` keeps one row an offer.
   * A settlement whose report failed was otherwise short on the day for the
   * life of the host, because the retry answered with the settlement and told
   * nobody; the third refutation pass over question 64 then settled 1,500 on
   * a ceiling of 2,000 over 1,200 the day had never heard of.
   */
  private async reportDay(settlement: Settlement): Promise<Settlement> {
    // Only a settlement this host made. Counting one a move carried to the
    // day here is what question 63 declined, and a settlement whose
    // provenance this store does not record is one to leave alone.
    if (!this.settledHere.has(settlement.offer)) return settlement;
    await this.daySource.report({
      offer: settlement.offer,
      household: settlement.payer,
      amount: settlement.charged,
      settled_at: settlement.settled_at,
    });
    return settlement;
  }

  // ---- expiry --------------------------------------------------------------

  /**
   * §2.2. The only place the two bindings diverge, and here they do not: an
   * undecided candidate becomes `returned` under both. What differs is the
   * reason, and for `ceremonial` one candidate is shipped instead.
   *
   * There is no parameter that makes an undecided digital candidate `kept`.
   */
  private applyExpiry(offer: Offer, now: number): boolean {
    if (offer.state !== "presented") return false;
    if (offer.expires_at > now) return false;
    if (offer.binding === "physical") {
      // §11. What the route found decides first, and the deadline decides the
      // rest. Silence does not become `returned` here as it does in the
      // digital binding: the goods are in someone's home, and nobody has
      // looked at them yet.
      applyRecovery(offer, this.recoveries.for(offer.id), now);
      if (offer.candidates.every((c) => c.valence !== "offered")) {
        offer.state = "expired";
      }
      return true;
    }
    const undecided = offer.candidates.filter((c) => c.valence === "offered");
    // Clause 25: a default ships if nothing was chosen. A recipient who kept
    // one item and left the rest has chosen; nothing else ships.
    const nothingKept = offer.candidates.every((c) => c.valence !== "kept");
    if (offer.purpose === "ceremonial" && undecided.length > 0 && nothingKept) {
      const first = undecided[0]!;
      first.valence = "defaulted";
      first.decided_at = now;
    }
    for (const c of offer.candidates) {
      if (c.valence === "offered") {
        c.valence = "returned";
        c.decided_at = now;
      }
    }
    offer.state = "expired";
    // Past both guards, so the deadline has passed on an offer that was still
    // presented and something above has changed. The caller writes it back.
    return true;
  }

  /**
   * §11.2. Records a collection against the offer's candidates as they stand
   * at `at`, and folds it in. The offer is read at that time first, so a
   * deadline already passed has made its `lost` before the rules are read
   * rather than depending on whether some earlier read passed a time.
   *
   * §16.3, §16.5, decided 2026-09-19 and moved here on 2026-09-20. **A
   * collection that decides a box fixes the protections live at its own
   * moment**, as a household's signature does. A collection resolves every
   * line, so a box still `presented` is decided by it, and the result is kept
   * only where this collection is the one that decided the box.
   *
   * **It lived on a `collectDeciding` the route called, and that was wrong.**
   * The second refutation pass over question 68 measured it: `collect` decided
   * a box and recorded nothing, and two callers outside the tests call
   * `collect`, one of them the service behind `api-dev.vox.delivery`
   * (`experiments/member-postgres/device-acceptance.ts`). §11.2 exists because
   * every rule of a collection is the engine's, so a rule reachable only
   * through the route is not one. Making this `async` is what it cost, and
   * every caller now awaits it.
   */
  async collect(input: {
    offer: string;
    returned: string[];
    consumed: string[];
    missing?: string[];
    missing_notes?: Record<string, string>;
    at?: number;
  }): Promise<Recovery> {
    const at = input.at ?? Date.now();
    return this.changeOffer(input.offer, at, () => this.collectOffer(input, at));
  }

  private async collectOffer(input: Parameters<ValenceEngine['collect']>[0], at: number): Promise<Recovery> {
    const offer = this.mustGet(input.offer, at);
    // §11.2, question 46. A collection resolves open lines, so it belongs to a
    // box still `presented`, or one `decided` by the household that has not
    // settled (the overrule of a household `returned`, R3). On a `settled`,
    // `withdrawn`, `expired` or `drafted` box it would rewrite fixed facts: a
    // refutation pass on 2026-09-14 recorded a collection accepted on a settled
    // box, writing a consumed line nobody signed and a missing line nobody saw,
    // and on a withdrawn box, overruling the withdraw's own `returned`.
    if (offer.state !== "presented" && !(offer.state === "decided" && !this.settlements.has(offer.id))) {
      throw conflict("bad_state", `cannot record a collection for an offer in ${offer.state}`);
    }
    // The read comes before anything is written, and refuses nothing
    // (`protectionsAt`), so a hub that cannot answer leaves the collection
    // recorded with nothing fixed rather than unrecorded: a courier's
    // collection is not a place to fail closed, since a line the deadline
    // resolves is `lost` and §3.2 never bills a household for `lost`, so the
    // loss would fall on the merchant for goods the household did use.
    const mayOwe = input.consumed.length > 0 ||
      offer.candidates.some((c) => (c.valence === "kept" || c.valence === "defaulted") && !c.given_by);
    const fixed = offer.state === "presented" ? await this.protectionsAt(offer, at, mayOwe) : undefined;
    const row = this.recoveries.collect({ ...input, candidates: offer.candidates, at });
    const after = this.foldRecovery(input.offer, at);
    if (fixed && after.state === "decided" && after.decided_at === at) this.decidedProtections.set(after.id, fixed);
    return row;
  }

  /**
   * Folds a recorded collection into the offer's valences.
   *
   * Called when the route reports, rather than only at expiry, because a
   * collection that happened before the deadline should settle on the day it
   * happened and not on the day the deadline passes.
   */
  applyRecoveryTo(offerId: string, now = Date.now()): Offer {
    this.requireIdleOffer(offerId);
    return this.foldRecovery(offerId, now);
  }

  private foldRecovery(offerId: string, now: number): Offer {
    const offer = this.mustGet(offerId);
    applyRecovery(offer, this.recoveries.for(offerId), now);
    if (
      offer.state === "presented" &&
      offer.candidates.every((c) => c.valence !== "offered")
    ) {
      offer.state = "decided";
      // §16.5. When the collection decides an offer, the moment is the
      // collection's. Without it `decided_at` stayed null and the window that
      // makes a decision final never started, so a physical offer could be
      // taken back at any time until it settled, by anyone holding the offer
      // id and with no signature. Measured 2026-09-11.
      offer.decided_at = now;
    }
    return this.commit(offer);
  }

  sweep(now = Date.now()): Offer[] {
    const touched: Offer[] = [];
    for (const offer of this.offers.values()) {
      if (this.changingOffers.has(offer.id)) continue;
      const before = offer.state;
      if (this.applyExpiry(offer, now)) this.commit(offer);
      if (offer.state !== before) touched.push(offer);
    }
    return touched;
  }

  // ---- notes ---------------------------------------------------------------

  addNote(input: {
    candidate: string;
    author: string;
    text: string;
    shared_with: NoteParty[];
    now?: number;
  }): Note {
    const offerId = this.candidateIndex.get(input.candidate);
    if (!offerId) throw notFound(`no candidate ${input.candidate}`);
    const note: Note = {
      candidate: input.candidate,
      author: input.author,
      text: input.text,
      shared_with: input.shared_with,
      created_at: input.now ?? Date.now(),
    };
    const list = this.notes.get(input.candidate) ?? [];
    // Clause 27: one line, written by oneself. A second line from the same
    // author is refused rather than appended; a count is an aggregate.
    if (list.some((n) => n.author === input.author)) {
      throw conflict("note_exists", "one line per author on a candidate");
    }
    list.push(note);
    this.notes.set(input.candidate, list);
    return note;
  }

  notesFor(candidateId: string): Note[] {
    return this.notes.get(candidateId) ?? [];
  }

  /**
   * Clause 27. The notes a party other than the writer may read: only those
   * the writer chose to share with that party. A line is one line; there is
   * no count, no score and no aggregate here or anywhere.
   */
  notesSharedWith(candidateId: string, party: NoteParty): Note[] {
    return this.notesFor(candidateId).filter((n) => n.shared_with.includes(party));
  }

  // ---- lineage -------------------------------------------------------------

  /**
   * §7.1. Recognition turns on the giver's key being attested and the receipt
   * carrying the merchant's signature. Nothing here reads the client, and no
   * request field names one, so an edge from a fork is accepted on the same
   * terms as an edge from the reference hub (clause 22).
   */
  acceptEdge(input: {
    from: string;
    to: string;
    product: string;
    merchant: string;
    maker: string;
    kind: LineageKind;
    occasion: string;
    receipt: string;
    signature: string;
    now?: number;
  }): LineageEdge {
    const publicKey = this.identities.get(input.from);
    if (!publicKey) {
      throw unprocessable("unattested_key", `key ${input.from} is not attested`);
    }
    if (!verifyEdge(input, publicKey)) {
      throw unprocessable("bad_signature", "signature does not verify");
    }
    const edge: LineageEdge = {
      id: randomUUID(),
      from: input.from,
      to: input.to,
      product: input.product,
      merchant: input.merchant,
      maker: input.maker,
      kind: input.kind,
      occasion: input.occasion,
      receipt: input.receipt,
      signature: input.signature,
      attested: this.rootEndorsed.has(input.from),
      created_at: input.now ?? Date.now(),
    };
    this.edges.set(edge.id, edge);
    // §7.6. The recipient's record holds the fact of receipt and nothing else.
    // No preference, no profile, no score is derived from having received.
    const received = this.receipts.get(edge.to) ?? [];
    received.push({ ref: randomUUID(), at: edge.created_at });
    this.receipts.set(edge.to, received);
    return edge;
  }

  /**
   * §7.2. Acts of the recipient, and nothing else.
   *
   * The giver's own outgoing edges are not returned here and no row carries a
   * reference to the gift it answers, so no field's value or absence reports
   * that a recipient did not respond. §7.7: no total, no network size, no
   * ranking is computed or returned.
   */
  actsVisibleToGiver(giver: string): LineageEdge[] {
    const acts: LineageEdge[] = [];
    for (const edge of this.edges.values()) {
      if (edge.to !== giver) continue;
      if (edge.kind === "gift") continue;
      acts.push(edge);
    }
    return acts.sort((a, b) => a.created_at - b.created_at);
  }

  /**
   * §4.2. One bit: has this household been given this product. Nothing here
   * enumerates, and the caller reaches it only through the route, which
   * requires a grant and leaves a row in the household's own record.
   */
  hasBeenGiven(household: string, product: string, merchant?: string): boolean {
    for (const edge of this.edges.values()) {
      // §7.1. Only an attested edge makes a product known to a household.
      if (edge.attested && edge.to === household && edge.product === product &&
          (merchant === undefined || edge.merchant === merchant)) return true;
    }
    return false;
  }

  receiptsFor(household: string): { ref: string; at: number }[] {
    return structuredClone(this.receipts.get(household) ?? []);
  }

  /**
   * §5 of 04b. The viewer's circle: edges among the people they already know.
   *
   * Two rules shape it. It does not expand past direct edges, because a walk
   * two hops out has begun measuring network size (clause 21). And the
   * viewer's own outgoing edges carry no date and no product, because those
   * are what frame a window in which a response was due; without them the most
   * that can be read is that someone is in the circle and has never acted.
   */
  circleFor(viewer: string): {
    from: string;
    to: string;
    merchant: string;
    kind: LineageKind;
    at: number | null;
    product: string | null;
    attested: boolean;
  }[] {
    const rows = [];
    for (const edge of this.edges.values()) {
      const mine = edge.from === viewer;
      if (!mine && edge.to !== viewer) continue;
      rows.push({
        from: edge.from,
        to: edge.to,
        merchant: edge.merchant,
        kind: edge.kind,
        at: mine ? null : edge.created_at,
        product: mine ? null : edge.product,
        // §7.1, clause 2. Shown rather than filtered: a viewer sees which of
        // their edges rest on a root and which are somebody's word.
        attested: edge.attested,
      });
    }
    return rows;
  }

  /**
   * §10.5, §14.1. What has already confirmed each of these offers, so that a
   * move carries the one-use rule with it. The values are opaque: they name
   * signatures rather than being them, and a receiving host compares them
   * without reading them.
   */
  /**
   * §16.5. **What a decided set was decided under**, and which of those values
   * came from an earlier reading because the source did not answer at the
   * decision. The third refutation pass over question 68 named the silence as
   * unreadable anywhere: the record was the only holder of it and no route
   * exposed it, so a household saw `no_cooling` and could not tell it from a
   * mandate that set no window.
   */
  protectionsOf(offerId: string): FixedProtections | undefined {
    return this.decidedProtections.get(offerId);
  }

  /**
   * §14.2, §16.5, decided 2026-09-20 after the third refutation pass over
   * question 68. **What each of these sets was decided under, for a move.**
   * §16.5 makes recording the window a MUST and reading the recorded one a
   * MUST, and nothing carried the record across §14, so a household lost both
   * by exercising clause 43: at the receiving host its mandates arrive as
   * claims (question 56), so the live reads answer null, and with no record
   * either the set has neither a window nor a fixed ceiling. **That is the
   * shape of question 50's `confirmations`**, a register that lived only in
   * what a host remembered, dropped on the way, and it cost four refutation
   * rounds.
   */
  decidedProtectionsFor(offerIds: string[]): Record<string, FixedProtections> {
    const out: Record<string, FixedProtections> = {};
    for (const id of offerIds) {
      const held = this.decidedProtections.get(id);
      if (held) out[id] = held;
    }
    return out;
  }

  /** §14.2. The receiving end, one offer at a time, never replacing a row. */
  importDecidedProtections(rows: Record<string, FixedProtections>): void {
    for (const [id, fixed] of Object.entries(rows)) {
      if (!this.decidedProtections.has(id)) this.decidedProtections.set(id, fixed);
    }
  }

  confirmationsFor(offerIds: string[]): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const id of offerIds) {
      const spent = this.confirmations.get(id);
      if (spent && spent.length > 0) out[id] = [...spent];
    }
    return out;
  }

  /** The receiving host of a move keeps what the sending host had spent. */
  importConfirmations(rows: Record<string, string[]>): void {
    for (const [id, spent] of Object.entries(rows)) {
      if (!Array.isArray(spent)) continue;
      const here = this.confirmations.get(id) ?? [];
      const merged = [...here];
      for (const token of spent) {
        if (typeof token === "string" && !merged.includes(token)) merged.push(token);
      }
      this.confirmations.set(id, merged);
    }
  }

  /** §14b. The name a member's device signs for, which an assertion names. */
  get relyingPartyId(): string {
    return this.config.relyingPartyId;
  }

  get assertionOrigins(): readonly string[] {
    return this.config.decisionOrigins!;
  }

  /** The registered public key for a name, if there is one. */
  publicKeyFor(key: string): string | undefined {
    return this.identities.get(key);
  }

  edge(id: string): LineageEdge | undefined {
    return this.edges.get(id);
  }

  /**
   * Every edge this household is an endpoint of, in both directions.
   *
   * Not a surface. §7.2 keeps the outgoing edges off the giver's screen, and
   * clause 43 keeps them in the household's own record: what a surface
   * withholds, an export still carries, or a member changing hosts loses what
   * they gave.
   */
  edgesTouching(household: string): LineageEdge[] {
    return [...this.edges.values()].filter(
      (e) => e.from === household || e.to === household
    );
  }

  /** Restores an exported node into an empty engine. Clause 52. */
  /**
   * §14.2, question 51. What an import of this offer is refused for, decided
   * without writing anything, so the route can verify a whole body before it
   * writes any of it. `carrying` holds what the same body has already been
   * verified as bringing, because two offers in one body meet each other's
   * identifiers as surely as they meet the host's.
   */
  checkImportedOffer(
    offer: Offer,
    household: string,
    carrying?: { offers: Set<string>; candidates: Set<string> }
  ): void {
    if (offer.household !== household) {
      throw unprocessable("wrong_household", `offer ${offer.id} belongs to ${offer.household}`);
    }
    // §14.2. An import adds what this host does not hold, and changes nothing
    // it does. A move lands on a host holding none of these offers, so it is
    // unaffected; what this refuses is the other thing the route could do.
    //
    // Measured 2026-09-11, before this line existed: an offer sitting at
    // `presented` was overwritten by an import that said `decided` with every
    // candidate `kept`, and settling it charged 6,000. Nobody signed anything.
    // Clause 35 makes a confirmation the person's signature and §10.5 refuses
    // a decided set without one, and this route walked past both.
    //
    // Verifying the decision instead was considered and ruled out the same
    // day: an assertion names the host it was made for, so a host cannot
    // verify a confirmation made at another, and a move is a claim by the
    // sending host rather than a proof (§14.2).
    //
    // Question 59, decided 2026-09-19. **An offer this host holds that is
    // identical to the arriving one has already been carried**, which is what
    // §14.2 does for an edge and a mandate. A move leaves behind what has not
    // finished moving money (question 57), so the natural next step once it
    // settles is to move again from the same host, and that body carries every
    // offer the first move already brought. Refusing those refused the move,
    // so the record of a box left behind never reached the host the household
    // lives at. An offer that differs is still refused.
    if (carrying?.offers.has(offer.id)) {
      throw conflict(
        "bad_state",
        `offer ${offer.id} is already here, and an import does not change what this host holds`
      );
    }
    const existing = this.offers.get(offer.id);
    if (existing) {
      if (isDeepStrictEqual(existing, offer)) return;
      throw conflict(
        "bad_state",
        `offer ${offer.id} is already here, and an import does not change what this host holds`
      );
    }
    // §14.2 and §6.4, question 57, decided 2026-09-18. **Money moves at the host
    // that holds the reserve.** The import route leaves such an offer behind and
    // names it; this refuses it where something writes one here directly. An offer arriving at `drafted`
    // or `presented` has no reservation on this host's ledger, and measured on
    // the reference the day it was decided, the import took one at `presented`
    // with a `201` and no reserve behind it. §6.4 makes the reserve the upper
    // bound of what an offer may settle at, so an offer that can still be
    // decided and has no reserve is one whose upper bound this ledger has
    // never seen; what stops it charging here is `commit` refusing with
    // `no_reservation`, which is the ledger's answer and not this
    // specification's, and another adapter may answer differently.
    //
    // **The cost is that a proposal in flight is lost by a move**, which the
    // presenter can make again at the host the household arrived at. The other
    // shape considered was presenting it again on arrival, which would reserve
    // here and run the checks a presentation runs; it was refused because
    // arrival would then change the offer, and a move could fail on a rule
    // about an offer the household never made, §5.1's being the plain case.
    if (offer.state === "drafted" || offer.state === "presented" || offer.state === "decided" ||
      (offer.state === "expired" && owesSettlement(offer))) {
      throw conflict(
        "bad_state",
        `offer ${offer.id} is ${offer.state}, and its money moves at the host that holds its reserve`
      );
    }
    // A candidate that arrives without a verdict reads as one already decided
    // (`valence !== "offered"`), so the offer could never be decided again and
    // its lines settle at nothing. Measured the same day, on a body the shape
    // check accepted.
    for (const c of offer.candidates) {
      if (typeof c.valence !== "string" || !c.valence) {
        throw unprocessable("malformed", `candidate ${c.id} arrived with no verdict`);
      }
    }
    this.assertCandidateIdentifiers(offer, carrying?.candidates);
  }

  /** Question 59. This host holds this offer exactly as it arrives. */
  alreadyCarried(offer: Offer): boolean {
    const held = this.offers.get(offer.id);
    return held !== undefined && isDeepStrictEqual(held, offer);
  }

  importOffer(offer: Offer, household: string): void {
    this.checkImportedOffer(offer, household);
    if (this.alreadyCarried(offer)) return;
    this.offers.set(offer.id, offer);
    for (const c of offer.candidates) this.candidateIndex.set(c.id, offer.id);
  }

  private assertCandidateIdentifiers(offer: Offer, carrying?: Set<string>): void {
    const seen = new Set<string>();
    for (const candidate of offer.candidates) {
      if (typeof candidate.id !== 'string' || !candidate.id || seen.has(candidate.id) || carrying?.has(candidate.id) || this.candidateIndex.has(candidate.id)) {
        throw conflict('candidate_conflict', 'Candidate identifiers must have one unambiguous owner.');
      }
      seen.add(candidate.id);
    }
  }

  importSettlement(settlement: Settlement): void {
    this.settlements.set(settlement.offer, settlement);
  }

  importNote(note: Note): void {
    // A new list rather than a push, so an atomic block that takes this write
    // back restores the list as it was (question 53).
    this.notes.set(note.candidate, [...(this.notes.get(note.candidate) ?? []), note]);
  }

  /** §14.2, question 51. The same refusals as `importEdge`, written nowhere. */
  checkImportedEdge(edge: LineageEdge, household: string, carrying?: Map<string, LineageEdge>, supplied?: Readonly<Record<string, string>>): void {
    // Clause 22 holds on a move as it does on arrival: an edge is recognised
    // by the giver's attested key, and an edge that touches neither end of
    // the moving household is not this node's to carry.
    if (edge.from !== household && edge.to !== household) {
      throw unprocessable("wrong_household", `edge ${edge.id} does not touch ${household}`);
    }
    // §14.2, `valence-node/11`. A key the export carries stands in for one this
    // host does not hold: the giver may have left the sending host, and its
    // name is the hash of the key, which the caller has already checked.
    const publicKey = this.identities.get(edge.from) ?? supplied?.[edge.from];
    if (!publicKey || !verifyEdge(edge, publicKey)) {
      throw unprocessable("bad_signature", `edge ${edge.id} does not verify`);
    }
  }

  /**
   * §14.2, question 52. Where an imported edge is written, or nothing when
   * this host already holds it.
   *
   * The signed bytes leave out the id, so an import under one household can
   * sign an edge of its own under the id of another household's edge. Writing
   * it there erased that edge; refusing the import let one household squat an
   * id and block another household's move, which is clause 52 the other way
   * up. So a different edge under a held id is written under an id this host
   * derives from the edge itself. Both measured, on 2026-09-15.
   */
  importedEdgeKey(edge: LineageEdge, carrying?: Map<string, LineageEdge>): string | null {
    const at = (id: string) => carrying?.get(id) ?? this.edges.get(id);
    // The same edge is the same edge wherever this host filed it. A copy
    // re-keyed on one host and the original on another are one edge, and
    // taking both forked a gift's lineage; two separate gifts that happen to
    // sign the same bytes are not the same edge, so only the id this edge
    // arrived under and the ids derived from it are looked at. Both measured
    // on 2026-09-15.
    const digest = createHash("sha256").update(canonicalEdge(edge)).update(edge.signature).digest("hex");
    // Only a suffix this host could have written counts as one: an edge whose
    // own id holds a tilde, which nobody signs or checks, was otherwise filed
    // under the part before it and stayed renamed through every later move.
    const derivedForm = /^(.*)~[0-9a-f]{16}(?:~\d+)?$/.exec(edge.id);
    const base = derivedForm ? derivedForm[1]! : edge.id;
    const derived = (n: number) => (n === 0 ? base : `${base}~${digest.slice(0, 16)}${n === 1 ? "" : `~${n}`}`);
    // A squat on every id this edge could take would otherwise refuse the
    // move of the household that holds the edge, which is the same denial the
    // collision itself was.
    for (let n = 0; n < 32; n += 1) {
      const held = at(derived(n));
      if (held && sameEdge(held, edge)) return null;
      if (!held) return derived(n);
    }
    throw conflict("bad_state", `edge ${edge.id} cannot be filed`);
  }

  importEdge(edge: LineageEdge, household: string): void {
    this.checkImportedEdge(edge, household);
    const key = this.importedEdgeKey(edge);
    if (key === null) return;
    // §7.1. Whether the giver's key is root-endorsed is this host's to say, as
    // it is on arrival; the body's `attested` is the sending host's claim.
    this.edges.set(key, { ...edge, id: key, attested: this.rootEndorsed.has(edge.from) });
  }

  /**
   * §14.2, question 51. Everything a body's offers and edges are refused for,
   * decided before the route writes a row. The import was written in order and
   * stopped at the first refusal, so a move refused at an edge kept the offers
   * written before it and lost the collections and mandates after it, and the
   * retry was refused because those offers were now held.
   */
  checkImport(offers: readonly Offer[], household: string, edges: readonly LineageEdge[], supplied?: Readonly<Record<string, string>>): void {
    const carrying = { offers: new Set<string>(), candidates: new Set<string>() };
    for (const offer of offers) {
      this.checkImportedOffer(offer, household, carrying);
      carrying.offers.add(offer.id);
      for (const c of offer.candidates) carrying.candidates.add(c.id);
    }
    const carryingEdges = new Map<string, LineageEdge>();
    for (const edge of edges) {
      this.checkImportedEdge(edge, household, carryingEdges, supplied);
      const key = this.importedEdgeKey(edge, carryingEdges);
      if (key !== null) carryingEdges.set(key, edge);
    }
  }

  /**
   * §12, §14, question 61. What this household paid as a giver: settlements
   * made here on gifts it gave, and payments it brought from another host.
   * The lines stay out (clause 24).
   */
  paymentsBy(household: string): Payment[] {
    // Only settlements made here, not those a move carried. A
    // recipient's import carries its settled gifts with their settlements, and
    // listing those planted a payment of any amount into a giver that posted
    // nothing (question 61's record, measured by the third refutation pass
    // over question 64). The giver's own record of it travels with the giver.
    const here = [...this.offers.values()]
      .filter((o) => o.giver === household && this.settledHere.has(o.id))
      .map((o) => this.settlements.get(o.id))
      .filter((st): st is Settlement => st !== undefined)
      .map((st) => ({ offer: st.offer, presenter: st.signed_by, settled_at: st.settled_at, charged: st.charged, receipt: st.receipt }));
    const seen = new Set(here.map((p) => p.offer));
    return [...here, ...structuredClone(this.carriedPayments.get(household) ?? []).filter((p) => !seen.has(p.offer))];
  }

  /**
   * Question 61. Gifts this household pays for whose money has not finished
   * moving here: the reserve is held on this host, so a move leaves them and
   * names them, as it does the household's own offers (question 57).
   */
  giftsInFlightBy(household: string, now = Date.now()): string[] {
    this.sweep(now);
    return [...this.offers.values()]
      .filter((o) => o.giver === household && !this.settlements.has(o.id) && this.ledger.get(o.id)?.status === "held")
      .map((o) => o.id);
  }

  /** Question 61. Adds what this host does not hold, as receipts do (question 52). */
  importPayments(household: string, rows: Payment[]): void {
    const held = this.carriedPayments.get(household) ?? [];
    const offers = new Set(held.map((p) => p.offer));
    // Only the five fields are kept. A row arriving with anything else, the
    // lines above all, was stored and exported again as it came, so an
    // export stopped being proof of the shape §14 gives a payment.
    const added = rows
      .filter((p) => !offers.has(p.offer))
      .map(({ offer, presenter, settled_at, charged, receipt }) => ({ offer, presenter, settled_at, charged, receipt }));
    if (added.length) this.carriedPayments.set(household, [...held, ...added]);
  }

  importReceipts(household: string, rows: { ref: string; at: number }[]): void {
    // §14.2, question 52. Adds what this host does not hold. It replaced the
    // household's list, so a second import erased receipts the host recorded.
    const held = this.receipts.get(household) ?? [];
    const refs = new Set(held.map((r) => r.ref));
    const added = rows.filter((r) => !refs.has(r.ref));
    if (added.length) this.receipts.set(household, [...held, ...structuredClone(added)]);
  }

  // ---- reads ---------------------------------------------------------------

  /**
   * A presenter's vertical view of a household: its own offers and nothing
   * declined to anyone else (clause 8). The union across presenters exists
   * only in the household's own export.
   */
  offersForHousehold(household: string, presenter: string, now = Date.now()): Offer[] {
    this.sweep(now);
    return [...this.offers.values()].filter(
      (o) => o.household === household && o.presenter === presenter
    );
  }

  /**
   * The household's union across presenters. This is the person's own record
   * and it is read by nothing but the household's export (clause 8): no route
   * serves it to a presenter.
   */
  unionForHousehold(household: string, now = Date.now()): Offer[] {
    this.sweep(now);
    return [...this.offers.values()].filter((o) => o.household === household);
  }

  /** Clauses 5 and 43. Every catalogue version this presenter registered. */
  configsForPresenter(presenter: string): PresenterConfig[] {
    return [...this.catalogues()].filter((c) => c.presenter === presenter)
      .map(({ version, presenter, products }) => structuredClone({ version, presenter, products }));
  }

  /** Clauses 5 and 43. Every offer this presenter made, whatever its state. */
  offersForPresenter(presenter: string, now = Date.now()): Offer[] {
    this.sweep(now);
    return [...this.offers.values()].filter((o) => o.presenter === presenter);
  }

  settlement(offerId: string): Settlement | undefined {
    return this.settlements.get(offerId);
  }

  /** §6.6, question 70. The corrections appended to this offer's settlement, oldest first. */
  correctionsFor(offerId: string): Correction[] {
    return (this.corrections.get(offerId) ?? []).map((c) => ({ ...c }));
  }

  /**
   * §6.6, question 70. Append a correction that lowers what the household
   * pays, signed by the merchant of record. The signed settlement is not
   * touched. `carriage` is what the household's statement carried for this
   * offer, from the hub's delivery record, or null where it carried none: a
   * refund of a box may return the carriage too, and nothing more.
   *
   * The same correction sent twice is one correction; the same identifier
   * with anything different is refused, so a retry can never become a
   * second reduction.
   */
  appendCorrection(c: Correction, carriage: number | null): { correction: Correction; created: boolean } {
    const settlement = this.settlements.get(c.offer);
    if (!settlement) throw unprocessable("not_settled", `offer ${c.offer} has no settlement to correct`);
    const existing = this.corrections.get(c.offer) ?? [];
    const same = existing.find((e) => e.id === c.id);
    if (same) {
      if (isDeepStrictEqual(same, c)) return { correction: { ...same }, created: false };
      throw conflict("correction_conflict", `correction ${c.id} was already recorded with different content`);
    }
    this.checkCorrection(c, settlement, carriage, existing);
    const stored = { ...c };
    this.corrections.set(c.offer, [...existing, stored]);
    return { correction: { ...stored }, created: true };
  }

  /**
   * §6.6. Every rule a correction is held to beyond its identity, against the
   * settlement it corrects and the corrections before it. Shared by the route
   * and by a move, so a correction arriving from another host meets exactly
   * what one appended here does.
   */
  checkCorrection(c: Correction, settlement: Settlement, carriage: number | null, prior: Correction[]): void {
    const pem = this.identities.get(c.merchant);
    if (!pem) throw unprocessable("unknown_merchant", `no key is registered for ${c.merchant}`);
    if (!verifyCorrection(c, pem)) throw unprocessable("bad_signature", `this correction is not signed by ${c.merchant}`);
    // Only the merchant of record for a line the household was charged for
    // can lower what it paid. A disputed line was never charged (§6.5).
    const charged = settlement.lines
      .filter((l) => l.merchant === c.merchant && !l.disputed && (l.valence === "kept" || l.valence === "consumed"))
      .reduce((sum, l) => sum + l.amount, 0);
    if (charged === 0) throw unprocessable("not_merchant_of_record", `${c.merchant} was charged for nothing on offer ${c.offer}`);
    if (c.corrected_at < settlement.settled_at) {
      throw unprocessable("correction_before_settlement", "a correction cannot predate the settlement it corrects");
    }
    const already = prior.filter((e) => e.merchant === c.merchant).reduce((sum, e) => sum + e.amount, 0);
    const ceiling = charged + (carriage ?? 0);
    if (already + c.amount > ceiling) {
      throw unprocessable(
        "correction_exceeds_charge",
        `corrections of ${already + c.amount} would exceed the ${ceiling} this merchant was paid on offer ${c.offer}`
      );
    }
  }

  /** §6.6, §14.2. The corrections of these offers, for a household's export. */
  correctionsForOffers(offerIds: string[]): Record<string, Correction[]> {
    const out: Record<string, Correction[]> = {};
    for (const id of offerIds) {
      const held = this.corrections.get(id);
      if (held && held.length) out[id] = held.map((c) => ({ ...c }));
    }
    return out;
  }

  /** §14.2. The receiving end, one offer at a time, never replacing what a host holds. */
  importCorrections(rows: Record<string, Correction[]>): void {
    for (const [id, list] of Object.entries(rows)) {
      if (!this.corrections.has(id)) this.corrections.set(id, list.map((c) => ({ ...c })));
    }
  }

  /** §6.6a. What became of this offer's refunds, in the order it arrived. */
  returnsFor(offerId: string): CorrectionReturn[] {
    return (this.correctionReturns.get(offerId) ?? []).map((r) => ({ ...r }));
  }

  /**
   * §6.6a. Append a merchant's signed record that a refund came back, or that
   * it was repaid another way. At most one of each per correction. The same
   * record sent twice is one record; the same correction and state with
   * anything different is refused, so a retry never becomes a second record.
   */
  appendReturn(r: CorrectionReturn): { record: CorrectionReturn; created: boolean } {
    const correction = (this.corrections.get(r.offer) ?? []).find((c) => c.id === r.correction);
    if (!correction) throw new ValenceError(404, "unknown_correction", `offer ${r.offer} has no correction ${r.correction}`);
    const existing = this.correctionReturns.get(r.offer) ?? [];
    const same = existing.find((e) => e.correction === r.correction && e.state === r.state);
    if (same) {
      if (isDeepStrictEqual(same, r)) return { record: { ...same }, created: false };
      throw conflict("return_conflict", `a ${r.state} record for correction ${r.correction} was already recorded with different content`);
    }
    this.checkReturn(r, correction, existing);
    const stored = { ...r };
    this.correctionReturns.set(r.offer, [...existing, stored]);
    return { record: { ...stored }, created: true };
  }

  /**
   * §6.6a. Every rule a return record is held to beyond its identity, against
   * the correction it names and the records before it. Shared by the route
   * and by a move, as `checkCorrection` is.
   */
  checkReturn(r: CorrectionReturn, correction: Correction, prior: CorrectionReturn[]): void {
    // Only a refund can come back. A corrected collection moved no money.
    if (correction.kind !== "refund") throw unprocessable("not_a_refund", `correction ${correction.id} is not a refund`);
    if (r.merchant !== correction.merchant) {
      throw unprocessable("not_merchant_of_record", `correction ${correction.id} is ${correction.merchant}'s, not ${r.merchant}'s`);
    }
    const pem = this.identities.get(r.merchant);
    if (!pem) throw unprocessable("unknown_merchant", `no key is registered for ${r.merchant}`);
    if (!verifyCorrectionReturn(r, pem)) throw unprocessable("bad_signature", `this record is not signed by ${r.merchant}`);
    if (r.at < correction.corrected_at) {
      throw unprocessable("return_before_correction", "a refund cannot come back before it was made");
    }
    if (r.state === "repaid") {
      const returned = prior.find((e) => e.correction === r.correction && e.state === "returned");
      if (!returned) throw conflict("not_returned", `correction ${r.correction} has no record that its refund came back`);
      if (r.at < returned.at) throw unprocessable("return_before_correction", "a refund cannot be repaid before it came back");
    }
  }

  /** §6.6a, §14.2. The return records of these offers, for a household's export, in arrival order. */
  returnsForOffers(offerIds: string[]): Record<string, CorrectionReturn[]> {
    const out: Record<string, CorrectionReturn[]> = {};
    for (const id of offerIds) {
      const held = this.correctionReturns.get(id);
      if (held && held.length) out[id] = held.map((r) => ({ ...r }));
    }
    return out;
  }

  /** §14.2. The receiving end, one offer at a time, never replacing what a host holds. */
  importReturns(rows: Record<string, CorrectionReturn[]>): void {
    for (const [id, list] of Object.entries(rows)) {
      if (!this.correctionReturns.has(id)) this.correctionReturns.set(id, list.map((r) => ({ ...r })));
    }
  }

  // ---- §14.3, a household leaves a host -------------------------------------

  /**
   * Every offer, whatever its state, that still names this identifier: as
   * its recipient or as the giver paying for someone else's. `hub/leave.ts`
   * uses this to tell the household's own offers (deleted with it) from a
   * gift another household gave or received through it (kept, and the reason
   * an identity may still be needed after the household that held it left).
   */
  offersNaming(household: string): Offer[] {
    return [...this.offers.values()].filter((o) => o.household === household || o.giver === household);
  }

  /** §14.3. Whether this offer's reserve is still held on this ledger. */
  reservationHeld(offerId: string): boolean {
    return this.ledger.get(offerId)?.status === "held";
  }

  /**
   * §14.3. Deletes everything this engine holds about one offer: the offer
   * itself, its reserve, and every row keyed by its id, plus the note on each
   * of its candidates. Returns how many rows came out of each table, so a
   * household leaving can report what left with it.
   *
   * This is the engine's half of what §14.3 deletes; the hub's half
   * (deliveries, carriage quotes, deliberations) lives in registers this
   * engine holds no reference to, which is why `hub/leave.ts` calls into
   * three more of them besides this method.
   */
  deleteOfferRecord(offerId: string): Record<string, number> {
    this.requireIdleOffer(offerId);
    const counts: Record<string, number> = {};
    const bump = (key: string, had: boolean) => {
      if (had) counts[key] = (counts[key] ?? 0) + 1;
    };
    const offer = this.offers.get(offerId);
    if (!offer) return counts;
    for (const c of offer.candidates) {
      this.candidateIndex.delete(c.id);
      bump("notes", this.notes.delete(c.id));
    }
    const had = this.ledger.get(offerId) !== undefined;
    this.ledger.forget?.(offerId);
    bump("reservations", had);
    bump("settlements", this.settlements.delete(offerId));
    bump("settled_here", this.settledHere.delete(offerId));
    bump("decided_protections", this.decidedProtections.delete(offerId));
    bump("member_statement_confirmations", this.memberStatementConfirmations.delete(offerId));
    bump("confirmations", this.confirmations.delete(offerId));
    bump("corrections", this.corrections.delete(offerId));
    bump("correction_returns", this.correctionReturns.delete(offerId));
    bump("recoveries", this.recoveries.deleteFor(offerId));
    bump("household_settled", this.householdLedger.deleteSettled(offerId));
    bump("household_offers", this.householdLedger.deleteRecordedOffer(offerId));
    bump("offers", this.offers.delete(offerId));
    return counts;
  }

  /** §14.3. An edge deleted only when both ends name this household (a self-edge); every other edge is another household's record. */
  deleteEdge(id: string): boolean {
    return this.edges.delete(id);
  }

  /** §14.3. This household's own outgoing receipts and the payments it carried from elsewhere. */
  deleteHouseholdOwnRows(household: string): { bare_receipts: number; carried_payments: number; mandate_reads: number } {
    const receipts = this.receipts.delete(household) ? 1 : 0;
    const payments = this.carriedPayments.delete(household) ? 1 : 0;
    // §16.3, §16.5. Keyed `${kind}|${household}`; `ceiling_daily` is read
    // under the payer, which for the household's own offers is itself.
    let reads = 0;
    if (this.lastProtectionRead.delete(`cooling_seconds|${household}`)) reads++;
    if (this.lastProtectionRead.delete(`ceiling_daily|${household}`)) reads++;
    return { bare_receipts: receipts, carried_payments: payments, mandate_reads: reads };
  }

  /**
   * §14.3. The public key for this identifier, deleted only when nothing
   * left standing still names it: **"retained exactly as long as a remaining
   * household's edge or gift needs it to verify, and removed with the last
   * such row."** Callers check `offersNaming` and `edgesTouching` first;
   * this does the deletion once they agree nothing remains.
   */
  deleteIdentity(key: string): { identities: number; root_endorsed: number } {
    return {
      identities: this.identities.delete(key) ? 1 : 0,
      root_endorsed: this.rootEndorsed.delete(key) ? 1 : 0,
    };
  }

  /**
   * §14.3. Records that this household left, once, at the moment it first
   * does: a second call for a household already in this register changes
   * nothing, so `left_at` names the first departure and not a later no-op
   * one. Returns whether this call was the one that wrote it.
   */
  recordDeparture(household: string, at: number): boolean {
    const row = this.departedHouseholds.get(household);
    if (row && this.isDeparted(household)) return false;
    const left = [...(row?.left ?? []), at];
    this.departedHouseholds.set(household, { household, left_at: at, left, returned_at: null });
    return true;
  }

  /** §14.3. Whether `household` left this host and has not come back since. */
  isDeparted(household: string): boolean {
    const row = this.departedHouseholds.get(household);
    return !!row && (row.returned_at === null || row.returned_at < row.left_at);
  }

  householdSignatureGeneration(household: string): string | undefined {
    const row = this.departedHouseholds.get(household);
    if (!row || this.isDeparted(household)) return;
    if (row.signature_generation) return row.signature_generation;
    // Older rows already record the return. Give that enrolment a stable
    // generation before accepting its first signed request.
    const generation = randomUUID();
    this.departedHouseholds.set(household, { ...row, signature_generation: generation });
    return generation;
  }

  /** §14.3. Every departure row this host holds, including households that came back. */
  departures(): Departure[] {
    return [...this.departedHouseholds.values()];
  }

  /** §14.3. The audit row goes after seven years, once no remaining row names the household. */
  forgetDeparture(household: string): boolean {
    return this.departedHouseholds.delete(household);
  }

  /** §7.6b. A note is the writer's: the leaving household's lines go even from a row kept for another. */
  deleteNotesBy(offerId: string, author: string): number {
    const offer = this.offers.get(offerId);
    let removed = 0;
    for (const c of offer?.candidates ?? []) {
      const list = this.notes.get(c.id);
      if (!list) continue;
      const keep = list.filter((n) => n.author !== author);
      removed += list.length - keep.length;
      if (keep.length === list.length) continue;
      if (keep.length) this.notes.set(c.id, keep); else this.notes.delete(c.id);
    }
    return removed;
  }

  mustGet(offerId: string, now?: number): Offer {
    const offer = this.offers.get(offerId);
    if (!offer) throw notFound(`no offer ${offerId}`);
    // The physical binding can change a candidate's valence at the deadline
    // and leave the offer presented, so what decides the write is whether
    // anything changed and not whether the state did.
    if (now !== undefined && !this.changingOffers.has(offerId) && this.applyExpiry(offer, now)) this.commit(offer);
    return offer;
  }

  private requireIdleOffer(offerId: string): void {
    if (this.changingOffers.has(offerId)) throw conflict("offer_busy", "an offer transition is already in progress");
  }

  private async changeOffer<T>(
    offerId: string, now: number | undefined, work: () => Promise<T>, kind: "decision" | "transition" = "transition"
  ): Promise<T> {
    if (kind === "decision" && this.changingOffers.get(offerId) === "decision") {
      throw conflict("already_decided", "another decision for this offer is in progress");
    }
    this.requireIdleOffer(offerId);
    this.mustGet(offerId, now);
    this.changingOffers.set(offerId, kind);
    try {
      return await work();
    } finally {
      this.changingOffers.delete(offerId);
    }
  }

  /**
   * Put the offer back in the map, because changing it in place does not.
   *
   * A store's map writes through on `set` and can see nothing else: assigning
   * a field of a value it handed out reaches memory and never the disk. Found
   * on 2026-09-11 by restarting a server against the same file. An offer that
   * read `presented` before the restart read `drafted` after it, because
   * presentation assigns `offer.state` and stopped there, and the persistence
   * built the same day was proven by a test that wrote a key rather than by
   * one that moved an offer through its states.
   *
   * Every method here that changes an offer or one of its candidates ends by
   * calling this. `store_does_not_write_through` breaks the write itself and
   * `state_change_is_not_committed` breaks these calls; both are caught by
   * `test/store.test.ts`, which is the only place a restart can happen.
   */
  private commit(offer: Offer): Offer {
    this.offers.set(offer.id, offer);
    return offer;
  }

  // ---- internals -----------------------------------------------------------

  private upperBound(offer: Offer): number {
    // §6.2, clause 10. **A gift is never billed to the person who received
    // it, so it is not part of what this offer can come to.** The reserve
    // summed every candidate at its price, so on an adapter that authorises,
    // the household's authorisation covered money that can never be taken.
    // Nothing was ever charged by it, which is why it outlived the settlement
    // rule it contradicts by three days. Found by a sufficiency pass on
    // 2026-09-12, in a passing note of the report that found the charge.
    return offer.candidates.reduce(
      (sum, c) => sum + (c.given_by ? 0 : c.unit_price * c.quantity),
      0
    );
  }

  /**
   * Whether this presenter has offered the product to this household, or the
   * household was given it. Any prior presentation counts, whatever the
   * verdict: a product declined before is not exploration either.
   */
  private householdHasSeen(household: string, presenter: string, product: string): boolean {
    for (const offer of this.offers.values()) {
      if (offer.household !== household || offer.presenter !== presenter) continue;
      if (offer.presented_at === null) continue;
      for (const c of offer.candidates) {
        if (c.product === product) return true;
      }
    }
    for (const edge of this.edges.values()) {
      // §7.1, clause 2. Only an attested edge makes a product known here.
      // An unattested edge is anybody's claim, and counting it would let a
      // stranger empty this household's exploration floor by writing edges.
      if (edge.attested && edge.to === household && edge.product === product) return true;
    }
    return false;
  }

  private assertValenceAllowed(offer: Offer, valence: Valence): void {
    if (valence === "offered") {
      throw badRequest("malformed", "offered is not a decision");
    }
    if (valence === "defaulted") {
      throw unprocessable(
        "not_decidable",
        "defaulted is only reached by expiry of a ceremonial offer"
      );
    }
    if (valence === "consumed" || valence === "lost") {
      // §11. What was used is what the collection found; what was never
      // collected is what the deadline decides. Neither is a verdict a
      // household gives itself, since either would let it pay cost, or
      // nothing, for what it kept.
      throw unprocessable(
        "not_decidable",
        `${valence} is recorded by the collection or the deadline, not decided`
      );
    }
  }
}

/** §14.2. Two records of one edge: the same signed bytes and the same signature. */
function sameEdge(a: LineageEdge, b: LineageEdge): boolean {
  return canonicalEdge(a).equals(canonicalEdge(b)) && a.signature === b.signature;
}
