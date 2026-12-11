import { unprocessable } from "../common/errors.js";
import { remoteBase, remoteFetch, remoteText } from "./remote-http.js";
import type { DailyReservation } from "../hub/household-ledger.js";

/**
 * §16.3. What the engine asks before it settles: how much has already settled
 * for this household today, on the person's side.
 *
 * The engine used to answer this from its own settlements. That was the
 * household's whole union while one process held everything, and became wrong
 * the day the roles were split: two engines, two ceilings. It was also a
 * merchant computing a person's union, which clause 38 keeps away from a
 * merchant. So the question goes to the hub, and the answer comes back as a
 * number rather than as a list of what a household has been buying.
 */
export type DaySource = {
  reserveDaily?(row: DailyReservation): Promise<number>;
  /** The total that settled for this household at or after `since`. */
  totalSince(household: string, since: number): Promise<number>;
  /** Report a settlement to the person's own copy. */
  report(row: {
    offer: string;
    household: string;
    amount: number;
    settled_at: number;
  }): Promise<void>;
  /**
   * Clause 8. Report the decided offer to the person's own copy, including
   * what they declined. A copy that held only settlements would hold what a
   * person bought and nothing about what they were shown and refused, which is
   * the half the person's record exists for.
   */
  reportOffer(row: {
    id: string;
    household: string;
    presenter: string;
    recorded_at: number;
    offer: unknown;
  }): Promise<void>;
};

/** The ledger in this process. What the reference runs when it presents both roles. */
export class LocalDay implements DaySource {
  constructor(
    private readonly ledger: {
      totalSince(household: string, since: number): number;
      record(row: {
        offer: string;
        household: string;
        amount: number;
        settled_at: number;
      }): unknown;
      recordOffer(row: {
        id: string;
        household: string;
        presenter: string;
        recorded_at: number;
        offer: unknown;
      }): unknown;
    }
  ) {}
  async totalSince(household: string, since: number): Promise<number> {
    return this.ledger.totalSince(household, since);
  }
  async report(row: {
    offer: string;
    household: string;
    amount: number;
    settled_at: number;
  }): Promise<void> {
    this.ledger.record(row);
  }
  async reportOffer(row: {
    id: string;
    household: string;
    presenter: string;
    recorded_at: number;
    offer: unknown;
  }): Promise<void> {
    this.ledger.recordOffer(row);
  }
}

/**
 * The hub, over HTTP.
 *
 * **A hub that cannot be reached is not a hub that says nothing has settled.**
 * Reading a transport failure as a total of zero would raise every daily
 * ceiling to its full value the moment the network did, which is the same
 * direction of failure the mandate source refuses (§13.1).
 */
export class RemoteDay implements DaySource {
  private readonly base: string;
  constructor(
    base: string,
    private readonly fetchImpl: typeof fetch = fetch,
    // §16.3, question 67. The hub takes a report only from the engine, so
    // the two writes carry this and the read does not.
    private readonly credential?: string
  ) {
    this.base = remoteBase(base);
  }

  private url(path: string): string {
    return `${this.base}${path}`;
  }

  private reportHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.credential) headers.authorization = `Bearer ${this.credential}`;
    return headers;
  }

  async reserveDaily(row: DailyReservation): Promise<number> {
    const path = `/households/${encodeURIComponent(row.household)}/settled/reserve`;
    let response: Response;
    try {
      response = await remoteFetch(this.fetchImpl, this.url(path), {
        method: "POST",
        headers: this.reportHeaders(),
        body: JSON.stringify(row),
      });
    } catch {
      throw unprocessable("hub_unreachable", "the hub could not reserve the payer's daily capacity");
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 422) throw unprocessable("mandate_ceiling_daily", "the payer's daily ceiling does not cover this settlement");
      throw unprocessable("hub_refused", "the hub declined the daily reservation");
    }
    try {
      const permit = JSON.parse(await remoteText(response)) as { offer?: unknown; household?: unknown; amount?: unknown; settled_at?: number };
      if (permit.offer === row.offer && permit.household === row.household && permit.amount === row.amount &&
          Number.isSafeInteger(permit.settled_at) && permit.settled_at! >= row.since && permit.settled_at! <= row.settled_at) {
        return permit.settled_at!;
      }
    } catch {
      // A failed or malformed reply never authorizes the charge.
    }
    throw unprocessable("hub_refused", "the hub did not confirm the daily reservation");
  }

  async totalSince(household: string, since: number): Promise<number> {
    let response: Response;
    const path = `/households/${encodeURIComponent(household)}/settled?since=${since}`;
    try {
      response = await remoteFetch(this.fetchImpl, this.url(path), {
        headers: { accept: "application/json" },
      });
    } catch (err) {
      throw unprocessable(
        "hub_unreachable",
        `the hub holding this household's day could not be reached: ${(err as Error).message}`
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw unprocessable(
        "hub_refused",
        `the hub answered ${response.status} for this household's day`
      );
    }
    const body = JSON.parse(await remoteText(response)) as { total?: unknown };
    if (typeof body.total !== "number") {
      throw unprocessable("hub_refused", "the hub's answer carried no total");
    }
    return body.total;
  }

  async reportOffer(row: {
    id: string;
    household: string;
    presenter: string;
    recorded_at: number;
    offer: unknown;
  }): Promise<void> {
    await this.send(
      `/households/${encodeURIComponent(row.household)}/offers`,
      row,
      "the decided offer could not be reported to the hub"
    );
  }

  private async send(path: string, row: unknown, failure: string): Promise<void> {
    let response: Response;
    try {
      response = await remoteFetch(this.fetchImpl, this.url(path), {
        method: "POST",
        headers: this.reportHeaders(),
        body: JSON.stringify(row),
      });
    } catch (err) {
      throw unprocessable("hub_unreachable", `${failure}: ${(err as Error).message}`);
    }
    void response.body?.cancel().catch(() => {});
    if (!response.ok) {
      throw unprocessable("hub_refused", `the hub answered ${response.status}`);
    }
  }

  async report(row: {
    offer: string;
    household: string;
    amount: number;
    settled_at: number;
  }): Promise<void> {
    const path = `/households/${encodeURIComponent(row.household)}/settled`;
    let response: Response;
    try {
      response = await remoteFetch(this.fetchImpl, this.url(path), {
        method: "POST",
        headers: this.reportHeaders(),
        body: JSON.stringify(row),
      });
    } catch (err) {
      throw unprocessable(
        "hub_unreachable",
        `the settlement could not be reported to the hub: ${(err as Error).message}`
      );
    }
    void response.body?.cancel().catch(() => {});
    if (!response.ok) {
      throw unprocessable(
        "hub_refused",
        `the hub answered ${response.status} to a settlement report`
      );
    }
  }
}
