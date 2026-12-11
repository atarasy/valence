import { inMemoryStore, type Store } from "../common/store.js";
import { conflict, unprocessable } from "../common/errors.js";
/**
 * §16.3, and clause 38. The person's own copy of what settled for them.
 *
 * `02` §2 of the concept documents has said from the start that a settlement
 * is recorded twice: in the person's node, which is theirs, and in the
 * merchant's vertical ledger, which is the merchant's. The reference had one
 * store doing both jobs, which was invisible while one process held everything
 * and became a defect the day the roles were split: **an engine summing its
 * own settlements is a merchant computing a household's union**, which is what
 * clause 38 keeps a merchant away from, and two engines gave a household two
 * daily ceilings.
 *
 * What is kept here is deliberately thin. An amount, when it settled, and
 * which offer it was, and nothing about what was in it: the daily ceiling
 * needs a sum, and a copy that carried products and merchants would be a
 * second vertical ledger on the person's side rather than the person's own.
 */
export type SettledAmount = {
  offer: string;
  household: string;
  amount: number;
  settled_at: number;
};
export type DailyReservation = SettledAmount & { since: number; ceiling: number | null };

/**
 * Clause 8, and clause 43. The person's own copy of an offer made to them,
 * including what they declined, which is the half no merchant holds across
 * merchants and the half the person's record exists for.
 *
 * It is the offer as it was decided, not a summary: a copy that dropped the
 * candidates would leave the person holding a receipt for what they kept and
 * nothing about what they were shown and refused.
 */
export type RecordedOffer = {
  id: string;
  household: string;
  presenter: string;
  recorded_at: number;
  offer: unknown;
};

export class HouseholdLedger {

  /** §13.2. Where this register keeps what it holds. Unset is in memory. */
  constructor(store: Store = inMemoryStore()) {
    this.rows = store.map("household_settled");
    this.offers = store.map("household_offers");
    this.pending = store.map("household_pending_settlements");
  }

  private readonly rows: Map<string, SettledAmount>;
  private readonly offers: Map<string, RecordedOffer>;
  private readonly pending: Map<string, SettledAmount>;

  /** Idempotent by offer: the same offer recorded twice is one record. */
  recordOffer(row: RecordedOffer): RecordedOffer {
    this.offers.set(row.id, { ...row });
    return this.offers.get(row.id)!;
  }

  offersFor(household: string): RecordedOffer[] {
    return [...this.offers.values()].filter((r) => r.household === household);
  }

  importOffers(rows: RecordedOffer[]): void {
    for (const r of rows) this.offers.set(r.id, { ...r });
  }

  /** Idempotent by offer: a settlement reported twice is one settlement. */
  record(row: SettledAmount): SettledAmount {
    const expected = this.rows.get(row.offer) ?? this.pending.get(row.offer);
    if (expected && (expected.household !== row.household || expected.amount !== row.amount || expected.settled_at !== row.settled_at)) {
      throw conflict("settlement_report_mismatch", "the report differs from the recorded settlement or reservation");
    }
    this.rows.set(row.offer, { ...row });
    // The committed row takes precedence if the process stops before this
    // deletion. It cannot make reserved capacity disappear or count twice.
    if (this.pending.has(row.offer)) this.pending.delete(row.offer);
    return this.rows.get(row.offer)!;
  }

  reserveDaily(input: DailyReservation): SettledAmount {
    const { since, ceiling, ...requested } = input;
    const settled = this.rows.get(input.offer);
    const prior = this.pending.get(input.offer);
    const expected = settled ?? prior;
    if (expected && (expected.household !== input.household || expected.amount !== input.amount)) {
      throw conflict("settlement_report_mismatch", "the reservation differs from the request for this offer");
    }
    if (settled) return { ...settled };
    if (prior && prior.settled_at < since) {
      throw conflict("daily_reservation_needs_reconciliation", "a previous-day reservation needs reconciliation before retrying");
    }
    const held = [...this.pending.values()].reduce((total, row) =>
      row.household === input.household && row.offer !== input.offer && !this.rows.has(row.offer) ? total + row.amount : total, 0);
    const total = this.totalSince(input.household, since) + held + input.amount;
    if (ceiling !== null && total > ceiling) {
      throw unprocessable("mandate_ceiling_daily", `the daily ceiling of ${ceiling} does not cover this settlement`);
    }
    if (prior) return { ...prior };
    this.pending.set(input.offer, requested);
    return { ...requested };
  }

  hasDailyReservation(offer: string): boolean {
    return this.pending.has(offer) || this.rows.has(offer);
  }

  pendingFor(household: string): SettledAmount[] {
    return [...this.pending.values()].filter(row => row.household === household && !this.rows.has(row.offer));
  }

  /** What settled for this household at or after `since`. */
  since(household: string, since: number): SettledAmount[] {
    return [...this.rows.values()].filter(
      (r) => r.household === household && r.settled_at >= since
    );
  }

  /** §16.3. The sum the daily ceiling is measured against. */
  totalSince(household: string, since: number): number {
    return this.since(household, since).reduce((sum, r) => sum + r.amount, 0);
  }

  forHousehold(household: string): SettledAmount[] {
    return [...this.rows.values()].filter((r) => r.household === household);
  }

  importRows(rows: SettledAmount[]): void {
    for (const r of rows) this.rows.set(r.offer, { ...r });
  }

  /** §14.3. This household's own copy of what settled for it, for one offer being deleted with it. */
  deleteSettled(offerId: string): boolean {
    return this.rows.delete(offerId);
  }

  /** §14.3. The recorded offer itself, deleted with the offer. */
  deleteRecordedOffer(offerId: string): boolean {
    return this.offers.delete(offerId);
  }
}
