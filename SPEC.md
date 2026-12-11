# Valence Protocol

**Version**: draft, 2026-09-08
**Status**: no production implementation. Expect breaking changes.
**Constitution**: [Ataraxia](https://github.com/atarasy/ataraxia). Clause numbers below refer to it.

----

## 1. Scope

Valence describes the interval between a merchant placing candidates in front of a household and the household deciding which to keep. It sits above ACP and UCP: discovery, checkout and order management belong to those specifications, and Valence hands off to them once a candidate is kept.

It does not define payment, fulfilment, tax, returns handling, or identity. It assumes AP2 for authorisation and a public-key identity whose root is out of scope.

### 1.1 Terms

**MUST**, **MUST NOT**, **SHOULD** and **MAY** are used as in RFC 2119.

**Household** — the recipient of an offer. One key, one ledger. May be a person or a family sharing a mandate.

**Presenter** — the party placing the offer. A merchant, or a representative acting for one.

**Offer** — a set of candidates, placed with one household, with an expiry.

**Candidate** — one item within an offer.

**Valence** — the outcome of a candidate.

**Binding** — `physical` or `digital`. Determines fulfilment and the expiry default.

----

## 2. The offer

An offer is the atom of this specification. It is not an order and it creates no debt.

```
offer
  id                     string, unique
  binding                physical | digital
  household              key identifier of the recipient
  presenter              identifier of the merchant or representative
  purpose                gift | replenish | trial | ceremonial | assortment
  price_band             { min, max }. Present on a ceremonial offer, null otherwise (§12, clause 23).
  config_version         version of the presenter's pricing and rules, frozen at creation
  presented_at           timestamp, null until presented
  expires_at             timestamp
  state                  drafted | presented | decided | expired | withdrawn | settled
  exploration_floor_met  boolean, validated at creation (§5)
  mandate                reference to the AP2 intent mandate governing this offer
  candidates             array, 1..n
```

### 2.1 State

```
drafted ──present──▶ presented ──decide───▶ decided ──settle─────────▶ settled
                         │                                              ▲
                         ├──expire────────▶ expired ──settle_default────┘
                         └──withdraw──────▶ withdrawn
```

| transition | effect |
|---|---|
| `present` | physical: shipped. digital: rendered in the approval surface. Sets `presented_at`. |
| `decide` | one or more candidates receive a valence. An offer MAY be decided partially and decided again before expiry. |
| `expire` | `expires_at` passed. See §2.2. |
| `withdraw` | the presenter revokes, from `drafted` or `presented` and no later. Any undecided candidate becomes `returned`. No charge. A decided offer carries the household's signature over what it decided (§10.5), and a presenter that could withdraw under it could void that signature, so an implementation MUST refuse with `409`. |
| `settle` | the offer is priced and closed. See §6. |
| `settle_default` | expiry path for offers that carry a default (§2.2). |

An offer MUST NOT move from `settled` to any other state. A change to what was offered is a new offer; a reduction of what a signed settlement charged is appended beside it (§6.6), and the offer stays settled.

### 2.2 Expiry defaults

This is the only place the two bindings diverge in the machine, and the divergence is deliberate.

| binding | purpose | undecided candidates at expiry become | rationale |
|---|---|---|---|
| `physical` | any | `returned` | The goods are already there. Debt does not arise until use. |
| `digital` | any except `ceremonial` | `returned` | **Silence is not consent.** An order is a debt (clause 32). |
| either | `ceremonial` | exactly one becomes `defaulted`; the rest `returned` | The giver has already paid a price band. Nothing may be earned from a recipient who does not choose (clause 25). |

An implementation MUST NOT provide a configuration that makes an undecided digital candidate `kept`.

----

## 3. The candidate

```
candidate
  id                     string, unique within the offer
  product                reference into the presenter's catalogue
  quantity               integer
  unit_price             the merchant's own price. Immutable within the offer.
  merchant               the merchant of record (clause 11). From the catalogue, never the request.
  maker                  who made it (clause 12). The merchant only where the merchant made the goods. From the catalogue.
  ships                  who carries it to the household (clause 12). From the catalogue.
  category               the merchant's own category, or null. From the catalogue, never the request.
  name                   display text, absent when the catalogue gave none. From the catalogue, never the request (D-1).
  variant                display text for a size or pack, absent when the catalogue gave none (D-1).
  predicted_conversion   0..1, or null. The presenter's own model output.
  is_exploration         boolean. Counts toward the floor (§5).
  given_by               the key of whoever gave this candidate, or null. A gift is never billed to its recipient (§6.2, clause 10).
  valence                offered | kept | returned | consumed | defaulted | lost
  decided_at             timestamp, null while offered
  kept_as                self | gift | order. Present only when kept.
  lineage                reference to a lineage edge. Present only when kept_as = gift.
```

### 3.1 Price

`unit_price` is the price the merchant charges anyone, and it travels from the merchant's own feed (§8) into the presenter's catalogue with the merchant's name beside it. An implementation MUST NOT provide a field, a parameter or a configuration by which a presenter, a curator, or the platform raises the price a household pays above the merchant's own price (clause 10). A household never pays more through an offer than it would buying direct.

### 3.2 Valence

| valence | when | settlement |
|---|---|---|
| `kept` | taken up | charged at `unit_price` |
| `returned` | declined, or undecided at expiry | not charged |
| `consumed` | physical only. Used while trying. Recorded by the collection (§11.2), never decided by a household. | the merchant's price, unless the candidate was given, and a gift is never billed to its recipient (§6.2) |
| `defaulted` | ceremonial only. Shipped because nothing was chosen. | charged at `unit_price` |
| `lost` | physical only. Not recovered by the recovery deadline, or recorded `missing` by the collection (§11.2). | not charged to the household |

`lost` is a loss to whoever holds stock risk. It MUST NOT be charged to the household, **and a `missing` record MUST NOT found any claim against the household, on this rail or off it** (question 46). An implementation that bills a household for unreturned goods is not conformant; the trust model is the point, and loss rates are an operating metric, not a receivable.

**What a collection named a candidate travels beside it.** Question 48, decided 2026-09-15. `GET /offers`, `GET /offers/{id}` and `GET /offers/{id}/approval` MUST carry on each candidate `collected_as`: `returned`, `consumed` or `missing` where a collection named it so (§11.2), and null where no collection has named it. It is read from the collection's record and is not part of the candidate record above, so an export does not carry it; the collection rows do (§14). **The valence alone cannot tell a hub why a line is `lost`**: not in the box, which the household sees on its statement and may dispute, or never collected by the deadline, which is on no statement. A hub that could not tell them apart drew one sentence covering both.

### 3.3 What a candidate does not carry

There is no field for a discount, a countdown, a stock-scarcity indicator, a star rating, or a per-person tracking identifier. These are absent, not disabled (clauses 27, 28, 29, 30). An implementation that adds them is not conformant.

**A body carrying a field this specification does not name is refused, with `400 malformed`**, and so is one that does not parse or whose field is of the wrong type. **Strictness is what makes an absence checkable**: a body check that quietly discards what it does not recognise cannot tell a client that sent a discount from one that sent nothing, so the fields above would be absent from the schema and present in practice. The name is written down here because §16.6's discipline reaches every refusal this specification names, decided 2026-09-13, and the suites required this one while no section carried it.

----

## 4. Notes

A household MAY attach one line of prose to a candidate.

```
note
  candidate    reference
  author       the household
  text         string
  shared_with  [] | subset of { recipient, merchant }. Whom the writer chose to show the line to (clause 27)
```

`shared_with` defaults to `["recipient"]` when the field is absent: a line written before giving is the message that accompanies the gift, which is the only reason the field exists, and a default of nobody would make a writer opt in to the thing they were writing for. A writer who wants the line kept to themselves sends `[]`. The merchant is the other way round and is never a default, because a merchant is a party to the trade and not to the gift.

`GET /candidates/{id}/note?as=recipient|merchant` returns the lines the writer shared with that party, as text and date, and `404` when there are none. A writer has one line per candidate: a second note by the same author on the same candidate is refused with `409`, because a list of lines is a count and a count is an aggregate. There is no rating, no score, no route that aggregates notes across candidates or households, and no party other than the writer, the recipient and the merchant that a line can be shared with. A note written before giving becomes the message that accompanies the gift; a note shared with the merchant is the one line of feedback a maker receives, and it arrives as a line.

----

## 5. The exploration floor

**`POST /offers` MUST reject an offer whose candidates include fewer than `floor(n)` marked `is_exploration`, where n is the candidate count.** The rejection is `422`.

```
floor(n) = max(1, ceil(n * rate))
```

**A presenter that has nothing new for this household cannot make an offer at all.** When no product across every catalogue version this presenter has registered is novel to the household (§5.1), `POST /offers` MUST refuse with `422 nothing_new`. The floor does not fall to what the presenter has left: a cap of that shape was written on 2026-09-09 and withdrawn the same day, because it made selling out reachable for any small catalogue, which §5.2 and clause 26 say it is not. What it costs is that a presenter with a narrow range cannot offer to a household it has already shown everything to, until its range grows. That is the pressure the clause is for.

Novelty is counted **across every catalogue version this presenter has registered**, not the version an offer names: counting over the named version would let a presenter register a narrower catalogue per offer and owe no exploration, which an adversarial pass measured.

`rate` is a deployment parameter. It MUST be greater than zero. A conforming implementation MUST NOT expose a configuration that sets it to zero or that bypasses the check.

### 5.1 What counts

A candidate MAY be marked `is_exploration` only when this presenter has never offered the product to this household and the household has not been given it: no prior presentation, whatever its verdict, and no lineage edge to the household for the product. A product the household bought, was given, or declined is not exploration.

A candidate that fails this **MUST NOT** be counted toward the floor, and `POST /offers` **MUST** reject an offer that marks one. A product appears at most once in an offer: a line carries a quantity, and the same product on two lines is one novelty counted twice toward the floor. An implementation MUST refuse a duplicate with `400`.

The floor counts novelty and nothing else. Which never-offered products a presenter puts in the floor is its own best guess, and the specification does not judge the guess: a prediction is the presenter's own number, and a rule that asked for a low one would fill the floor with what the presenter expects to fail, which is waste, not exploration. A presenter that wants the floor to be worth carrying fills it with the never-offered products it thinks most likely to be kept. Earlier versions of this section admitted a candidate on a low prediction alone; that was withdrawn on 2026-09-09.

Without this the floor is satisfiable by relabelling. A presenter marks the items it most expects to be kept, the count is met, and clause 26 becomes a formality while every reading of §5 still passes. The permission above is on the presenter and cannot be checked from outside; this obligation is on the implementation and can be.

### 5.2 A presenter is a key, not a name

The floor counts what **this presenter** has offered this household, so what a presenter is decides what the floor is worth. A presenter is the holder of a key: a catalogue is accepted only when it is signed by the key registered for the presenter it names, so nobody publishes catalogues under another presenter's name, and a presenter cannot disown one it published.

**The category is inside the signed bytes of a catalogue**, beside the price, so whoever relays a catalogue cannot strip one. It was put there for §16.4, which read the category and was withdrawn on 2026-09-12; it stays in the signed bytes because what a merchant said a product was is part of what it published, and a protection that a relay can remove is not a protection.

An offer says whether an identity root endorsed that key (`presenter_attested`, §7.1). Where it did, changing name means presenting a second identity to that root, which is a thing the root can see and a household can weigh. Where it did not, the name is the presenter's own word.

**A presenter's name is first-come, and that is not what question 55 closed.** A household's identifier and a mandate's are the key itself since 2026-09-16 (§13.2); a presenter's is a name registered under a key, so whoever registers it first holds it and a presenter that has not yet registered can be named by somebody else. A presenter may take the `key:` shape and nothing here requires it to.

**What this does not close, stated plainly.** An operator that can obtain two identities is two presenters as far as this specification can tell, and a household that has seen everything from one can be shown the same range again by the other, with the floor satisfied both times. Only the root that endorses identities can say the two are one. Nothing inside an engine can: it sees keys, and the question is about who holds them. This was measured on 2026-09-09, when an adversarial pass renamed a presenter and watched a household's history disappear.

### 5.3 Why

An engine that maximises the kept ratio stops exploring, removes the household's freedom to decline, and destroys the only output that cannot be obtained elsewhere: which declines predict the market. Selling out is therefore not an achievable state in a conforming implementation (clause 26).

### 5.4 Disclosure

Exploration candidates MUST NOT be concealed. The presentation surface SHOULD indicate that a candidate is one this household has not been offered before. A household MAY reduce `rate` for its own offers. It MUST NOT be able to reach zero.

----

#### Catalogue publication signature revision 2

For revised catalogue publication, the presenter **MUST** sign the UTF-8 bytes of compact JSON with this exact array shape and no trailing newline:

```text
["valence.catalogue.2",version,presenter,[productRow,...]]
productRow = [reference,merchant,maker,ships,price,categoryOrNull,physicalOrNull]
physicalOrNull = null | [ambient,keeps_for_days,fits_ten_per_container,regulated]
```

Product references **MUST** sort by UTF-16 code units without Unicode normalisation. Strings use ECMAScript compact JSON escaping and **MUST** be well-formed Unicode. Required names and an explicitly provided category **MUST** be nonempty. Price and shelf-life days **MUST** be nonnegative integers no greater than 9007199254740991. Eligibility flags **MUST** be booleans. Absent category/physical metadata becomes null. Unknown publication fields **MUST** be refused rather than excluded from signed bytes.

This domain replaces the earlier unversioned catalogue form, which omitted physical eligibility. A revised publisher/verifier **MUST NOT** fall back to that form for a new publication. The request shape need not add a signature-format field: the signed domain fixes the format. Publish the service/client revision together; a signature refusal does not authorise an unsigned retry.

The reference stores its verification-format marker with the catalogue row. A legacy row without that evidence **MUST NOT** be used to create a new offer and **MUST NOT** be silently marked as revision 2. Republish a fresh catalogue version after reviewing eligibility. Already-created offers and historical exports remain readable without rewriting their signed content. A local marker is not an exported authority claim or a replacement for verification on another host.

----

#### Catalogue publication signature revision 3

D-1, decided 2026-09-23. A product entry **MAY** carry `name` (display text, at most 120 Unicode code points) and `variant` (display text for a size or pack, at most 60 Unicode code points), each well-formed nonempty text as revision 2's other required names are. Both are display text only, never presentation (clause 54): no markup, no image, no styling, rendered in the hub's own type, exactly as the merchant's disclosure items are (§10a).

**If any product entry in the publication carries `name` or `variant`, the presenter MUST sign revision 3 instead of revision 2**, the UTF-8 bytes of compact JSON with this exact array shape and no trailing newline:

```text
["valence.catalogue.3",version,presenter,[productRow,...]]
productRow = [reference,merchant,maker,ships,price,categoryOrNull,physicalOrNull,nameOrNull,variantOrNull]
```

Every row in a revision 3 publication carries all nine elements, `nameOrNull`/`variantOrNull` becoming `null` for a product that gave neither, so a single named entry in an otherwise unnamed catalogue still puts every row through the nine-element shape rather than a mix of the two. **If no product entry carries `name` or `variant`, the publication signs revision 2 exactly as before**, byte for byte identical to what it would have signed had revision 3 never been added, so every existing publisher, verifier and signature keeps working unchanged. A revision 3 publication whose `name`, `variant`, or any other signed field is altered after signing fails verification under the revision 3 domain, which is the domain the presenter actually signed; there is no fallback to revision 2 for a publication that used a display field.

Worked example. The config

```text
{version:"v1",presenter:"p",products:{"b":{merchant:"M",maker:"K",ships:"S",price:100,name:"Tea",variant:"500g"},"a":{merchant:"M",maker:"K",ships:"S",price:50}}}
```

signs

```text
["valence.catalogue.3","v1","p",[["a","M","K","S",50,null,null,null,null],["b","M","K","S",100,null,null,"Tea","500g"]]]
```

The reference's local verification-format marker records 3 for such a publication and 2 for one with no display field, never the other way; a legacy row carrying neither marker **MUST NOT** be treated as either revision, for the reason given above.

A candidate copies `name`/`variant` from the catalogue entry exactly as it copies `merchant`, `maker` and `ships`: never from the request, and absent (not null) on every response surface where the catalogue gave none, because a client that checks a candidate's keys exactly must not see a key it never declared (question 72's `contact` is the precedent). The same fields ride with the candidate onto the approval screen (§10a.5) and the settlement statement (§6.5), for the same reason a person is shown who sold and who made what they are asked to decide on.


## 6. Settlement

```
settlement
  offer            reference
  settled_at       timestamp
  kept_amount      sum of unit_price * quantity over kept and defaulted
  consumed_amount  sum over consumed candidates that were not given, at the merchant's price
  lost_amount      sum over lost, informational, not billed to the household
  charged          what the household is actually billed
  disputed_amount  sum over consumed lines the household disputed (§6.5). Not in charged; the merchant's to pursue outside this record
  lines[]          one per candidate charged, disputed or lost: candidate, product, merchant, maker, ships, valence, amount, disputed (clauses 11, 12)
  signed_by        the presenter
  signed_as        "agent". The presenter is not the seller; it signs for the merchants named on the lines (clause 11)
  receipt          signed by the presenter as the merchants' disclosed agent, delivered to the household
  confirmation     the household's signature over the settlement statement (§6.5), or null where none was needed
```

Every line names its merchant of record. A receipt that totals without saying who sold each item has hidden the merchant behind the curator, which clause 12 forbids and clause 11 makes a question of who is liable.

**A settlement is a record and not an instruction to move money.** §1 says this specification does not define payment, and that has a consequence worth stating where the record is defined: `charged` is what the household owes on this offer, and how it is paid is the merchant's own arrangement with its processor. So a settlement whose `lines[]` name more than one merchant of record is well formed, and how many payments it corresponds to is not a question this specification answers.

`charged` **MUST** equal `kept_amount + consumed_amount`, and it is what the ledger commits.

The field is not redundant, and it was added on 2026-09-08 after a conformance probe failed to catch an implementation that billed for `lost`. Without it the settlement reports a breakdown and the ledger takes a number, and nothing in the record connects the two: a household reading a receipt that says nothing was kept has no way to see that it was charged anyway. An implementation whose `charged` disagrees with the sum above is not conformant even when every other amount is right.

### 6.1 Nothing accrues

Nothing carries from one settlement to the next. There is no balance, and since 2026-09-09 there is nothing to deduct either: every line settles on one of the two bases in §6.2 and there is no third. An implementation MUST NOT hold a household balance redeemable against future goods, which is a prepaid payment instrument in several jurisdictions and out of reach for most implementers.

An earlier wording of this paragraph said a trial "is a sample, which is free, or it is goods, which are bought at the merchant's price". That was a third basis, asserted three lines above the sentence in §6.2 denying that a third exists, and it used the word the model deliberately does not carry: goods received as a sample read as a promotion and as worth less than their price, which is why a candidate carries a giver (`given_by`) and never a sample flag.

### 6.2 What was used is bought; what was given is a gift

Two bases exist and no third. A candidate the collection records as `consumed` settles at the merchant's price, the same price the household would have paid to keep it: using something is buying it, which is the rule of 先用後利 (use first, settle after). A candidate that carries `given_by` was given, by a maker, by a merchant or by a friend, and **a gift is never billed to the person who received it**: its line settles at zero and names the giver. What the giver owes the merchant is settled between them, in flow C, where the recipient never sees it.

**No cost of goods is ever quoted to a person, and no field carries one.** An earlier version of this section charged `consumed` at the presenter's cost basis, so that trying was "neither free nor full price". Two things were wrong with it. A cost basis in a household's receipt tells a person what the maker paid and prices the same goods two ways. And the middle term reads as a discount, which is what clause 10 removes everywhere else, a price being the merchant's and the same to everyone; clause 28, which this line cited until 2026-09-11, removes discount codes and defers the general rule to clause 10 in its own text. goods that are normally sold at a price are not quietly worth less because a household is trying them. A maker that wants a person to try something gives it, at the price it is worth, and the record says who gave it. The catalogue has no `cost` field.

A gift arriving this way is the same event as a gift between people (§7): whether a lineage edge exists for it is the giver's business, since an edge carries the giver's signature and a presenter cannot make one on their behalf.

**A gift has a value, and it is the price the catalogue gives the product.** Several jurisdictions cap what a seller may give beside a sale, and the cap is the seller's law rather than this document's business, in the same way §10a leaves the disclosure's contents to the seller. What this specification supplies is the measure: **the value of an offer's gifts is the sum of its gift lines at their catalogue price**, and there is no second measure. A version of this paragraph that stood for an afternoon on 2026-09-12 said a gift in a unit never sold measured as nothing, resting on `valence.gift_unit`; that field exists in §8's prose and in no type, route or probe, and the lane it named would have let a presenter relabel the product itself. An implementation MUST NOT add a field that declares a gift a sample or a trial, and MUST NOT price a gift line at anything but the catalogue's price for the product.

### 6.3 Terms are frozen at presentation

A settlement MUST use the `config_version` stamped on the offer at creation. A presenter who changes prices or rules mid-flight does not change what an outstanding offer costs.

A catalogue version identifies an immutable catalogue within its presenter's namespace. An authenticated presenter selects the catalogue from its own namespace. An offer creation request on a reference interface without presenter authentication MAY include `presenter` to disambiguate `config_version`. If the version identifies more than one presenter and no presenter is selected, the interface MUST refuse the request. Settlement looks up the version within the presenter stamped on the offer.

### 6.4 Ledger mapping

Valence assumes an authorising ledger with a reserve-and-commit primitive. The mapping:

| Valence | ledger |
|---|---|
| `present` | reserve, held at the upper bound of the offer |
| `settle` | commit the actual; the difference is released |
| `expire` or `withdraw` with nothing kept | release; no charge |
| `offer.id` | idempotency key |
| `expires_at` | hold expiry |

The estimate at reserve MUST be an upper bound of the eventual settlement. A settlement above the reserve MUST fail rather than silently exceed the household's authorisation.

**A set that owes nothing settles at nothing, at once** (question 62, decided 2026-09-19). An implementation MUST settle at 0, releasing the reserve, an offer that is `decided` or `expired` with nothing to charge and nothing on a statement, which is no line consumed or lost and every line kept or defaulted a gift (clause 10): at the decision itself where no cooling window (§16.5) stands, and otherwise no later than the household's export. **A physical box is settled so only once it has been collected**, because §11.2 lets the collection overrule the household's `returned`: a first refutation pass measured a box the household called returned in full settling at 0 on that word alone, after which the collection was refused on a settled offer. **So a box the household called returned and nobody collects still waits for its presenter**, as every set did before this question; what closes it is the collection, which is the presenter's to make. A settlement of nothing is not refused on the daily ceiling and does not ask for the giver's (§16.3). **An implementation MUST mark the offer settled before it reports the settlement to the household's day** (§13.2): a second refutation pass measured a failed report leaving the settlement written and the reserve moved while the offer stayed `decided`, which nothing could then withdraw, settle or move. Until this question such a set held its reserve until the presenter settled it at 0, which nothing obliged it to do, and the row above for expiry was not met. Measured by the fifth refutation pass over question 57: a set like that could not move, because its reserve was on the host it was leaving, so the household's record of what it refused did not reach the host it moved to, and a presenter that wanted that record gone had only to leave the zero-settle unmade. **Nothing settles on a timer**, so on the reference an expired offer's reserve is still held until the presenter settles or the household exports, whichever comes first; a set inside a cooling window waits, because it can still be taken back and decided again.

This is a requirement on the implementation, not on the ledger it uses. A reserve-and-commit primitive does not supply it: the ledgers this maps onto typically treat a commit above the hold as an adjustment and refuse it only when the account cannot cover the difference, which means a funded household is the case that passes. An implementation MUST check the ceiling itself before it delegates.

### 6.5 A physical box with goods used settles on the household's signature

Added 2026-09-12. **The collection's record is a proposal, and the household's signature over the settlement statement is the application.**

§11.2 makes `consumed` a fact the collection records and forbids a household to name it, for a reason that stands. What this section adds is what that fact is allowed to do on its own, which is nothing. Until this section existed the reference charged a physical box's consumed lines on the collection's record alone, through a settle call with an empty body, with no act of the household on any device. That is a debt made by a third party's record, which clause 35 forbids in terms, nothing settles on a set other than the one signed, and which the concept documents' own legal reading says loses the case for the sale being concluded at a distance rather than in the home. The digital binding never had the defect: its settlement charges lines the household signed at the decision.

**What is signed.** A domain tag, the offer id, the carriage, then one line per kept, defaulted or consumed candidate and per candidate the collection recorded `missing`, in ascending candidate id, UTF-8, `\n` between lines:

```
valence.statement.1
<offer id>
<carriage>
<candidate>:<valence>:<amount>:<"disputed" or empty>
```

**The carriage joined the signed bytes on 2026-09-13, and question 40 is why.** It is the one item 法11条1号 puts on this screen beside the price, and until then the signature covered the lines and not it: a household read 「Carriage: ¥500」, signed, and had no record anywhere that it had. The register was taught the same day to refuse a second record naming a different figure, which stopped the number moving and left the gap it moved in. **The alternative, leaving it out, was refused for the shape it shares with the worst defect this specification has had**, where the document a household signed read one figure and the ledger committed another.

**It is a whole number here and never null.** This section already refuses to settle a statement with no delivery recorded (`delivery_missing`), so by the time these bytes exist there is a figure, and the `null` that means "nothing was ever recorded" cannot reach them. A merchant whose price includes carriage records `0`, and `0` is signed as `0`.

**`charged` still excludes it**, which is the other half of the decision: what is signed is what the household agreed it was shown, and what is charged is the goods. A screen MUST say which of the two a total is, and the reference says the carriage is not in the figure.

**Any signature made over the previous form stops verifying**, which is the right failure rather than a silent one: the bytes differ, so the check fails as `bad_signature` and nothing is charged. The tag is unchanged, because its job is to separate a statement from a decided set and not to carry a version. **The cost was named before it was paid**: this was one line while no signature over the old form existed anywhere, and it is a migration once one does.

**The tag is load-bearing.** A decided set is signed as the offer id then `<candidate>:<valence>:<kept_as>:<lineage>` (§10.5): the same prefix, the same four-field shape, and the two are told apart today only because a decision's third field is a word and a statement's is a number. A future valence, or a numeric `kept_as`, would make one signature verify as the other. It costs a line now and cannot be added once signatures are in the wild.

`amount` is the line's own, `unit_price × quantity`, or 0 for a gift (§6.2). **A line the collection recorded `missing` is in it as `<candidate>:lost:0:`**, because the household is shown it and may contest it (question 46); a candidate that became `lost` at the deadline is not in it, since no collection said anything about the household's home. A household confirms the statement as proposed, or marks consumed or missing lines `disputed` and signs the rest; it may not add, remove or revalue a line, and the two shapes of §10.5 apply, a signature over these bytes or an assertion whose challenge is their SHA-256, by the key registered for the household the offer's mandate names, which is the mandate identifier up to its full stop (§13.2, question 55).

**What an implementation MUST do.**

- `GET /offers/{id}/statement` MUST return the statement as proposed: each line with its candidate, product, merchant, maker, carrier, giver, valence, quantity, unit price and amount, **the offer's expiry**, the merchants' blocks beside them **as composed** (§10a.2), the display `name`/`variant` where the catalogue gave them (D-1), the carriage from the delivery record where one exists (§7.5b), for a line the collection recorded `missing` the collection's note, and the challenge for a passkey. It is data and never presentation (clause 54); the hub draws it. The expiry is here for the reason §10a.5 puts it on the approval: a merchant's stated application period is measured against something, and a screen that omits it states a period against nothing.
- `POST /offers/{id}/settle` on a physical offer whose collection recorded any consumed or missing line MUST refuse, with `422 statement_unsigned`, unless the body carries a signature or an assertion over the statement, and MUST refuse with `422 bad_signature` one by another key or over other lines. Nothing is written on refusal. The settlement records the signature as `confirmation`.
- **A disputed line leaves the rail.** It is not charged, `charged` still equals `kept_amount + consumed_amount`, and the line is returned with `disputed: true` and its amount under `disputed_amount`. Only a consumed line, or a line the collection recorded `missing`, can be disputed; `422 not_disputable` otherwise, since a kept line is one the household signed itself. **A disputed missing line moves no money**, because none was charged; it records that the household contests the loss, and the settlement returns it with `disputed: true` and adds nothing to `disputed_amount`.

  **What a signature over a missing line attests is only that the line was shown.** A household's signature over a statement that carries a `<candidate>:lost:0:` line is not an acknowledgement that the item is missing, nor of any responsibility for it; §3.2 already says a `missing` record founds no claim against the household, and the signature does not create one. An implementation MUST say so on the screen where the household signs, so silence is not read as agreement. The line stays inside the signed bytes, because the household is being shown it and may dispute it; what changes is what the signature is said to mean.

  **Whether anything is owed for it is not this specification's to say, and a sentence here said it was.** It read that the amount is "the merchant's to pursue under whatever agreement stands between them", which a refutation pass on 2026-09-12 took apart: on the concept documents' own reading either the framework agreement contains the sale, which they forbid because the Act would then reach the framework itself, or it does not, and a line nobody applied for is not a sale and there is nothing to pursue. This specification defines a record and not a claim (§1), so it says what the rail does, which is nothing, and leaves the rest to the parties and their law.
- **This presenter's next box does not come while its own statement stands unsigned.** `POST /offers/{id}/present` on a physical offer MUST refuse, with `422 statement_unsigned`, while an earlier physical offer **of the same presenter to the same household** has a collection recording consumed lines and no settlement. Nothing accrues on the rail. **A box whose collection recorded only `missing` lines waits for the household's signature to settle but does not hold the next box**, because nothing is owed on it (question 46).

  **The scope is the presenter's own offers, and clause 8 decides it rather than convenience.** A merchant holds what was declined to it and nothing declined elsewhere, and no party but the person holds the union. A block computed across presenters is an engine computing that union and answering a merchant out of it, which is the objection §16.3 already records against the daily ceiling; suppressing the waiting offer's id does not cure it, because what a presenter learns is that something is unsettled somewhere else. It is also the only scope that means the same thing under §13.1, where each engine holds its own offers and a cross-presenter block silently reaches nothing. **The cost is stated plainly**: a household that does not settle with one merchant goes on receiving boxes from others, which is what a debt between two parties ordinarily does.

  **Only a box the household can settle now counts**, which is one in `decided` or `expired`. A refutation pass on 2026-09-12 measured both ends of the alternative and both are worse than the block is worth. An offer still `presented` after a partial collection refuses `settle` with `409`, so counting it makes a block the household is forbidden to cure. And an offer a presenter withdrew after a partial collection can never be settled at all, so counting it made that household unofferable, by every presenter on that engine, permanently.

  **The refusal names its rule, not a waiting offer.** It carries `statement_unsigned` and does not disclose an offer id. The block applies only to this presenter's own earlier boxes, as specified above; it does not report another presenter's outstanding statement.

- **A physical box with goods used does not settle without a delivery recorded.** `POST /offers/{id}/settle` MUST refuse, with `422 delivery_missing`, where the statement is required and the hub holds no delivery for the offer. The statement is the screen this application is made on and 法11条1号 asks for the carriage beside the price 「販売価格に商品の送料が含まれない場合には」: **a merchant whose price includes carriage owes no separate figure and records `0`, and `null` is an implementation that never recorded what it did.** The two are the same picture on a screen and different facts, and for a statement the goods have by definition been delivered and collected, so there is a delivery to record. A box that came back with nothing used settles without one, because nothing is charged and no application is made at settlement.

- **A waiting statement stands on the household's own surface, and it is not a reminder.** From the moment the box can be settled until the statement is signed, the hub MUST show that household that a statement is waiting and MUST make it reachable.

  **That is when the box leaves `presented`, and this requirement said "from the moment a collection records a consumed line" until 2026-09-13.** §11 allows a partial collection, which leaves lines the household has still to answer and leaves the offer `presented`, and `settle` refuses an offer in `presented` with `409`. So the earlier wording asked a hub to put in front of a household a statement it cannot sign, beside an approval it can. Measured on 2026-09-13 against the reference: `GET /offers/{id}/statement` answers `200` for a half-collected box, and `POST /offers/{id}/settle` answers `409 bad_state`. **The screen the household needs while any line is open is the approval**, which carries the consumed lines as resolved and says they return on the statement; the statement's own turn comes when nothing is left to answer. The reference hub had this right and the specification did not, which is the opposite of the usual direction and is why it went unnoticed. **The refusal above then falls on a household that has had the thing in front of it**, rather than on one that learns only that a box stopped coming.

  **The reminder is the wrong instrument and this is why.** An approval expires, so a household that does nothing loses the chance, and one timed nudge is the right answer; clause 33 caps it at one. A statement does not expire. Nothing is lost by waiting and the consequence is that deliveries stop, which is a state rather than a deadline, so a nudge would delay the silence by one interval and not remove it. What the household needs is not to be told once but to be able to see, at any moment, that something is waiting for it.

  **The enforcement gap is named rather than papered over.** This is a requirement on the hub's surface, and §13 condition 16 binds the engine's behaviour, so a hub-only implementation is asked nothing here, exactly as condition 15 already admits for the approval. An implementation can conform and still leave a household wondering why no box came. Clause 33's reminder is untouched and keeps its own subject, which is an offer awaiting a decision.
- A physical box whose collection found nothing used, and every digital offer, settle as before, with an empty body and `confirmation` null: every charged line was signed at the decision.
- **A signature over a box that has already settled is refused, with `409 already_settled`, and never answered with the settlement that stands.** Settling is idempotent for a caller that only asks for it, and a presenter retrying after a timeout MUST get the recorded settlement. A household sending a signature is not asking, it is applying, and handing it the earlier settlement tells it that the set it signed went through. Two tabs of one statement, the second disputing a line: the second signature was discarded, the screen read as signed and named the first settlement's charge, and the dispute was recorded nowhere. Added 2026-09-12 by a refutation pass over the reference hub.

**The cost is named rather than hidden.** A household that used goods and never signs is not charged by the rail, and what it owes is the merchant's to pursue. That is the price of the sale being the household's act rather than the collector's, and the merchant-side platform this specification was written beside had already accepted it before this section was written: its charge refuses without the settlement the household signed for. **The alternative considered and refused** was a clause in the approval, that whatever the collection finds used is bought at the listed price, which satisfies a disclosure statute on its face and signs a rule rather than a set: the household would see the amount after the charge and dispute after it, which is exactly the order clause 35 exists to prevent.

### 6.6 A signed settlement is corrected by appending, never by rewriting

**Question 70, decided 2026-09-22.** A refund after the charge, or a collection found afterwards to have been recorded wrongly, changes what the household ends up paying, and the settlement it signed must still say what it signed. So a settlement is never rewritten. A change is a second record, appended beside it:

```
correction
  id             the merchant's own identifier, so a retry is recognisably the same correction
  offer          the offer whose settlement it corrects
  merchant       the merchant of record it lowers, which signs it
  amount         whole units by which what the household pays is lowered, at least 1
  kind           refund or collection
  note           the merchant's own words, shown to the household as written, at most 500 characters
  corrected_at   when, never before the settlement
  signature      by the merchant's registered key, over the canonical form
```

The canonical form is `valence-correction/1`, then the id, the offer, the merchant, the amount, the kind, the note and the time, one to a line, **every free part percent-encoded** for §10a's reason. The first line names the form, so the bytes cannot verify as any other signed object.

**The rules are five.**

1. **A correction only lowers.** One that would raise what the household pays is not a correction: it is a new offer, which the household decides and signs like any other (§2.1), and it settles and is charged as its own settlement. An implementation MUST refuse an amount below 1.
2. **It is the merchant's.** An implementation MUST verify the signature against the key registered for the merchant named, and MUST refuse `422 not_merchant_of_record` from a merchant that was charged nothing on the settlement's lines (a disputed line was never charged, §6.5).
3. **It needs nothing of the household**, because it only takes something off, and a household is never asked to sign a reduction of its own bill.
4. **Together they lower no more than was paid.** The sum of one merchant's corrections MUST NOT exceed that merchant's charged lines plus the carriage the household's statement carried; beyond it, `422 correction_exceeds_charge`.
5. **The same correction twice is one correction.** An identical retry answers `200` with the record already held; the same identifier with anything different answers `409 correction_conflict`, so a retry can never become a second reduction.

**The household's receipt shows the original, each correction and the net**, at `GET /offers/{id}/corrections`: the settlement's `charged` and the carriage as they were signed, every correction in the order it arrived, and what remains. `GET /offers/{id}/settlement` is unchanged, because it is the signed record.

**It moves with the household.** A household's export carries its corrections as `corrections`, by offer, in `valence-node/10` (§14.2). An import MUST hold each one to the rules above against the settlement the same body carries, MUST refuse `422 unscoped_correction` one naming an offer the body does not carry and `422 correction_without_settlement` one whose offer arrives without its settlement, and MUST NOT add to or remove from the corrections of an offer the host already holds.

**What it does not do.** It moves no money: a refund is made on the merchant's own account by the merchant's own provider, and the correction is the record that it was. It does not change the day a daily ceiling is read against (§16.3), which keeps counting what was settled; a reduction that raised the room left in a day would let a merchant's refund authorise the next charge. **And it builds no route by which a household asks for a refund**, which stays the merchant's to give under its own return terms (§10a, requirement 7).

### 6.6a A refund that came back is recorded beside its correction

**Decided 2026-09-23.** A refund can fail after it was made. The merchant refunds on its own account, appends a `refund` correction (§6.6), and weeks later the card issuer returns the refund to the merchant, so the household never receives it. The correction is still true, because the merchant did refund and the household's bill was lowered; what changed is that the household is now owed the amount. A payment provider says the same of its own refunds: Stripe documents (docs.stripe.com/refunds, "Handling failed refunds", read 2026-09-23) that a failed refund's amount goes back to the merchant's balance, which can take up to 30 days, and that the merchant must then arrange to refund the customer another way.

So a correction is never withdrawn and a failed refund is never retried here. The merchant appends a second signed record saying the refund came back, and, once it has repaid the household another way, a third saying so:

```
correction_return
  correction     the id of a refund correction on this offer
  offer          the offer whose correction it follows
  merchant       the correction's own merchant, which signs it
  state          returned or repaid
  note           the merchant's own words, shown to the household as written, at most 500 characters
  at             when, never before the correction, and a repayment never before its return
  signature      by the merchant's registered key, over the canonical form
```

The canonical form is `valence-correction-return/1`, then the correction, the offer, the merchant, the state, the note and the time, one to a line, **every free part percent-encoded** as a correction's are. The first line names the form, so these bytes cannot verify as a correction or any other signed object.

`POST /offers/{id}/returns` takes `{correction, merchant, state, note, at, signature}`, the offer being the path's. **The rules are six.**

1. **Only a refund comes back.** A corrected collection moved no money, so there is nothing to return: an implementation MUST refuse `422 not_a_refund` a record naming one, and `404 unknown_correction` one naming no correction on the offer. An offer with no settlement, or one deleted with its household (§14.3), answers `404 not_found`, as the corrections route does.
2. **It is the correction's merchant's.** An implementation MUST refuse `422 not_merchant_of_record` a record whose merchant is not the correction's, and MUST verify the signature against that merchant's registered key, refusing `422 unknown_merchant` where none is registered and `422 bad_signature` where it does not verify.
3. **Nothing comes back before it was sent.** A record dated before its correction, or a repayment dated before its return, is refused `422 return_before_correction`.
4. **A repayment follows a return.** A `repaid` record with no `returned` record held for its correction is refused `409 not_returned`.
5. **At most one of each.** A correction has at most one `returned` and one `repaid` record. An identical retry answers `200` with the record held; the same correction and state with any field different answers `409 return_conflict`, so a retry never becomes a second record.
6. **The shape is checked first.** A state outside the two, a note over 500 characters, an `at` that is not a non-negative safe integer, or any field the record does not name is `400 malformed`.

**The household's receipt gains two keys, and only when there is something to show.** `GET /offers/{id}/corrections` answers as §6.6 says, and, where at least one record is held for the offer, also `returns`, every record oldest first by `at` and then by arrival, and `owed`, the sum of the amounts of the refund corrections that have a `returned` record and no `repaid` one. **Where no record is held both keys are absent, not null and not empty**, because clients decode this receipt's keys exactly and a key that was always present would fail every receipt a client built before this section reads. Neither record changes `net`: the correction already lowered what the household pays, and what it is owed is a debt between it and the merchant, not a change to the bill.

**It moves with the household.** A household's export carries the records as `correction_returns`, a map from an offer's id to a non-empty list, in `valence-node/12` (§14), where the field is required and may be empty. A `valence-node/10` or `/11` export carries none and is still accepted. An import MUST hold each record to the rules above against the corrections the same body carries, MUST refuse `422 unscoped_return` a record whose offer or correction the body does not carry, and MUST NOT add to or remove from the records of an offer the host already holds.

**What it does not do.** It moves no money, in either direction: the refund was the merchant's and so is the repayment, and the platform neither holds the amount nor pays it. **It builds no route by which a household asks for the money**, as §6.6 builds none for a refund; the hub shows the merchant's signed contact from the offer's disclosure (§10a) beside the record so that the two can settle it directly. **And it does not retry the refund**, because a refund can go only to the payment method that paid, which is the one that just failed, and the provider itself says the repayment must be arranged another way.

----

## 7. Lineage

A lineage edge records that one household gave a specific product to another. It is created when a candidate is `kept` with `kept_as = gift`.

```
edge
  id
  from        key identifier of the giver
  to          key identifier of the recipient
  product     reference
  merchant    reference
  maker       who made it (clause 12). Inside the signed bytes, like every other field here
  kind        gift | return | regift | thanks
  occasion    string
  receipt     reference to the merchant's signed transaction receipt
  signature   by the giver's key
  created_at
```

### 7.1 Recognition

An edge is accepted when it is well formed and its signature verifies against the giver's registered key, and **it is not discriminated by which client software produced it** (clause 22). A conforming endpoint MUST accept such an edge regardless of its origin.

An accepted edge carries `attested`: whether an identity root endorsed the giver's key (clause 2), or the key is merely registered. Both are recorded and both are shown, with `attested` on the edge and on every row of the circle, because a viewer is entitled to know which of their edges rest on a root and which are somebody's word.

**An unattested edge makes nothing known.** It does not make a product known to the household it names, so it never removes that product from what is novel to them (§5.1). Anyone can register a key, so an unattested edge that counted toward what a household has been given would let a stranger empty that household's exploration floor by writing edges at it. Where a jurisdiction has no root a person can use (`02` §3.2 of the concept documents), every edge is unattested, and what is lost is the density of lineage rather than the ability to give.

Who endorses a key is clause 2's root and not this specification's business. The reference engine takes it as a flag on the fixture route that registers a key; a conforming host reads it from the root.

### 7.2 What the giver may see

The giver's response surface MAY show acts of the recipient: a `regift`, a `return`, a `thanks`. It **MUST NOT** show, or allow to be inferred, that a recipient did not reorder, did not open, or did not respond (clause 16).

This is a constraint on the schema, not on the interface. A conforming API has no field whose absence or value discloses recipient inaction. Implementers should test for inference, not only for presence.

**And the protection has a second half, which was assumed rather than written until 2026-09-13.** The reads under an offer's path say what a recipient did with a gift: `GET /offers/{id}/statement` lists the lines a collection found used, `GET /offers/{id}/approval` names every candidate and the giver. Neither is a giver's surface, and the schema of the giver's surfaces is clean; **what keeps a giver away from them is that nothing hands a giver an offer id.** A giver's own surfaces deal in edges, a ceremonial offer is created by the presenter, and a lineage edge carries a receipt hash and no offer reference.

So an implementation **MUST NOT put an offer reference on any giver-facing surface**, and that is checkable where the older sentence was not. §12 already shut the one route that would have: handing a giver the settlement statement of a ceremonial box. The rule generalises it.

**What is left over is not this section's**, and a refutation pass on 2026-09-12 was right that the section reads as though it were. The reference engine authenticates nobody, so a party that obtains an offer id by any means reads everything under it. That is clause 53's open half, which `08` §3 of the concept documents records and which proving needs a conforming host that authenticates reads. **This section binds the shape of a response and the shape of a surface; it does not and cannot bind who may ask.**

**Whether a conforming implementation owes an authenticated read is decided, 2026-09-13, and the answer is not yet.** It would reach every route in this document, and it is the one change that would let clause 53 be proved rather than asserted, so it is worth doing **at the moment somebody is certified against it** rather than now. What it costs to defer is stated plainly here so that nobody reads the deferral as an absence of the problem: **an implementation can conform to every word of this document and still answer a stranger who holds an offer id.** §15 carries it as an open question, and the concept documents' `08` §3 records it as the half of clause 53 that enforcement cannot reach from above the API. **What made deferring defensible** is the half that was closed instead: nothing in this specification hands a giver an offer id, and since 2026-09-13 nothing may.

### 7.3 Reciprocation

An implementation MAY make reciprocation easy. It MUST NOT notify, remind, or impose a deadline on it (clause 18).

### 7.4 Duplicate avoidance

A giver about to give may ask whether this household already has a product, and the answer is one bit. It runs only under a grant the recipient gave that giver for this use (clause 20, §9), only against a live action, and the asking is written into the recipient's own record, readable at `GET /households/{id}/queries`. An implementation MUST refuse the query with `422` when there is no live grant or no live action, and MUST record the row before returning the answer.

There is no route that enumerates what a household has received (clause 20). One bit at a time is still a read of the list, which is why the two bounds above exist and why the reads are visible to the person whose list it is.

### 7.5 A grant to a computation

Clause 9 admits one calculation across nodes: a person may grant their data to it, the grant is asked for that use, and the result is a form from which no node can be recovered. Clause 39 names the same thing as the one exception to a person never selling their data.

What runs is not this specification's business, and no computation is defined here. What is defined is the shape a grant must have to be one:

```
permission
  kind          party | computation
  result_form   "aggregate" on a computation, absent on a party grant
```

A grant with `kind: computation` MUST name `result_form: "aggregate"` and an implementation MUST refuse any other value with `422`, including one that names raw or per-person data. A grant to a party MUST NOT carry a result form at all. Everything else a grant must satisfy applies unchanged: it is asked against a live action, it is scoped, it is time-limited, it is revoked on its own, and it carries no price (clause 39).

The enum has one member on purpose. A person cannot grant raw data to a computation even if they wish to, because a model trained on it cannot un-train a revoked grant (clause 40), and whoever held the raw data would be holding per-person events (clause 29). The limit is on what a grant can express, which is the only place it can be enforced.

### 7.5b Carriage and delivery, which the household sees and the merchant does not

Added 2026-09-10. Two things belong on a household's surface and on no merchant's: **what carriage costs, and where the parcel is.**

```
delivery
  offer
  carriage      what carriage costs on this offer, in the smallest unit
  code          the delivery code of clause 49
  status        placed | in_transit | delivered | returned
  updated_at
```

`GET /offers/{id}/delivery` returns it to the household. **It is not on the offer, not on the settlement, and not in `valence-merchant/1`.** An implementation MUST refuse `code` and `status` as request fields on any merchant-facing route, and MUST NOT carry them in the merchant export (§14.1).

**The status moves and the carriage does not.** A second `POST /offers/{id}/delivery` for the same offer MUST be accepted where it advances the status and MUST be refused, with `422 carriage_fixed`, where it names a different carriage. The figure is one the approval (§10a.5) and the statement (§6.5) put in front of the household before it signed, and a despatch update carrying another one rewrites what a person read after they read it. The register took a plain overwrite until 2026-09-12, so a household that signed under a carriage had no record anywhere that it had. **The signature covered the lines and not the figure until 2026-09-13**, which was the open half of this and is question 40's answer: the carriage is inside the bytes a household signs (§6.5), so a settlement signed against one figure no longer verifies against another. This rule and that one are the two halves of the same guarantee, and **neither is sufficient alone**: the canonical form makes a swapped figure fail verification, and this refusal stops the swap from being recorded at all, which is what a household reading the register afterwards needs.

**Why the merchant is on the other side of this line.** Clause 49 keeps identity from the merchant, and a carrier's tracking number is a lookup key into the delivery address: a merchant holding one can read where the household lives from the carrier, without ever having a field for an address. The absence of the field is not the protection; the absence of anything that resolves to it is. This is an inference channel of the kind `04b` of the concept documents catalogues: not one of its eight by name, but the shape its last one warns about, two surfaces differenced, where a code that is harmless on its own resolves against a carrier's and gives an address.

**What the merchant needs instead, and already has.** A presenter learns what happened to the goods from the state machine and the recovery, not from a carrier: `present` ships, §11 records what came back, and settlement prices what was kept. Nothing in that path wants a tracking number.

**Carriage is on this surface and not on the candidate.** Clause 10 keeps the price the merchant's and clause 4 keeps a person-side fee from being a function of what was bought, so carriage is neither a price nor a fee here: it is what the shop is charged and shows, quoted to the household on its own line before it decides. `17` §2b of the concept documents holds the shape.

### 7.6 The recipient's record

A recipient's node records the fact of receipt and nothing else until that household becomes a giver (clause 19). No preference, no profile, no score is derived from having received.

### 7.6b A note is the writer's, and nothing here helps buy one

Added 2026-09-12. **A household that receives a gift may write a line about it (clause 27), and a maker that gave the gift is a seller.** Japan's 「一般消費者が事業者の表示であることを判別することが困難である表示」 (令和5年内閣府告示第19号, in force 2023-10-01) makes a seller's own display that a consumer cannot tell is the seller's an unfair display, and its 運用基準 puts the test at whether 「客観的な状況に基づき、第三者の自主的な意思による表示内容と認められない場合」. **Two of its examples reach this system.** A seller that gives goods 「表示してもらうことを目的に」 and receives a display along its own lines has made that display its own; so has one that lets a third party infer, 言外 or 言動から, that writing brings 「経済上の利益」, which the guideline's own note says is not only money but 「対価性を有する一切のもの」. **The next gift is such a thing.** The escape the guideline names is narrow and exact: a reward does not make the display the seller's where 「投稿（表示）内容について情報のやり取りが直接又は間接的に一切行われておらず」 and the content was the writer's own.

**So the rule here is about what this specification does not carry**, and it has three parts, each checkable.

- **Gift eligibility is a property of a product and never of a household.** `valence.gift_eligible` is a field of the merchant's feed (§8). No route accepts, stores or returns a per-household eligibility, and an implementation MUST NOT add one. A maker that could mark a household eligible could mark it eligible for writing.
- **The reasons an agent may exclude a candidate are the closed list in §10**, and none of them is about what a household has written. Extending that list is a change to this document, which is what keeps a routing rule readable; a rule named for a note would be the inference the 告示 forbids, written into the protocol.
- **No field carries a request for content.** A candidate carries no brief, and `POST /candidates/{id}/note` takes the writer's own author, text and audience and nothing from a merchant. An implementation MUST refuse a body with any other field, which §3.3's strictness already does and which this names so that nobody adds one later.

**What this cannot do is stated rather than implied.** A merchant reads the lines a writer chose to share with it (clause 27), so it can see who wrote. Whether it then gives again to those households is its own conduct, outside this system and invisible to it, and it is the merchant's liability under the 告示 rather than the hub's. Clause 16 removes the other half, since the absence of a note never reaches the giver. **The specification's claim is only that nothing here helps**, and a reader who wanted the stronger claim would have to remove clause 27's sharing, which is the writer's own choice and not this document's to take.

### 7.7 Display

Lineage is displayed as density within the viewer's own circle. Totals, network size and popularity rankings MUST NOT be displayed (clause 21). The merchant is never hidden.

----

## 8. Feed extension

A Valence-conformant merchant extends its ACP product feed. The gift fields were named `valence.sample_unit` and `valence.trial_eligible` until 2026-09-09: the same goods, described as a sample, are received as a promotion and read as worth less than their price, and described as a gift are received at their price from someone who chose to give them. The field names follow the thing rather than the trade's habit. **A `valence.gift_unit` row stood here until the evening of 2026-09-12**, naming a unit in which a product could be given rather than sold; §6.2 forbids exactly that field, a lane relabelling the product itself, and the row is removed rather than left as a contradiction.

| field | meaning |
|---|---|
| `valence.gift_eligible` | whether the maker allows it to be given. **A property of the product and never of a household** (§7.6b): an eligibility a maker could set per household is one it could set for writing |
| `valence.gift_meta` | wrapping options, ceremonial eligibility, price band |
| `category` | the merchant's own category for the product. It travels into the catalogue and onto the candidate. A mandate named values of it until §16.4 was withdrawn on 2026-09-12; nothing in this specification reads it now, and it is published because it is the merchant's own description. The specification does not define a vocabulary: a hub that ranked or interpreted categories would be judging merchandise, which clauses 1 and 44 remove |
| `valence.lineage_hook` | endpoint accepting lineage edges |
| `valence.reciprocity` | whether purchase history is returned to the household in standard form |

`valence.reciprocity` is the field a household's agent reads when deciding routing preference (clause 42). A merchant that does not return history is not excluded from anything; it is not preferred.

There is no sponsored-placement field, and a conforming feed schema has no room to add one (clause 14).

----

## 9. Endpoints

```
POST   /offers                      create. Validates the exploration floor.
POST   /offers/{id}/present         ship or render. Reserves.
POST   /offers/{id}/decisions       assign valences to candidates (signed as the mandate, §10.5, clause 35)
POST   /offers/{id}/settle          price, commit, return a signed receipt. Carries the household's signature over the statement, and its disputed lines, for a physical box with goods used (§6.5)
POST   /offers/{id}/withdraw        revoke, release
POST   /offers/{id}/remind          the one reminder (§10.4, clause 33)
GET    /offers/{id}                 one offer, with its candidates
GET    /offers/{id}/statement       the settlement statement a household signs, as proposed by the collection's record (§6.5)
GET    /offers/{id}/settlement      the settlement, once there is one
POST   /offers/{id}/corrections     a correction that lowers a signed settlement, signed by the merchant of record (§6.6)
GET    /offers/{id}/corrections     the household's receipt: the original, each correction and the net (§6.6)
POST   /offers/{id}/returns         a merchant's signed record that a refund came back, or was repaid another way (§6.6a)
GET    /offers/{id}/delivery        carriage and where the parcel is (§7.5b). The household's surface, never a merchant's
GET    /offers?household={id}&presenter={id}   the presenter's vertical view, and only that presenter's (clause 8)
POST   /candidates/{id}/note        one line, shared with whom the writer says
GET    /candidates/{id}/note?as=    the lines shared with that party (clause 27)
POST   /lineage                     accept an edge
POST   /_identities                 a public key: a presenter's, a household's or a recipient's (clause 2, §13.2)
POST   /households/{id}/offers      the person's copy of a decided offer, sent by the engine (§13.2)
POST   /households/{id}/settled     the person's copy of what settled, an amount and a date (§13.2, §16.3)
GET    /households/{id}/settled?since=  what has settled for this household since a moment, as a total
GET    /_node/mandates?household=  whether this household has any mandate here, as `has` (§16.2, question 56), its tightest `ceiling_daily` and `ceiling_out_of_network` (§16.3, questions 60 and 65) and its longest `cooling_seconds` (§16.5, question 68)
```

The same operations SHOULD be exposed as MCP tools, so that a merchant's agent and a household's agent call the same surface.

Three of these lines were corrected on 2026-09-08, after the conformance suites were written and found to require a surface this section did not describe.

- **The reserve moves from `POST /offers` to `POST /offers/{id}/present`.** The earlier text put it on creation, which contradicts §6.4's table and orphans a hold every time the exploration floor refuses an offer.
- **`POST /offers/{id}/remind` and `GET /offers/{id}` are named.** Both were required by the specification's own prose, §10.4 and §2.1, and neither appeared here. An implementation built from this section alone had no route for the one reminder clause 33 permits, and no way to read back the state the state machine describes.

A fourth line was added on 2026-09-09. **`GET /offers/{id}/settlement`** reads a settlement back. §6 delivers a signed receipt to the household in the response to `POST /offers/{id}/settle` and gave no way to ask for it again, so a household that lost that response had lost its receipt, and clause 43's export could omit settlements while every read still agreed. A conformance probe comparing two hosts found it: the export dropped the settlements and the hosts still answered alike, because nothing asked.

Three more were added on 2026-09-11 with §13.2, and they are the ones a deployment presenting a single role cannot do without: they are how the person's side comes to hold what is the person's. A deployment presenting both roles reaches the same state in process and need never call them, which is what the reference does.

**`GET /offers/{id}/statement` was added on 2026-09-12 with §6.5**, and `POST /offers/{id}/settle` gained a body the same day: a physical box with goods used had settled with no act of the household, and the statement is the screen that act is taken on.

An endpoint a conformance test depends on belongs in this list. Where the two disagree, this list is what an implementer reads.

### 9.1 Endpoints that must not exist

`/segments`, `/broadcast`, `/discounts`, `/ratings`, `/events/track`.

A conforming implementation does not have these routes. Their absence is checkable, and it is checked.

----

## 10. Digital binding: drafting

1. **Input.** History from the presenter's vertical ledger, season, prior valences, the exploration floor.
2. **Generate.** Either the merchant's agent or the household's agent composes candidates. Both enter through `POST /offers`. The specification does not care which, and the endpoint MUST NOT behave differently.
3. **Present.** Rendered in the household's approval surface with alternatives, and with the reason any candidate was excluded. The reason is one of the published rules and nothing else (clause 6, clause 36):

   | Rule | What it means |
   |---|---|
   | `auto_renewal` | the candidate carries an auto-renewing subscription (clause 48) |
   | `obstructed_cancellation` | cancelling it is harder than buying it (clause 48) |
   | `manufactured_scarcity` | the offer manufactures urgency or scarcity (clause 48) |
   | `late_price` | the price rises at checkout, by carriage or a fee not shown with the candidate. **No live clause names this**, and the parenthetical said clause 48 until 2026-09-11: clause 48 names exactly three detections, auto-renewing subscriptions, obstructed cancellation and manufactured scarcity, and a late price is none of them. The authority is §7.5b of this specification, which the rest of this row already says. This bites inside the network as well as outside it. An earlier version of this row said clause 10 prevents it inside, which is a join of two true things into a false one: clause 10 forbids a curator, a representative or a platform raising the merchant's price, and says nothing about a merchant adding carriage at its own checkout. What prevents it is the requirement that carriage appear as a line of its own beside the candidates, with the terms of consolidation, before the person decides. That was **old clause 54** until 2026-09-09, when it was withdrawn as a requirement on a surface rather than a prohibition. **It is §7.5b of this specification since 2026-09-10**, where the delivery carries the carriage on the household's side and the merchant is on the other side of the line |
   | `outside_mandate` | the candidate falls outside the mandate the household gave |
   | `declined_before` | the household returned this product before, and the agent is not offering it again |

   An implementation MUST refuse a deliberation whose reason is not in this list, with `400`. Adding a rule is a change to this specification, which is what makes an agent's routing auditable: every exclusion a person sees names a rule they can read here.
3b. **Disclose.** The screen a person decides on carries, for each merchant with a candidate in the offer, **a block of that merchant's own disclosure**, rendered as the merchant composed it, **and beside each candidate the quantity and unit price the offer already holds, with the offer's expiry and the carriage from the hub's delivery record**. See §10a.

3c. **Say which lines are still the household's.** Each candidate of `GET /offers/{id}/approval` MUST carry its `valence`. `offered` is a line waiting on the household; anything else is one a collection or an earlier decision has already resolved, and `POST /offers/{id}/decisions` refuses it with `409 already_decided`.

   **A physical box is collected line by line and the offer stays `presented`** (§11), so an approval routinely carries both kinds at once. Until 2026-09-12 the surface rendered every candidate identically with nothing to tell them apart, and a hub that asked for a choice on each could never confirm the lines that were still the household's: the member read a refusal naming a candidate id and had no way forward from that screen. Found by a refutation pass over the reference hub.

4. **Decide.** Per candidate. One tap to confirm. At most one reminder (clause 33).
5. **Sign.** The decided set is signed as an AP2 mandate, and `POST /offers/{id}/decisions` carries the signature beside the decisions (clause 35). What is signed is the set in this canonical shape, so a signature made by one hub verifies at any conforming endpoint:

   ```
   <offer id>
   <candidate>:<valence>:<kept_as or empty>:<lineage or empty>
   ```

   one line per decision in ascending candidate id, UTF-8, `\n` between lines; the signature is over those bytes, base64, by the key registered for the household the offer's `mandate` names, which is that identifier up to its full stop (§13.2, question 55): a mandate names no key of its own, so nobody can hold one by taking its name first. **A signature is verified by the type of the key it is checked against**: ed25519 over the bytes as they are, ECDSA on P-256 (ES256) or RSA (RS256) over their SHA-256. This said ed25519 alone until 2026-09-11, and it refused the key most devices carry: a member who joined through a hub holds a passkey, which is P-256 on almost every phone and laptop, and that member could register a key and then confirm nothing with it and sign no change to their own mandate (§16.1). The same rule reads every signature this specification names. An implementation MUST refuse, with `422`, a decided set with no signature, a signature by another key, or a signature over a set other than the one sent; nothing is written on refusal, on the durable store as well as in memory. **§16.3's record of a decided set's protections has to be written with the decision and not before it**: the reference wrote it before reporting the offer to the household's day, which is the last thing in that route that can fail, and a day source that threw left the record on disk for a set the store still held as `presented`. Measured by the second refutation pass over question 68; the direction was protective, since a stale record can only refuse more, but the rule is the rule. **A decision that loses a race to another decision of the same set is refused `409 already_decided`** (decided 2026-09-20), the same name §10.3c gives a line an earlier decision or a collection has already resolved, because it is the same fact arriving a moment later: an implementation that reads a household's protections at the decision waits, and the lines can be decided during the wait. An implementation MUST NOT invent a second name for it.

   **A passkey cannot sign those bytes, and the concept documents assume it does.** Found on 2026-09-11, while building the member's side. An authenticator signs the concatenation of its own `authenticatorData` and the SHA-256 of `clientDataJSON`, never bytes a caller hands it, so a signature made by a password manager over this canonical form does not exist. `04` §2.1 of the concept documents said the hub asks a manager for a WebAuthn signature and nothing else, `12` called the mandate "signed with a passkey (the SPC pattern)", and `05` said the same of an individual mandate. As written, an implementation that followed them could not conform. **All three were corrected on 2026-09-11**, each keeping the sentence it used to carry, and this paragraph is kept because the correction is the finding: the documents described the thing every payments article describes, and the thing does not exist.

   **So a decided set carries one of two shapes**, and an implementation MUST accept both.

   | shape | what is sent | how it is verified |
   |---|---|---|
   | `signature` | a signature over the canonical bytes, base64 | against the key registered for the mandate's household (§13.2), by that key's type |
   | `assertion` | `authenticator_data`, `client_data_json`, `signature`, base64 each | the `challenge` inside the client data equals the base64url SHA-256 of the canonical bytes, and the signature covers `authenticator_data` concatenated with the SHA-256 of `client_data_json`, by the key registered for the mandate's household (§13.2) |

   **The canonical form is what is signed in both**, once directly and once as the challenge. That is the whole reason the challenge is not random here: a random challenge proves a person was present and says nothing about what they agreed to, and clause 35 is about what they agreed to.

   The conformance suites exercise both, and build the second themselves rather than asking for an authenticator, because a suite that needed one could not run anywhere. A member's device produces it for real.

   **What the second shape is checked for.** Written on 2026-09-11, replacing a paragraph that listed three things the reference did not check; two of them it now does.

   - **The flags.** An implementation MUST refuse, with `422`, an assertion whose `authenticator_data` does not say the person was both present and verified. A device that signed with nobody at it, or without checking who was, proves that a key was used, and clause 35 asks that a person agreed. The flags are the byte at offset 32, `0x01` for present and `0x04` for verified; every other bit is the authenticator's business.
   - **The relying party.** The first 32 bytes of `authenticator_data` are the SHA-256 of the name the device signed for. An implementation MUST compare them against the name its deployment declares for itself (§14b) and MUST refuse an assertion made for another, however good its challenge and its signature. The name is the hub's, so on a split deployment the engine is told it, which is one more thing on §13.1's interface. It has no default and an engine without one MUST refuse to start: a shape this specification requires an implementation to accept is not a shape it may switch off.
   - **What is still not compared** is the `origin` inside the client data. The relying party hash is the authenticator's own statement of where it signed and the origin is the client's, so the hash is the one that is checked. What that gives up: an assertion made at any origin under the same relying party id verifies, which for a deployment that declares a parent domain means a sibling host's page can confirm a set. A deployment declares the host it serves the hub on, and not a parent, unless it means exactly that.

   **A confirmation is used once.** An implementation MUST refuse, with `422 confirmation_reused`, a confirmation of either shape that it has already accepted for that offer. Found by an adversarial pass on 2026-09-11 and measured: the canonical form binds a decided set to an offer and to nothing else, so after a person took a set back inside its cooling window (§16.5), sending the same bytes again put it back. Anything that saw the confirmation once, the hub that carried it included, could undo the withdrawal. The cost is named rather than hidden: ed25519 signatures are deterministic, so a person who withdraws and then confirms the byte-identical set with a bare signature is refused and has to change a line or sign again with a device whose signature differs. **What this does not do is bind a confirmation to a moment.** A nonce or a version inside the canonical bytes would, and that is a change to what every implementation signs, so it is in §15 as an open question rather than settled here.

6. **Order.** Kept candidates proceed to an ACP checkout session.

   **§1 says this specification does not define payment, and this note does not start.** It records the one property of that checkout the constitution leans on, so that a reader does not have to find it twice. Constitution clause 49, as amended on 2026-09-11, says nothing sent to a merchant on a person's behalf can be used to charge that person again. In the digital binding what is sent is a delegated payment, and the Delegated Payment Spec (developers.openai.com/commerce/specs/payment, read 2026-09-11) says it is **single-use**, with an allowance whose `reason` is an enum of one value, `one_time`, described as "should not be used again for other flows. Usage upto max amount", bound to one `checkout_session_id`, one `merchant_id`, a `max_amount` and an `expires_at`.

   **Two things follow, and only the second is this specification's.** The property clause 49 needs belongs to the payment spec and is enforced by the merchant's own processor, so an implementation that conforms here still owes nothing about payment. And **"single-use" is the payment spec's word rather than a count this specification can check**: the allowance says usage up to the maximum amount, which is a weaker sentence than one authorisation. Where a deployment wants the stronger property it asks its processor, and the concept documents record that conversation rather than this file.

Drafting from history alone converges on last week's order. The exploration floor is what prevents it; trial candidates are what fill the floor.

----


----

## 10a. The merchant's disclosure, which the hub renders and does not compose

**Every jurisdiction makes a seller tell a buyer certain things before the buyer commits, and none of them makes the seller's software house tell them.** This specification does not say what those things are: the list is the seller's law and not this document's business, in the same way §5 publishes no exploration rate and §16.4 named no categories. What it says is **who composes the text, who may change it, and what happens when it is missing.**

```
disclosure
  merchant     whose disclosure this is, matching a candidate's merchant
  product      null for the merchant's standing text; a product reference for a block about that product alone (requirement 5)
  version      the merchant's own version of this text
  items[]      label and value, in the merchant's own order
  contact      OPTIONAL. kind (email, tel or url) and value, the merchant's own contact (requirement 7)
  signature    by the merchant's registered key, over the canonical form
```

The canonical form is the merchant, the version, the product (empty for the standing text), and then each item as `label` and `value`, **every part percent-encoded** before the separators join them, for the reason §8 and §16.1 escape theirs: a plain join lets whoever relays the block move the boundary between two fields under a signature that still verifies. The product is inside the signed bytes so that a block signed for one product cannot be re-filed under another, or under the merchant as a whole. **Where the merchant gives a contact, one final line is appended**, `contact:<kind>=<value>` with the value percent-encoded; absent or null, no line is appended and the bytes are identical to a disclosure with no contact at all, so a signature made before this field existed still verifies.

**The requirements are five, and each is checkable.**

1. **A disclosure is the merchant's.** An implementation MUST take it from the merchant's registered disclosure and MUST NOT take any part of it from the request that creates an offer or from the request that decides one. A field through which a caller can write a seller's legal text is the same defect as a field through which a caller can write a price (§3.1).
2. **It is rendered as composed.** An implementation MUST return the items as the merchant signed them, in the merchant's order, without adding, removing, reordering, translating or summarising. **A hub that summarises a disclosure has composed one.**
3. **An offer without one is not presented, and a decision without one is refused.** `POST /offers/{id}/present` MUST refuse with `422` and the reason `disclosure_missing` when any candidate names a merchant for which the offer carries no disclosure. `POST /offers/{id}/decisions` MUST refuse the same way when a candidate in the decided set names one, or names one whose signature does not verify.

4. **The person sees it before they sign, not after.** It travels on the offer, so `GET /offers/{id}` carries it **and so does `GET /offers/{id}/approval`, which is the screen a person signs from**; an implementation that returns it only with a receipt has disclosed after the commitment, which is the one thing the requirement exists against. **The second half of that sentence was missing for the first hours of this section's life**, and the probe written for it read the offer rather than the approval: the requirement was satisfied on a surface no member's hub reads. A requirement is only as good as the surface it is checked on.

5. **A block is the merchant's standing text, and the screen is what discharges the duty.** A disclosure is keyed on the merchant and is registered before any offer exists, so it can carry only what the merchant knows in advance. **The facts of the particular sale come from the offer**, which already froze them at creation against the presenter's catalogue: the quantity and the unit price of each candidate, and the expiry. **That catalogue is the presenter's and not the merchant's**, registered at a route this engine marks out of specification and verified against the presenter's key, and a version of this sentence said the merchant had signed it. So the price on the screen is the presenter's assertion of the merchant's price, which is the merchant speaking through its own contractor where the presenter is its platform and is not the seller where it is not; **and from the hub's own delivery record (§7.5b), the carriage**, which the offer does not hold because a merchant must not. An implementation MUST render the quantity and the unit price per candidate beside that candidate's merchant's block on `GET /offers/{id}/approval`, and MUST render the carriage there whenever a delivery is recorded for the offer, as `carriage`, null until one is. **A screen that shows the block alone has shown standing terms and not a sale.**

   **This requirement exists because the first version of this section got the diagnosis wrong.** A refutation pass on 2026-09-12 found that a block keyed on the merchant cannot carry 法12条の6第1項1号's 「当該売買契約に基づいて販売する商品……の分量」, which is per contract and per product, and the conclusion drawn was that the key was wrong. It is not: what the provision requires is that the items **appear on the screen**, not that one signed object carry all of them. **Rekeying would have cost what it does not buy.** Per merchant and product still misses the quantity, which is chosen when the offer is made. Per merchant and offer carries everything under one signature and forces a merchant to be able to sign while an offer is being assembled, which a shop hosted on somebody else's platform cannot do. The Japanese provision is named here as the worked example and not as the rule: **the general form is that standing facts come from the block and per-contract facts come from the offer.** Two things the refutation pass of 2026-09-12 added. A block keyed on the merchant cannot carry a term that differs between that merchant's products, and a strict term displayed against a product with better terms is a misleading display for which the merchant is liable and the household loses a statutory right; **so the key admits an optional product**, taken the same evening. A block carrying `product` is about that product alone and carries only the items that differ for it. An implementation MUST store it beside the merchant's standing text and never in its place, MUST attach it to an offer only where a candidate names that product, and MUST NOT let it satisfy requirement 3, which asks for the standing text. On the screen the product block is rendered adjacent to that product's line, and where a label appears in both blocks the product block's item prevails for that line and the standing text's for every other; the two blocks are shown as signed, not merged, so that what a person read is what a merchant signed. **Which block governs which line is named on the line**, as `disclosure: { merchant, product }` on each candidate of the approval and each line of the statement: the merchant's block for that product where the offer carries one, and its standing text otherwise. Added 2026-09-12, because the rule was a rendering instruction in prose and no probe could reach it, so a hub could pair any block with any line and pass everything. **What stays the hub's is the visual adjacency**: the field says which block, not where on the screen it sits, and condition 15 already admits that half. It costs the merchant nothing the standing block does not already cost, one signature before any offer exists. And one screen carries several merchants' blocks, so each merchant's block is rendered adjacent to that merchant's own lines and to nothing else.

**Why this is here rather than in the merchant-side platform.** The duty is the seller's, and the surface is the person's agent's. A specification that left the join to each deployment would leave the person's agent free to decide what a seller's notice says, which is a party that is not the seller speaking as the seller. **No clause is cited for that here on purpose.** Two were on 2026-09-12 and a refutation pass took both the same day: clause 45's subject is the hub, which is the person's agent, and clause 11 makes a curator a disclosed agent for the act of signing a receipt and for nothing wider. The requirement below stands on its own reasoning. **The hub is a contractor for rendering and never an agent for composing**, and clause 54 is satisfied because a party that renders a statutory notice is a party to no transaction.

**What this does not do.** It does not check that a disclosure is complete, or true, or in the right language, because none of those is decidable here: the list is the seller's law. An implementation that carries an empty `items[]` signed by the merchant satisfies every requirement above and satisfies no statute anywhere. **That limit is written down rather than left to be discovered**, and it is the reason the block is signed: what a merchant disclosed is provable afterwards, which is what a regulator and a household both need.

6. **The procedure a person applies through is the presenter's, and a hub renders it.** An implementation MUST NOT let a hub vary what it renders: the block as its merchant signed it, the quantity and the unit price as the offer froze them, the expiry, and the carriage from the delivery record, in the order they were composed. **A hub chooses where things sit on a screen and nothing else** (§10a.5), and this names the consequence rather than adding a rule: what the household applies through is defined by the presenter, which composes the offer, and rendered by whatever hub the person happens to use.

   **Why it is written down, and it is not a technical requirement.** 特商法12条の6 attaches its duty to 「販売業者若しくは……それらの**委託を受けた者**が……映像面に表示する**手続**に従つて」 a customer's application, and a presenter composing offers for a merchant is that merchant's contractor without argument. 消費者庁's clause-by-clause commentary defines 電子契約 as 「販売業者等（**これらの者の委託を受けた者を含む**。）が顧客のコンピューター等の画面上に申込みを行うための**手続を表示させ**」, the seller or its contractor **causing** the procedure to be displayed, and 別添9 makes the screen test functional, 「表題の有無や内容、形式にかかわらず」, with its footnote 2 reaching chat and SNS, so the article plainly does not turn on whose software draws the pixels.

   **So a fork's surface is not an escape and was never meant to be one.** Question 38 of the concept documents asked whether a hub the merchant never appointed displays such a screen at all, and the answer this specification builds on is that the question does not reach the design: the procedure is the presenter's wherever it is rendered, and the duty stays on the merchant where the article puts it. **What remains genuinely unsettled is narrower**, whether a merchant that merely publishes a signed block has entrusted anything to anybody, and this design never relies on that: it rests on the presenter, which is entrusted by composing the offer. 法12条の3 and 12条の4 are the reason to think the narrower reading is right, because where that Act wants a contractor to carry a duty in its own name it creates a named category and demands 「一括して委託」.

   **Presentation is where refusing costs least**, and this section refused only at the decision when it was written, on the reasoning that refusing earlier would let one merchant's omission stop a presenter offering anything at all. **That is backwards.** Refusing at creation costs the presenter one candidate. Refusing at the decision costs a household the whole signed set, because a decided set is all-or-nothing (§10.5), and the person has already read it, decided and signed. **The check at the decision stays** because an offer imported under §14.2 never passed through the receiving host's presentation, and it is the only thing between a block signed by a key that host never held and a household's signature.

7. **A merchant may sign a contact, and the hub shows it beside its return terms.** Question 72, decided 2026-09-22. `contact` is OPTIONAL: `kind` is `email`, `tel` or `url`, and `value` is the merchant's own. Where present, an implementation MUST render it exactly as the merchant signed it, on every surface that already carries the block (requirement 4). **Where the merchant gave none, the key is absent rather than null**, so a client that reads a block's keys exactly, as the reference's iOS and Android clients do, reads a block from before this field unchanged. **This is not a messaging feature.** The hub hands over nothing through it: no household data leaves, no message is composed or sent on the household's behalf, and no refund is initiated. A household that wants to reach the merchant contacts it itself, by whatever the block gives; the hub's part ends at showing it. An implementation MUST NOT add a route that sends anything to a merchant on a household's behalf under this field, and MUST NOT treat its presence as a refund channel.

## 11. Physical binding: recovery

| stage | rule |
|---|---|
| recovery | the presenter collects unopened candidates and records `returned` |
| redistribution | permitted only for unopened, ambient goods within the freshness window, with a temperature record where the category requires it. Local food-safety practice governs. |
| loss | after the recovery deadline plus a grace period, or at the collection for an item named `missing`, `lost`. Borne by the stock holder, never billed to the household. |
| cadence | monthly settlement |

### 11.2 Silence does not mean the same thing in the two bindings

§2.2 makes an undecided digital candidate `returned` at expiry, because an order is a debt and none should be created by silence. **The physical binding does not follow that rule and must not.** The goods are in a household's home. Nobody has looked at them, and recording them as returned is a claim about the world rather than a default.

So an undecided physical candidate stays undecided at expiry, and only two things resolve it:

- **the collection**, which records what came back unopened as `returned`, what was used as `consumed`, and what was not in the box as `missing`, which makes it `lost`
- **the deadline**, after which anything neither collected nor decided becomes `lost`

**A first collection MUST resolve every undecided candidate.** `POST /offers/{id}/recovery` takes `returned`, `consumed`, an optional `missing` and, where `missing` names anything, `missing_notes`, an object giving a non-empty note of at most 500 characters for each missing candidate. It MUST refuse, with `422 collection_incomplete`, a first collection that leaves a candidate still `offered` unnamed in all three, and with `422 candidate_decided` one that names a candidate already decided as anything but `returned` (kept by the household, or made `lost` by the deadline). **It MAY name a candidate the household decided `returned`**, as `consumed` or `missing`, and that verdict replaces the household's: a household may say an item is not wanted, but it is the collection that finds whether it was used or is gone, and an overruled line comes to the household on the statement to sign or dispute. Revised the same day by the founder's decisions on question 46.

**A missing item carries a note, and the note travels.** A collection naming a candidate `missing` without a note for it MUST be refused with `422 missing_note_required`. The note is stored with the collection and carried in the household's export and the merchant's (§14, §14.1), so the party holding stock risk receives an attributable, per-item record rather than a silent loss. A note keyed to a candidate the collection did not name `missing` is `400 malformed`. The specification does not judge the note, and a `missing` record founds no claim against the household (§3.2).

**The order of the refusals is part of the rule**, so an implementation built from this text names the same refusal as any other: `unknown_candidate`, then `returned_and_consumed` for a candidate in more than one list or twice in one, then `missing_note_required`, then `already_collected` for any collection after the first, and only for a first collection `candidate_decided`, then `collection_incomplete`. A repeated collection is therefore refused `already_collected` whatever it names, once its body is otherwise well formed.

Why the rule exists, added 2026-09-14 by question 46. The deadline makes an item `lost` only while nothing has been collected, and a second collection is refused, so an item the first collection left out stayed `offered` for good and the offer could neither settle nor be collected again. And a route that found an item gone had no true verdict to record: `consumed` put it on the household's statement and `returned` said goods came back that did not. **`missing` is never billed**, like any `lost`, and it is not a verdict a decision may carry. That alone did not make it safe, and a review pass on 2026-09-14 said so: unsigned and undisputable, it was a merchant's statement about a household's home that the household never saw, and a loss moved to the stock holder on the merchant's word. So it is on the statement, it may be disputed, it founds no claim (§3.2), and it carries a note.

**Every rule of a collection belongs to the implementation's engine and not to its route**, which this section has assumed since question 46 and which §16.3's record broke for a day. The record of what a box its collection decided is held to was made on a path only the reference's own route took, and the in-process call beside it decided a box and recorded nothing: the second refutation pass over question 68 measured it, and named the service behind one of the reference deployments as a caller of that path. An implementation MUST apply this section's rules, and §16.3's and §16.5's records, wherever a collection is recorded, and MUST NOT make one of them a property of one entry point. **The cost is that recording a collection waits on a read**, and it never refuses on one: a line the deadline resolves is `lost`, which §3.2 never bills, so refusing a collection moves the loss to whoever holds the stock for goods the household did use.

The grace period after the recovery deadline is a deployment parameter with no recommended figure, as the exploration rate is. An implementation MUST NOT make an uncollected physical candidate `returned`, and MUST NOT bill a household for one that became `lost`.

**Neither `consumed` nor `lost` is a verdict a decision may carry.** `POST /offers/{id}/decisions` MUST refuse a decided set naming either, with `422`. Both are facts the collection or the deadline records about goods in a home, and a household that could declare them would pay cost for what it kept, or nothing for what it lost. This was added on 2026-09-09, after an adversarial pass measured a household signing `consumed` and `lost` over its own goods and paying 2000 of 6000.

A candidate MUST NOT appear in more than one of the returned, consumed and missing lists of one collection, with `422 returned_and_consumed`, **a collection MUST name only candidates of the offer it is recorded against**, with `422 unknown_candidate` otherwise, and a collection MUST NOT be recorded twice for one offer. The middle rule was added on 2026-09-12: an id belonging to no candidate resolved nothing, and the offer still read as collected with goods used, so §6.5's block held over that household with no line for it to sign.

**A cooling window takes back what the person signed, and nothing else.** A physical offer reaches `decided` when the collection resolves its last candidate, so `DELETE /offers/{id}/decisions` (§16.5) MUST leave every candidate the collection named exactly as the collection left it. An implementation that reset them made `consumed` into `offered`, whereupon the household signed `returned` over goods it had used and settled at nothing, on a receipt saying they came back unopened. The rule above would have been true of one route and false of the system.

**What the collection's record may do on its own is nothing.** Added 2026-09-12 with §6.5. A consumed line is charged only on the household's signature over the settlement statement, a missing line is shown on it for the household to sign or dispute, a disputed line leaves the rail, and the next box is not presented while a statement stands unsigned. The household still cannot name the verdict; it confirms the collection's, or disputes a line of it. The rule above and §6.5 are two halves of one thing: the collection says what happened to the goods, and the household says what it will pay for.

### 11.1 Eligibility

A product is eligible for the physical binding when it is ambient, keeps for at least three times the offer period, is small enough that ten fit in one container, and carries enough margin to absorb recovery and redistribution. Chilled and bulky goods are out of scope for this binding. Regulated categories, including alcohol and medicines, are out of scope entirely.

**Eligibility is recorded on the presenter's catalogue and checked when the offer is created**, not when the goods are loaded. The presenter is the party that knows whether a product is ambient and how long it keeps, and creation is the last moment at which refusing costs nothing.

**A physical line carries one of its product.** Question 49, decided 2026-09-15. `POST /offers` MUST refuse, with `422 physical_quantity`, a physical offer with a candidate whose `quantity` is greater than 1 (a quantity below 1 is `400 malformed` for every binding). A collection gives a line one verdict, so a line of two with one used was `consumed` and charged for both, and §5's rule of one line per product left no way to record the unused one. Recording part of a line is a change to the collection, the statement the household signs and the settlement, and it is not made here. A digital line may carry any quantity, because a digital line is decided whole.

The digital binding has no eligibility restriction.

----

## 12. Ceremonial offers

The purpose `ceremonial` covers the return gift: the offer sent to many recipients after a wedding, a birth, or a funeral, where the giver has chosen a price band and each recipient chooses one item.

A ceremonial offer names a `giver` beside its `price_band`, and the giver is the payer: the reserve is held against the giver and the settlement's `payer` names them. The `household` on the offer is the recipient, who chooses. An implementation MUST refuse a ceremonial offer that names no giver, and MUST refuse `giver` or `price_band` on any other purpose. Before 2026-09-09 the engine reserved and committed against the household on the offer, which billed the recipient of a return gift for the gift.

**A gift is presented only on its giver's signature** (question 64, decided 2026-09-19). An implementation MUST refuse to present a ceremonial offer with `422 gift_unsigned` unless the body carries the giver's `signature` or passkey `assertion` over the gift, with `422 bad_signature` where it does not verify against the key registered under the giver's name, and with `422 unsigned` where no key is registered under it, and MUST reserve nothing before it verifies. **The giver is a household identifier** (§13.2): an implementation MUST refuse a ceremonial offer whose `giver` is not one with `422 name_is_not_the_key`. The giver is the name its signature is checked against, and a name that is not a key was first-come at registration, so the third refutation pass over this question measured a presenter registering its own key under `grandmother-tanaka`, signing, presenting and settling 2,100 against that name (question 58). The bytes are, one to a line, `valence.gift.2`, the host (the relying party it asserts for, as §16.1's mandate form names it), the offer's id, the giver, the recipient household, the presenter, the band's minimum and maximum, the most the offer can come to (§6.4's upper bound, which leaves out what a maker gave) and the expiry, **with the host and the three names percent-encoded**, so that a name holding the separator cannot make two sets of terms one set of bytes. `valence.gift.1` named no host, and what kept a signature from being replayed at another host was only that the host mints the offer id; an implementation that let a presenter choose one would have inherited question 58 in full. A host serves the terms, its own name among them, at `GET /offers/{id}/gift` with the passkey challenge beside them, and a giver's device recomputes them from the offer rather than trusting them. Until this question the giver was whatever household the presenter wrote: measured by a refutation pass, a household named as giver was charged 1500 without any act of its own, and after question 60 its own purchases were then refused on its daily ceiling. An offer that is not ceremonial MUST NOT carry the field.

**A ceremonial offer is digital.** An implementation MUST refuse `purpose: ceremonial` with `binding: physical`, with `422 ceremonial_is_digital`. Added 2026-09-12, after a refutation pass found that the combination breaks §6.5's premise: clause 25 makes the giver the party charged and §6.5 makes the household's signature over the settlement statement the application for a consumed line, so a physical ceremonial box charges a party that took no act at settlement while the party that acted pays nothing. The same offer also reported what settled against the recipient's daily ceiling (§16.3) while the giver paid, which question 60 closed for every ceremonial offer.

**Handing the statement to the giver instead is shut, and not by preference.** It lists what the recipient used, which is the candidates clause 24 keeps from the giver and the signal clause 16 and §7.2 forbid returning to them. **So the refusal is the answer available**, and it is one line that opens again.

**The shape that would work is recorded rather than built**, because nothing asks for the combination today. A giver who chose a band made an authorisation in advance, bounded by that band, which is the thing §6.5 exists because nobody had made; a consumed line could settle as a kept line inside it, with no statement and no second signature. An implementation wanting the physical return gift is asking for that design and not for this refusal to be lifted.

| requirement | clause |
|---|---|
| The recipient chooses; the giver does not see the candidates | 24 |
| The offer carries the band the giver chose, shown to the recipient on the approval surface as well as the offer, and no candidate lies outside it. The band bounds the **line**, `unit_price × quantity`, not the unit: five units of something inside the band is five times the band. A candidate outside it is refused with `422 outside_band`, and a ceremonial offer without a band with `400` | 23 |
| If nothing is chosen before expiry, one candidate is `defaulted` and shipped. "Nothing chosen" is the whole condition: a recipient who kept one item and left the rest has chosen, and no default ships beside a kept candidate | 25 |
| Nothing is earned from an unredeemed offer | 25 |
| Cards, wrapping and denominational wording match local convention exactly | none. This was **old clause 29** until 2026-09-09, when the review withdrew it as a requirement standing in a list of prohibitions. It is this specification's, and no clause backs it |

The last is not decoration. An implementation that gets the wording of a funeral return wrong has failed regardless of the rest.

Candidates for a ceremonial offer are composed from convention — what is customary for the occasion and the recipient's rough demographic — not from a model of the recipient, who by definition has no record.

----

## 13. Conformance

An implementation is Valence-conformant when it:

1. implements the state machine in §2.1 with the expiry defaults in §2.2
2. rejects offers below the exploration floor with `422` and exposes no bypass
3. has no route from §9.1 and no field from §3.3
4. discloses no recipient inaction on the giver's surface (§7.2)
5. holds no household balance (§6.1)
6. freezes terms at `config_version` (§6.3)
7. accepts well-formed lineage edges regardless of client (§7.1)
8. bills no household for `lost` (§3.2)
9. refuses `consumed` and `lost` as decisions, refuses to withdraw a decided offer, and never bills a recipient for a candidate that was given (§2.1, §6.2, §11.2)
10. bills the giver of a ceremonial offer, not the recipient, and ships a default only when nothing was chosen (§12)
11. verifies what it imports: a signed edge, an offer belonging to the household whose path it arrives on, and never over a settled offer (§14.2), and exports a shop's ledgers in full (§14.1)
12. records a mandate only with the signatures its change needs, and refuses an offer over the ceiling or on a lapsed mandate (§16)
13. enforces the person's thresholds where each is enforced, and names the one that refused (§16.3 to §16.6), applies no cooling window to a settlement whose application is the household's signature over a statement, and refuses to withdraw a set with no confirmation recorded, whether it reached its state through a collection or arrived by a move without one (§16.5, §14)
14. answers only for the surface it presents, and refuses the other with `not_this_role` (§13.1)
15. carries each merchant's own disclosure on the offer and on the approval surface, unaltered, **carries beside it each candidate's quantity and unit price, the offer's expiry, and the carriage from the delivery record where one exists**, carries each candidate's valence so that a line already resolved is not put to the household again (§10 step 3c), carries a product's block only where that product is and never in the standing text's place, and refuses a decision without a disclosure (§10a). **This condition binds the engine's role, and the surface a person signs from is the hub's**: a hub-only implementation is asked nothing here, which is a gap in §13.1's split rather than in this condition
16. charges a physical box's consumed lines only on the household's signature over the settlement statement, **with the carriage inside the bytes that signature covers**, leaves a disputed line off the charge, refuses to settle such a box with no delivery recorded, refuses a signature over a box that has already settled rather than answering it with the settlement that stands, and presents no further physical box **from that presenter** to a household while a statement stands unsigned (§6.5)
17. refuses a ceremonial offer in the physical binding (§12), renders on both the approval and the statement the carriage the hub holds, asking the hub for it where it does not hold the register itself (§13.1, §7.5b), and refuses a delivery update that changes a recorded carriage

18. refuses a key registered under a `key:` name the key does not hash to, refuses a mandate or an offer whose household or mandate identifier is not of the shape §13.2 gives it, and verifies a decided set, a settlement statement and a mandate version against the household's key rather than against one registered for a mandate (§13.2, §10.5, §16.1)
19. refuses an offer naming a mandate it does not hold for a household it holds one for, and names that refusal `mandate_unknown` (§16.2, §16.6)

**Conditions 18 and 19 were added on 2026-09-16**, 18 with question 55, when a name a signature is checked against stopped being a name and became the key, and 19 with question 56's first half, when a presenter naming a label the household never recorded was measured getting an offer with no ceiling and no cooling window. Conditions 16 and 17 were added on 2026-09-12: 16 with §6.5, the evening the reference was found to charge consumed lines on the collection's record alone, and 17 with the two defects two independent passes found beside it the same night. Conditions 9 to 11 were added on 2026-09-09, after an adversarial pass measured each of them open in the reference engine. Condition 12 was added on 2026-09-10 with §16, and 13 and 14 on 2026-09-11 with the thresholds and the roles. **Every condition on this list is one a suite asks about**, which is what keeps it from becoming a description of intent. **Condition 15 was added on 2026-09-12**, when three questions about where this system stands between a household and a merchant resolved into one answer: the seller composes what the seller must say, and the person's agent renders it.

### 13.1 Two roles, and what each is judged on

Added 2026-09-10. **An implementation may present the engine's surface, the hub's surface, or both**, and it is judged on the surface it presents.

| Role | Surface (§9) | Whose |
|---|---|---|
| **engine** | `/offers` and its actions except `delivery`, `/candidates/{id}/note`, `/presenters/{id}/export`, the presenter's own registration routes | the presenter's |
| **hub** | `/households/{id}` and its actions, `/_node/mandates`, `/_node/recoverers`, `/lineage/*`, and `delivery` on an offer | the person's |
| both | the registry (§17) is answered by whichever role a deployment puts it behind | neither's |

**One action lives under an offer's path and belongs to the hub.** `GET` and `POST /offers/{id}/delivery` are the household's surface by §7.5b: a carrier's code resolves to an address, so a merchant must not read one, and a hub holds deliveries without holding offers.

**`decisions` was here too until 2026-09-11, and the reason it left is worth keeping.** It was assigned to the hub because a decided set is the person's. It is, and clause 35 makes it so **by the signature**, which whoever answers the route cannot forge. What answering the route needs is the offer, and a hub does not have one: a hub presenting its role alone answered `decisions` and could only ever reply that it had never heard of the offer. **Authority travels in the signature, not in the route.** The correction came from running the two roles apart rather than from reading the design, which is the argument for §13.1 being something a probe can reach.

**An engine is told the name a member's device signs for**, which is the hub's own and not the engine's, because an engine verifies a decided set (§10.5) and cannot check an assertion without it. On a deployment presenting both roles it is the one name the process has. On a split one it is a value the operator gives the engine, and it is the third thing on this interface beside the mandate and the day's total. §14b lists it.

**An engine that does not hold the delivery asks the hub for it over `GET /offers/{id}/delivery`**, which this table already puts on the hub. Added 2026-09-12, and it is the fourth thing on this interface. The register is the hub's because a carrier's code resolves to an address (§7.5b, clause 49), and **the two screens that render the carriage are answered under an offer's path, which is the engine's**: the approval (§10a.5) and the settlement statement (§6.5). Until the engine asked, a split deployment rendered `carriage: null` on both while the hub held a delivery, and a screen with no carriage is either a merchant whose price includes it (法11条1号's own parenthesis) or an implementation that never looked. **A hub that cannot be reached is not a hub holding no delivery**, and an engine MUST refuse rather than render null: reading a transport failure as an absent record takes a statutory item off the screen the moment the network goes, which is the same direction the mandate rule refuses.

**An engine that does not hold the mandate asks the hub for it over these endpoints and not by reading its store.** What it asks for is a protection rather than data about a person: the ceilings, the co-signers needed for a loosening, the lapse and the length of the cooling window. Clause 52 makes the host replaceable and blind, and a boundary that a conformance probe cannot see is a boundary the specification cannot hold anyone to, which is the reason this is stated here rather than left to an implementation.

**A deployment that runs both roles in one process is conformant**, and it is what the reference does. What it may not do is answer for a surface it does not implement.

### 13.2 The state a hub holds, and how it gets it

Dividing routes is not dividing state, and for a day the reference did the first without the second: a hub presenting its role alone answered for the person's surface with nothing behind it. **An implementation MUST NOT present the hub role while answering the person's surface out of a presenter's store.**

The person's side holds three things, and two of them arrive from the engine.

| What the hub holds | How it gets it | Why it is the person's |
|---|---|---|
| the delivery register | written on the hub's own route (§7.5b) | a carrier's code resolves to an address, and no merchant may read one |
| the person's copy of an offer, **including what they declined** | `POST /households/{id}/offers`, sent by the engine when the set is decided | clause 8. What was declined is recorded in the person's node, across every merchant, and no merchant holds that |
| what settled for the person, as an amount and a date | `POST /households/{id}/settled`, sent by the engine as it settles | §16.3's sum is the household's union, and an engine computing it is a merchant computing a person's union, which clause 8 forbids absolutely (no party but the person holds the union) and clause 9 forbids the platform from inferring; clause 38, which this cell cited until 2026-09-11, is a consent rule and would read as though permission could unlock it |

**The copy of an offer is reported when the set is decided, not when it settles.** A copy that arrived only when something was bought would hold the purchases and lose the refusals, which is the half the person's record exists for.

**What settled carries an amount, a date and the offer it belongs to, and nothing about what was in it.** A copy that carried products and merchants would be a second vertical ledger on the person's side rather than the person's own.

**An engine MUST refuse rather than proceed when the hub cannot be reached**, whether it is asking for a mandate, asking for the day's total, or reporting either of the two above. Reading a transport failure as an absent mandate, an empty day, or a report that can be dropped would each fail open: the protections would disappear exactly when the network did.

**A hub MUST take the two reports only from its engine** (question 67, decided 2026-09-22). `POST /households/{id}/offers` and `POST /households/{id}/settled` write the person's own record and the day a daily ceiling is read against, so a hub that took them from any caller had no ceiling: anybody could fill a household's day, or zero it. The engine proves itself with a service credential the deployment gives both processes, sent as `Authorization: Bearer`; the hub compares it in constant time and refuses anything else with `401 unauthenticated_report` before reading the body. **A hub given no credential takes no report at all**, which is right where one process presents both roles: its engine writes the ledger in-process and nothing else may. The read, `GET /households/{id}/settled`, is unchanged. **What this does not do**: it authenticates the engine, not a household, so it closes the report routes and nothing else; the import is still unauthenticated (§14.2), which is why question 63's reason for not counting carried settlements stands. The reference reads the credential from `VALENCE_ENGINE_REPORT_TOKEN`, refuses one shorter than 32 characters, and refuses to start an engine pointed at a remote hub without one.

**What a party keeps is its own.** Nothing in this specification says how, and it says one thing about whether: **an implementation that loses what it holds when it restarts is not conformant for the routes that promise a record.** Clause 43 asks that a person's data be held in a form they can export at any time, and "at any time" is a claim about the day after the process stopped. The reference keeps its rows on disk when a deployment says where and in memory when it does not, and the second is a thing to run tests against rather than a thing to run.

**Keys are neither role's.** `/_identities` registers the public key of a presenter, a household or a recipient, and both roles verify signatures, so both hold them. **It was `/_presenter/identities` until 2026-09-11**, where the name said a presenter's key and the contents were everyone's, a person's included; the route moved rather than gaining an alias, because a name that lies is a thing to fix and not to keep working. Clause 2 puts the root of identity outside this system, which is why this is not a copy one party lends the other. The endpoint registry (§17) is the same and for the same reason (clause 1).

**A name a signature is checked against is the key.** Question 55, decided 2026-09-16.

A household's identifier is `key:` followed by the base64url SHA-256 of its public key in SubjectPublicKeyInfo DER form, which is 47 characters whatever the key's type. `/_identities` MUST refuse with `422 name_is_not_the_key` a registration whose name begins `key:` and whose key does not hash to it, whoever sends it. A name can therefore be claimed by nobody but the holder of the key, and first-come has nothing left to decide.

A mandate's identifier is its household's identifier, a full stop, and a label of one to 64 characters the household chooses from `A-Za-z0-9_-`. **The key a decided set, a settlement statement and a mandate version are checked against is that household's own**, so a mandate names no key of its own and an implementation MUST NOT look one up for it. An implementation MUST refuse with `422 name_is_not_the_key` a mandate whose `household` is not a `key:` name, a mandate whose `id` is not that household's identifier followed by a full stop and a label, and an offer whose `household` or `mandate` is not of those shapes. **A co-signer is named by the key it signs with too**, and an implementation MUST refuse a mandate, recorded or arriving, whose `co_signers` carries a name that is not a `key:` one. That was not part of the decision and was found by a refutation pass the same day, measured: a stranger registers `mum`, a household records its first version naming `mum`, which needs nobody else's signature, and every loosening after that is the stranger's to sign. Clause 47 rests on who the named people are, so the question reached one namespace further than it was asked about. **The shape has to be refused where an offer is created and not only where a mandate is recorded**, because a decided set is verified against whatever key the offer's mandate names, so an offer naming a mandate outside this shape is one a presenter can confirm for the household.

**Why not an authority.** Clause 2 puts the root of identity outside this system and says that nothing here issues one, so a host that handed out names would be issuing identities. Assigning a scarce name has only two other forms: first-come, which is what this closes, and a name that commits to a key, which is this.

**Why a hash rather than a name that carries the key.** §10.5's verifier reaches ed25519, ECDSA on P-256 and P-384, and RSA. A `did:key` carrying an RSA key is about 380 characters in every path and every export, and one carrying the curves alone silently excludes the RS256 authenticators some platforms issue. **What the hash costs is that `/_identities` goes on carrying key material** rather than becoming attestation alone: the name says which key it is, and the key is still handed over once. A host may accept that key from anybody, because the name proves it.

**What this does not close, stated plainly.** The import authenticates nobody (§14.2), so a mandate row can still be planted under a household's identifier and §14.2 keeps the row the host already holds: that is question 56, and this does not reach it. A merchant's, a presenter's and a lineage edge's giver's name stay first-come under §5.2's limit (a ceremonial offer's giver is a key since question 58, §12), **and a giver is a household on some host, so a forged edge from a squatted giver name shrinks another household's exploration floor** (§5.1, §7.1); the refusal above applies to a `key:` name whoever registers it, so those may take the shape and nothing here requires them to. **A name that is a key cannot be rotated**, so a member who replaces their key is a new household on this rail, and clause 53's recovery is about the ledger's envelope key rather than about this one. And **a household's protections are readable by anyone who holds its identifier**, which every merchant does. This section recommended an unguessable mandate label as the defence, and a refutation pass on 2026-09-16 showed the recommendation was already worth nothing: `GET /households/{id}/export` lists every mandate a household has, co-signers included, to whoever asks, and §16.2's `?household=` answers whether it has any. **A high-entropy label is still the better choice** and it is no longer offered as a defence; what closes the read is question 41's authenticated one.

**The defence before this was unguessability, and what the protocol publishes defeated it.** The reference hub derived both names from the credential id. An offer carries `household` and `mandate`, and `valence-merchant/1` (§14.1) hands every offer to the merchant that made it, so the two names reach every merchant the household buys from. A merchant that did not want to lose a household could register those names at the next host before the household arrived, and clause 52's promise was then broken by a stranger. Measured on 2026-09-16, on the engine: a squatted household name records that household's mandate with its ceilings and its co-signers, a squatted mandate identifier decides that household's set, and the household is refused its own key with `409 identity_exists` with no route that removes one.

**A route this deployment does not present MUST be refused with `404` and the reason `not_this_role`.** The status is a 404 because from the caller's side the route is not on this party. The name is required because the status alone says two different things: an implementation answers 404 for a household it has never heard of, and the same 404 for a surface it does not present. **A caller that cannot tell them apart retries against the party that will never answer**, and a conformance probe cannot tell an empty implementation from an absent role. This is §16.6's discipline in another place: a refusal names itself.

**An engine that does not hold the mandate asks the hub for it over `GET /_node/mandates/{id}`**, and MUST NOT treat a hub it could not reach as a hub that holds no mandate. An unknown mandate is left alone (§16.2), and reading a transport failure as an unknown mandate would drop every protection the moment the network did.

Tests are in the [Ataraxia](https://github.com/atarasy/ataraxia) repository. Passing them is what entitles an implementation to the mark.

----

## 14. Moving a node

A household moves its node by exporting it from one host and importing it at another (clauses 43, 52). The export carries the household's offers, settlements, notes, receipts, the lineage edges it is an endpoint of, and the register of what has confirmed each offer.

**It also carries what the route found in each physical box**, as `collections`, one row per offer that has one: what came back, what was used, what was missing with its notes, and when. The format's version is `valence-node/8` since 2026-09-20, when `decided_protections` was named below (§16.5, the third refutation pass over question 68); it was `valence-node/7` from 2026-09-19, when `payments` and `gifts_in_flight` were named below (question 61); it was `valence-node/6` from 2026-09-15, when `confirmations` was named below (question 50), and `valence-node/5` from 2026-09-14, when `missing` and `missing_notes` joined the row (question 46), and was `valence-node/4` from 2026-09-12, because a host that does not know a field would drop it and the member would arrive apparently intact. **The field exists because a refutation pass asked what a move does to §6.5's block**, and the answer was that it lifted: the offers moved with their `consumed` valences, the rows saying a collection had happened did not, and the receiving host presented the next box freely while the sending host held a block over a household that had left. **The merchant's export carried those rows all along** (§14.1), so the shop kept what the person lost, which is the direction clause 43 exists against. **It also carries what each decided set was decided under**, as `decided_protections`, one entry per offer that has a record: the window, the daily ceiling where the set may owe something, and which of those came from an earlier reading (§16.5). §16.5 makes recording them a MUST at the decision and reading the recorded ones a MUST at settlement and at withdrawal, and nothing carried them, so **a household lost both by exercising clause 43**. At the receiving host its mandates arrive as claims (question 56), so the live reads answer null, and with no record either the set had neither a window nor a fixed ceiling. That is the shape of question 50's `confirmations`, a register that lived only in what a host remembered and was dropped on the way. **No money moves on it today**: question 57 leaves a set whose money has not finished at the host that holds its reserve, so a decided set that arrives has settled, and what is carried is the household's own record of what it was held to rather than a live protection. An import MUST refuse `422 unscoped_protections` a record naming an offer the body does not carry, for question 52's reason, and MUST NOT replace one the host holds.

**An import MUST NOT replace a row the receiving host already holds**, for §14.2's reason: an import adds what the host does not have, and a host that overwrote its own record of a collection would let whoever composed the export decide what a box came back with.

**It also carries what has already confirmed each offer**, as `confirmations`, a map from an offer's id to the opaque tokens §10.5 records for it. Question 50, decided 2026-09-15. §10.5's rule that a confirmation is used once lives in what a host remembers, so a move that dropped the register would let a set taken back on the receiving host be decided again with the confirmation captured on the sending one. **A `valence-node/6` or later export MUST carry the field, and an import MUST read an offer the field does not name, in any version, as one with no confirmation recorded**, which §16.5 then refuses to withdraw. The reference engine carried the field from 2026-09-11, before `/4`, without this section naming it, so a host built from the text would drop it; that is the failure the version rule below names, and it is why the version moved. **What this does not close**: a set withdrawn on the sending host and moved without the register can still be decided again on the receiving host with the old confirmation, and the reference authenticates nobody at the import (§13.2), so whoever composes the body can leave the register out. The register narrows the replay to a move that drops it; it does not end it.

**It also carries the keys its edges are verified with**, as `keys`, a map from a key's name to its public key, for every end of a carried edge whose name is the hash of its key (§13.2). Decided 2026-09-23 with §14.3: an import verifies every edge with the giver's key (§14.2), and a giver that has left the sending host has no key at the receiving one, so without this a household that received a gift from a departed giver could not move the edge. The format was `valence-node/11` from then until the records of §6.6a joined it. **A name that is not the hash of its key is never carried**, because it would be a key the receiving host is asked to trust; such a key is one the receiving host must already hold, as before.

**It also carries what became of each refund correction**, as `correction_returns`, a map from an offer's id to its §6.6a records in the order they arrived. Decided 2026-09-23: without it a move would arrive showing a refund the household never received as though it had. The format was `valence-node/12` from then until D-1 joined it, and an import still reads `valence-node/10` and `/11`, whose corrections arrive with no record that a refund came back.

**A carried candidate and settlement line may carry a display `name` and `variant`**, D-1, decided 2026-09-23. Both are optional and absent on every archive before this one: a `/12` export carries neither key on any candidate or line, which is exactly the shape an entry with no catalogue name already has, so nothing is lost by reading it and nothing here invents a display name the sending host never held. The format is `valence-node/13` since then. Where present, an import applies the same text and length rule the catalogue enforces at publication (§3, "Catalogue publication signature revision 3"): well-formed nonempty text, at most 120 code points for `name` and 60 for `variant`. A moved candidate is not re-verified against a catalogue signature, so this is the shape check that stands in for one.

**A household reads its own export through a hub with `POST /households/{id}/export`**, signed as a deletion is, over `["valence.export.1", household, <relying party>, at]`. Decided 2026-09-23, when the reference web hub needed to offer the export before deletion: the export carries the household's notes (clause 27), permissions and recovery log, which no read a hub carries today does, so a hub that carried the unsigned `GET` would hand them to anyone who knew the identifier, and merchants do. The unsigned `GET` stays for a caller that is the household's own hub in the same process.

**Two fields are one word apart and mean different things.** `recoveries` is clause 53's account-recovery log, which says who recovered a locked-out node and when. `collections` is §11's record of a physical box coming back. The first was in the export before the second and the names are kept as they are, because renaming a field in a moved format costs more than a sentence here.

**It also carries what the household paid as a giver**, as `payments`, and the gifts it pays for whose money has not finished moving on the host it is leaving, as `gifts_in_flight` (question 61, decided 2026-09-19). A settlement lives with the recipient's offer (§12), so until this question a giver that moved took no record of what it paid, and its move named nothing left behind while its reserve was held at the old host: measured by the fifth refutation pass over question 57, the giver's move answered `left_behind: []`, the gift then settled at the old host charging the giver, and the giver's export at the new host had no settlement before or after. **A payment carries the offer, the presenter, the moment, the amount charged and the receipt, and MUST NOT carry the lines**, which name what the recipient chose and which clause 24 keeps from the giver. **A host lists as a giver's payments only the settlements it made itself**, beside the payments the giver brought: a recipient's import carries its settled gifts with their settlements, and listing those put a payment of any amount into the record of a giver that had posted nothing, measured by the third refutation pass over question 64 at 999,999. An import MUST add the payments it does not hold and MUST name every id in `gifts_in_flight` in its `left_behind` (§14.2); nothing is written for them. **What this does not do** is authenticate the rows: an import authenticates nobody (§13.2), so a payment row is a record the household brought and not proof of a charge, and it counts towards no ceiling (question 63).

### 14.1 A shop leaves with its ledgers

Clauses 5 and 43 say a merchant can leave a platform with its data and that a shop's product ledger and customer ledger are the shop's, exportable in full, in a standard format, at any time. `GET /presenters/{id}/export` is that format:

```
merchant export
  format         "valence-merchant/1"
  presenter
  exported_at
  configs[]      every catalogue version this presenter registered
  offers[]       every offer it made, whatever the state
  settlements[]  how each settled
  notes[]        only the lines households chose to share with the merchant (clause 27)
  recoveries[]   the recovery rows of its own physical offers
```

It carries nothing of another presenter's, and nothing of a household's beyond what this presenter already holds, which is its own vertical view (clause 8). There is no import beside it: where a shop goes with its ledgers is the receiving platform's business, and what this specification owes the shop is that leaving is possible and complete. Added 2026-09-09; until then two clauses promised an export that no route provided.

**When the format's version moves.** Decided 2026-09-15, when question 46 added `missing` and `missing_notes` to the recovery rows here without a new version. A format version MUST change when a field is removed, renamed or given a different meaning, and when a field is added to a format something imports, because an importer that does not know the field drops it and the data arrives apparently intact; that is why `valence-node/5` moved (§14). A field added to a format nothing imports does not move it, because the only reader is whoever the shop hands the file to, and a new version would tell that reader nothing a new field does not. So this export stays `valence-merchant/1` with the missing notes in it. **The day an import of this format is specified, the rule's second half applies to it** and the version moves with the next field added.

### 14.2 What an import verifies

An import is an arrival from outside, not a restore of the host's own backup, so it verifies what it is handed:

- **Every edge is verified as if it had arrived at `POST /lineage`** (§7.1): the giver's key is attested and the signature covers the edge. An import that trusts an edge is a route around clause 22, and an edge is what makes a product no longer novel to a household (§5.1), so an unverified edge is also a way to shrink somebody else's exploration floor.
- **Every key the import carries names itself.** An entry whose name is not the hash of the key it arrives with is refused (`422 name_is_not_the_key`) and the whole import with it. A carried key is used to verify the edges before anything is written and registered with them afterwards; a key this host already holds is left as it is.
- **Every edge touches the household whose path it arrives on**, as `from` or as `to`. Another household's edges are not this node's to carry.
- **Every offer belongs to that household.** An import scoped only by the path writes other households' offers under it.
- **Every confirmation names an offer the import carries.** Question 50, decided 2026-09-15. A register entry for an offer the body does not carry would add a token to one this host already holds, which unlocks the withdrawal §16.5 refuses and lets a captured signature decide the set again. Measured by a refutation pass the same day, which put a token on a held offer with a body carrying nothing else. A register that is not a map from offer ids to lists of tokens is refused with `400`, because an entry quietly skipped leaves its offer standing as a set moved without one.
- **Every other row belongs to the household on the path or to an offer the import carries.** Question 52, decided 2026-09-15. A settlement, a collection and a delivery name a carried offer, a note names a carried candidate, and a mandate and a recovery record name the household. Only offers and edges were bound before, and a refutation pass measured an import posted under one household replacing another household's mandate, raising its ceiling, emptying its co-signers and removing its cooling window, which is a way around clause 47 that needs no signature.
- **An edge or a mandate this host already holds is never replaced, and the same row arriving again is not a refusal.** An edge's signed bytes carry no id, so without this an import under one household could sign an edge of its own under another household's edge's id and erase it; the same edge arrives twice whenever both of its households move. A mandate is not replaced because loosening one needs its co-signers (§16.1) and an import carries no signatures; the same mandate arrives again when a hub recorded it before the node moved. **A different edge under a held id is written under an id the receiving host derives from the edge**, rather than refused, because refusing let one household squat an id and block another household's move. **A mandate this host holds is left as it is, and the arriving row is refused nothing**: a move carries no signatures, and keeping the tighter of the two froze a household out, because a ceiling of nothing, a lapse in the past and a co-signer whose key nobody holds are all tightenings and undoing them is a loosening that needs that key (§16.1). Refusing instead would let a mandate that arrived first block the household's move. The cost is that a tightening made on another host does not travel, and the household records it here with the signatures §16.1 asks for. A body naming one mandate twice is refused, because the second row decided what the first one did. **A mandate does not change hands**: an id this host holds for another household is refused with `409`, as an offer it holds is, and the numbers a mandate carries are whole and in range, as they are when one is recorded here (§16.1). **What that refusal cost** was that a mandate id was the client's to choose and there is no route that removes one, so a row filed first under a household that does not own it blocked that household's move to this host. Question 55, decided 2026-09-16: a mandate identifier now begins with its household's, which is that household's key, so only that household can compose one and the refusal has nothing left to catch. **Question 56, decided 2026-09-18: a mandate that arrives by a move is a claim, and does nothing until the household signs it at the host it arrived at.** This route authenticates nobody, so a mandate row can be planted under a household's own identifier; measured the day it was decided, a stranger's import placed a second mandate under a household's own identifier with a ceiling of 9,999,999 and no cooling window, beside that household's real one at a ceiling of 0 and a day's cooling, and a presenter naming the planted label got the loose one. **An implementation MUST write an arriving mandate as a claim**, and **a claim MUST have no effect**: it is not a mandate the host holds, `GET /_node/mandates/{id}` does not answer for it, it does not make §16.2's `has` true, and no ceiling, cooling window or lapse of its applies to anything.

**A household that has moved and not yet signed has set no protection here**, which is what §16.2 already says of every household before its first mandate, and the protections apply again when the person signs. **The first build of this decision said the opposite and it was wrong.** A claim counted among the mandates a household held, so that a move would fail closed, and a refutation pass measured what that bought: **one unsigned POST froze any household on the host**, one that held no mandate and had never moved included, because every offer naming any label was then refused. It stranded settlements already decided, the goods kept and the merchant unpaid, and nothing removed a claim. **A protection that anybody can switch on for anybody is not a protection**, and failing closed is the right direction only where the thing that closes it is the person's.

**A claim is an offer to sign and never a constraint.** An implementation MUST record a claim as a mandate when what is submitted is the claim itself, byte for byte, at the version the claim carries, which is what lets a mandate that was at version 3 where it came from become a mandate here. Anything else submitted under that identifier is an ordinary record, judged against what this host holds and not against the claim, and it clears the claim. **Neither half is optional.** Taking the claim's version without its terms lets a household record its own terms at that version and drop the co-signers it named where the mandate came from, which is clause 47 escaped by relocation; binding the claim's terms lets a planted row naming a co-signer nobody holds freeze that identifier for ever, which is the defect question 56's first attempt was refused for. **Clause 47's asymmetry is per host**: a signature is not retained (§16.1), so a host can hold a person to the co-signers they named only where they named them.

**An implementation MUST NOT keep a claim that has already lapsed**, because `record` refuses a lapsed mandate and the row could then never become one. **The export carries claims beside the signed rows and does not mark them apart**: an offer that moved with its mandate needs that mandate in the next export or the archive is invalid, and nothing downstream could verify the difference in any case, since every mandate row arrives at the next host as a claim whichever it was at the last.

**Question 57, decided 2026-09-18 and rebuilt 2026-09-19: money moves at the host that holds its reserve.** An implementation MUST leave behind an offer whose money has not finished moving, which is one at `drafted`, `presented` or `decided`, an `expired` offer with a line that still owes a settlement, or an `expired` physical box whose collection has not happened, together with every row of the body that names it, and MUST answer with the identifiers it left behind; it MUST NOT refuse the move for them. It MUST refuse a candidate that arrives with no verdict. Measured on the reference, an offer arriving at `presented` was taken with a `201` and **no reservation on the receiving ledger**; §6.4 makes the reserve the upper bound of what an offer may settle at, so such an offer's upper bound was one that ledger had never seen, and what stopped it charging was the ledger refusing `no_reservation`, which another adapter may not.

**The first build refused the offer, and a third refutation pass measured that it refused the whole move**: one presented offer stopped it, so a household with a weekly box could not move at all, and the reason given reached every decided offer not yet settled. The worst case was a box awaiting its statement, which moved, had its statement refused `no_reservation` at the new host, and left that presenter's next box refused there for good. **The cost of the rebuild is that §6.5's block is per host**: a presenter can deliver at the new host while an unsigned statement waits at the old one. This reverses the decision of 2026-09-12 that the block travels with the box, which was right that a move had lifted it and wrong about where a statement can be signed. A candidate arriving with no verdict is refused because `decide` reads a valence that is not `offered` as one already decided. **What this does not yet do is carry what was left behind once it settles**: a second move from the same host is refused `409` on the offers the first move already carried, so a household that moves with a box in flight never gets that box's record at the host it moved to. That is question 59.

**An offer that travelled settles only at the host it was presented at, and that includes a settlement of nothing.** An implementation MUST refuse `409 no_reservation` to settle an offer its ledger holds no reserve for. A fifth refutation pass settled an expired offer with every line returned at 0 on both hosts after a move, and one offer then had two settlements with two receipts. **Three costs of settling where the reserve is were measured by the same pass and are not closed here.** The daily ceiling of §16.3 counts per host, so a household that moves in the middle of a day can settle past it across the two hosts, and a ceiling tightened at the new host does not reach a set left behind at the old one. §5's floor is computed at the new host without the offers left behind, so a product already shown at the old host counts as never offered. The third, that a set decided with every line returned stayed behind until its presenter settled it at 0, was closed by question 62 (§6.4) for every set but a physical box nobody has collected, which still waits for its collection. **The first two were accepted as costs** (question 63, decided 2026-09-19): counting the settlements a move carries towards the new host's day would let anybody who can post an import fill a household's ceiling with settlements that never happened, because the import authenticates nobody, and a household that wants the old host's sets held to a tighter ceiling tightens its mandate there as well.

**An implementation MUST NOT offer a claim that has lapsed, and MUST let a live one take its place.** `record` refuses a lapsed mandate, so a claim that dies where it stands is one nobody can act on and one that holds an identifier against the household. The first build refused only a row that arrived dead and left the row that died later, which is every claim eventually: measured on the reference member service, whose acceptance writes a claim with a week's fuse, a household that did not sign within the week could never sign and no route removed the row. **No attacker was needed for that one, only a week.**

**A mandate with no signed history here starts at version 1 unless what is submitted is the claim itself.** For a day this section let the household state the version wherever a claim was held, and a third refutation pass measured what that reopened: a raw signature is not bound to a host, so any looser version the household had ever signed could be recorded at a host it moved to, over its own tighter claim. **This rule does not close replay and is not written to.** A fourth refutation pass measured three ways through it, none of them new to question 56: a claim planted with the terms of a looser version the household once signed lets that signature record as the claim itself; restarting at version 1 lets the versions the household signed elsewhere follow in order, since a version number is per host; and the reference hub writes version 1 after every move, because it reads the claim's 404 as nothing. A co-signer does not stop any of them, because whoever relays a submission holds the co-signer's signature too. **What closes replay is binding the signature to a host, which is question 58**; until then a household's signed history can be replayed at any host that holds none of it. **An implementation MUST NOT keep a claim at a version no household reaches**, because signing it would leave no room to follow and freeze the mandate, and **a version MUST have room to be followed**: a version at or above 2^53 does not increase when one is added to it, so the version stops rising and an old signature replays onto a new record, which is the one thing §16.1 puts the version in the bytes to prevent.

**A household whose only key is an authenticator's own credential cannot sign at another host, and its mandates therefore do not move.** An assertion names the relying party it was made for (§10.5), `record` checks that against the host doing the verifying, and §13.2 makes the identifier the name of the key, so enrolling a new credential at the destination produces a different household rather than a way to sign. **A household that intends to move holds a key it can sign with anywhere**, which is what the reference hub does by carrying that key inside the passkey's user handle rather than using the passkey itself. Named by a refutation pass on 2026-09-18, which measured it as the shape the reference member service runs: such a household arrives with its out-of-network ceiling, its daily ceiling and its cooling window off together, and no act of its own turns them on. **This is a property of that deployment's key and not of this route**, and it is written here because it is invisible from either end.

**Carrying the signatures instead was refused twice over**: §16.1 requires that a signature is verified at submission and not retained, and an assertion names the host it was made for, so a member who holds a passkey and nothing else, which is every member who joined through a hub, could move no mandate at all.

**The same edge is the same edge wherever this host filed it**, so a copy re-keyed on one host and the original on another are one edge and are not both written, which is what keeps a squatted id from forking a gift's lineage; two separate gifts that sign the same bytes are not one edge, so only the id an edge arrives under and the ids derived from it are looked at. **An imported edge's `attested` is this host's to decide**, from whether the giver's key is root-endorsed here, as it is on arrival (§7.1), and its fields are strings with one of the four kinds, because a kind of `["gift"]` encodes to the bytes a gift does and verifies. **A body naming one row twice is refused** (`400`): a revoked permission beside a live copy of itself reads as revoked and goes on granting. **A grant that arrives by a move meets what a grant made here meets** (clause 9, clause 38), its scope included: a grant whose scope names nothing is refused, because the reference then raised on every later read of that household's permissions and no revocation could remove the row. Which mandate an offer reads is bound to its household by §16 (question 54). **What that does not bind** is which of a household's mandates an offer names: a household may record a second mandate under a new id with its own signature alone, and a presenter that names the looser one leaves the co-signers of the other out. **A move no longer brings one unsigned**, which was the half of question 56 that closed on 2026-09-18. **Receipts, the recovery log, permissions and queries are added to**, by `ref` or `id`, and never replaced, so a second import cannot erase what the host recorded.
- **An offer this host already holds is never changed.** An import adds what the host does not have, and a move lands on a host that has none of it, so nothing about a move is touched by this. What it refuses is the other thing the route can do. **Measured 2026-09-11**: a node handed to a host said an offer was `decided` and every candidate `kept`, with no signature anywhere in it; an offer sitting at `presented` became that, and settling it charged for goods nobody had agreed to. Clause 35 makes a confirmation the person's signature and §10.5 refuses a decided set without one, and this route walked past both. It was the settled case alone before, which §2.1 already required. **An offer this host holds exactly as it arrives has been carried already, and is not a refusal.** Question 59, decided 2026-09-19. A move leaves behind what has not finished moving money (question 57), so once that settles the natural next step is to move again from the same host, and that body carries every offer the first move brought; refusing them refused the move, and the record of the box left behind never reached the host the household lives at. **An offer that differs in anything is still refused with `409`.** **So is every row the body carries for an offer already carried** (a settlement, a collection, a note, a confirmation token) **unless this host holds that row as it arrives**, because an import authenticates nobody and repeating an offer must not be a way to put a settlement on a withdrawn set, a note in the household's hand or a token beside a held one. A delivery is the exception: its status moves as the parcel does, so only its carriage and code are compared, and the host keeps its own row. Nothing of an offer already carried is written again. The cost is that a row the sending host changed after the first move, a note added there to a carried candidate for one, refuses the second move until it is put right.

**Refusing the whole import means that a refused import writes nothing**, so an implementation decides every refusal above for the whole body before it writes a row, and a move refused for one row can be retried once that row is put right. A row that is not the shape an export gives it, or whose key is not a string, is refused with `400` in the same pass, because a store that keeps a disk fails such a row only after it has been written to memory; a key that is not well-formed Unicode is refused for the same reason, since it binds and does not read back as itself. **An accepted import stands whole or not at all.** Question 53, decided 2026-09-16. What can still fail after every refusal is decided is the store: a locked database, a full disk, a process stopped between two rows. An implementation MUST write an accepted import so that such a failure leaves none of it, in what it serves and in what it keeps, and so that the same move can then be retried; the reference writes it inside one database transaction and puts back in memory what the transaction rolled back. Question 51, decided 2026-09-15: the reference wrote row by row until then and stopped at the first refusal, so a move refused at an edge kept the offers written before it, lost the collections and mandates after it, and could not be retried because those offers were now held. An edge whose giver's key the receiving host has not attested was enough, so a move could fail that way with nobody at fault. An implementation MUST refuse the whole import with `422` when any of these fails, `409` for an offer it already holds that differs from the one arriving, and MUST refuse an export whose `format` it does not recognise with `400`. An implementation MAY read `valence-node/4`, whose collections carry no `missing` and no `missing_notes`, as a collection that recorded nothing missing, and MAY read `valence-node/5`; either may carry no `confirmations`, and §14 says how an offer it does not name is read. Added on 2026-09-09: the reference engine's import verified none of it, and an adversarial pass planted a forged edge that made a product unofferable to a household that had never seen it.

**What an import does not do is verify a decision, and it cannot.** A confirmation is a signature over the canonical bytes or an assertion whose challenge is their hash (§10.5), and an assertion names the host it was made for, so a host cannot check one made at another: the check would have to accept any name, which is worth nothing, or rest on a list of legitimate hub names, which is an authority this specification does not have. **So a move is a claim by the sending host rather than a proof**, and clause 52's promise is that a person can leave with what they hold, not that a receiving host can prove how it came about. Deciding this on 2026-09-11 is what left the rule above as the whole of the answer: who may call this route is the host's business (§13.2), and the reference authenticates nobody, which is why the route was reachable by anyone at all.

### 14.3 A household leaves a host

**Decided by the founder on 2026-09-22.** A hub that lets a person create an account lets them delete it (Apple App Review Guideline 5.1.1(v); vault `77`, `78`). Leaving is not moving: nothing is imported anywhere, and what the household wants kept it takes with an export first (§14, clause 43). The export is the ordinary one and carries no mark that it was taken to leave, because a mark would move the format's version and tell the reader nothing the export does not.

**The engine's route is `GET` and `POST /households/{id}/leave`**: the first answers `{household, blockers}`, the second deletes or refuses `409 leave_blocked` with them. **The `POST` carries the household's own signature or assertion over `["valence.leave.1", household, <relying party>, at]`**, with `at` the moment it asked, verified against its registered key, and answers `422 unsigned`, `422 stale_request` (more than five minutes from the host's clock) or `422 bad_signature` otherwise. The host applies this shape to the original enrolment. After re-enrolment, the GET response includes an opaque `generation` for that enrolment. A returning household MUST sign `["valence.leave.2", household, <relying party>, at, generation]` for deletion or `["valence.export.2", household, <relying party>, at, generation]` for export. The host MUST verify against the current generation and MUST NOT accept a version 1 request for a returning household. The routes that only read authenticate nobody, as the export beside them does; a deletion cannot, because a hub that carries the engine's routes would otherwise delete any household anyone named. A hub that holds the member's signature itself, as the reference member API does, calls the implementation rather than this route.

**Deletion is a member operation signed like any other.** An implementation MUST require the household's signature under a user-verified assertion over a request naming the household and this host (§10.5), and MUST NOT delete on a session alone, because a session is what a stolen device carries. A hub SHOULD offer the full export (§14) before it asks for the signature.

**An implementation MUST refuse to delete while anything is in progress**, and MUST name each thing it refused for, so that the person can finish it:

- an offer of the household's at `drafted`, `presented` or `decided`, an `expired` offer with a line that still owes a settlement, or an `expired` physical box whose collection has not happened (the same set §14 leaves behind on a move);
- a settlement statement awaiting the household's signature (§6.5), a reservation held on its ledger, or a gift it pays for whose money has not finished moving (§12);
- a pending mandate change or recovery request it started (a permission request is a merchant's to start, and is deleted with the rest rather than counted: counting it let any merchant keep a household from ever leaving, measured by a refutation pass on 2026-09-22);
- **a role it holds for another household**: a co-signer on another household's mandate (§16.1) or a recoverer of another household (clause 53). Deleting a co-signer would leave that mandate impossible to loosen, which clause 47 does not allow to happen by one party's act; stepping down is a loosening the leaving household can sign before it goes.

**What is deleted.** Everything this host holds that is the household's alone: its principals, credentials, passkeys, sessions, mandates and claims, the permission ledger and its queries, its private records, its recovery configuration, and its operations and reviews. And the host's copies of what it shares with merchants: its offers, settlements, corrections and the records of what became of its refunds (§6.6a), receipts, notes, collections, deliveries and carriage quotes. A merchant keeps its own copy through `valence-merchant/1` (§14.1), and the duty to keep a record of a sale is the seller's, not the host's.

**What another household holds is not the leaving household's to delete.** A gift the household gave or received stays in the other household's records unchanged, with its lineage edge, because the other household's receipt and its exploration floor (§5.1) rest on them, and changing the signed bytes would break the signature §14.2 verifies when that household moves. A hub MUST display the departed party as a member who has left, not by any identifier. **The departed household's public key is retained exactly as long as a remaining household's edge or gift needs it to verify**, and removed with the last such row; a public key without the credentials, sessions and mandates deleted beside it identifies no one to this host. **A shared row is kept for the party still here, so when that party leaves too, its departure deletes the row** and, with it, the last reason to keep the first party's key; a row both parties have left is nobody's record.

**Afterwards.** A presenter route naming a deleted offer answers `404 not_found`, the same as an offer that never existed, so a merchant learns nothing about a household from asking; a correction for one (§6.6), or a record that its refund came back (§6.6a), is refused the same way and is the merchant's to handle outside the protocol. An implementation MUST keep, for its own audit, the fact that a household identifier was deleted and when, and nothing else about it, for seven years: the period a seller keeps the records of a sale (法人税法施行規則 59条), so that a question about one of the household's purchases can still be answered with when the household left. The same passkey enrolling again later creates a household again with nothing of the old one's history, because none remains.

**What the first refutation pass changed, on 2026-09-22.** Each of these was measured on the running code.

- **The same key coming back is the same household.** An identifier is the name of a key, so a passkey that enrols again after leaving returns under its old identifier, and an implementation MUST record the return beside the departure rather than leave the household counted as gone. A departure row read as gone swept a returned household's key when someone else left. A returned household sees the gifts kept for the other party, because they name it; that is the cost of the rule above and is accepted.
- **A note is the writer's (§7.6b) even on a row kept for another household**, so the leaving household's lines go from it.
- **A presenter MUST NOT write an offer to a household the host holds no member for**, and answers `404 household_unavailable` alike for one that never enrolled and one that left. A merchant knows a departed household's identifier from its own export, and an offer written to it would return as history if the key enrolled again.
- **A mandate MUST NOT name a departed household as a co-signer** (`422 co_signer_departed`): it can sign nothing, so the mandate could never be loosened.
- **A deletion refused after the signature was verified spends the review.** Refusing by rolling everything back left the review in place, so the same assertion deleted the account later, once the blocker cleared.
- **The audit row goes after seven years once no remaining row names the household**, and a row still named stays, because it is what tells a later departure that the other party has left. A deletion looks only at the parties of the rows it deleted, not at every departure the host has had.

**Closed on 2026-09-23**: a remaining household's move verified a departed giver's edge at a receiving host that did not hold the key. The export now carries the keys its edges need (§14, `valence-node/11`), which is also why the departed household's key is retained here while a remaining row names it.

**An open dispute does not hold the shared copies back.** A dispute is between the household, the merchant and the provider, and the merchant answers it from its own copy; the host does not see the dispute and could not tell when such a hold ended.

----

## 14b. Deployment parameters

Added 2026-09-10, because there was no list. Eight values are the deployment's rather than this specification's, and until they were gathered a reader could not count them or tell which had a default. **A parameter with no recommended figure is a deliberate absence**: a number written here once becomes a standard by being quoted, and the ones below are properties of an operation rather than of the protocol.

| Parameter | Where | Default | Why the specification names no figure |
|---|---|---|---|
| exploration rate | §5 | **none. An implementation without one MUST refuse to start** | A rate is a judgement about how much of an offer is given to what the household has not seen. Written here, it stops being the deployment's judgement |
| recovery grace | §11 | **none, as above** | The days after a recovery deadline before goods are `lost` depend on the route and the goods |
| reminder limit | §10.4 | 1, and configurable **downward only** | Clause 33 caps it at one. A deployment may send none |
| the registry's reach | §16.2 | every merchant is in the network | Which merchants the registry lists is what "in the network" means. A deployment without a registry binds the ceiling to nothing, which is the honest reading rather than a silent one |
| the day boundary | §16.3 | **UTC midnight, declared rather than assumed** | A household's day needs a time zone. Choosing one here would make when a person's day starts this specification's business. A deployment MUST apply the same boundary to every household it holds |
| the bindings run | §2 | both | A deployment may run the digital binding alone, and §11's probes then have nothing to reach |
| the relying party | §10.5 | **none. An implementation without one MUST refuse to start** | The name a member's device signs for is the hub's own hostname, a fact about where a deployment is served rather than a figure this specification could supply. Without it an engine cannot tell whom an assertion was made for, and §10.5 requires it to accept assertions, so there is no conforming deployment that does not need one. Added 2026-09-11 |
| currency | §14 | **none. A host MUST declare exactly one** | The ISO 4217 code every integer amount on this host is denominated in. A deployment's fact rather than the protocol's: the hub displays it beside an amount, and nothing in the engine reads it, since the engine holds and compares integers whatever unit they are in. A figure written here would fix Stage 0's JPY into the specification. D-3, decided 2026-09-23 |

**Four of the eight have no default at all**, and that is the pattern worth seeing: where the value is a judgement about a person's experience, or a fact only the deployment knows, the specification refuses to supply one and an implementation that starts without it is not conformant. Where the value is a limit the constitution already fixes, or something a deployment can be assumed to do, a default is safe. **The count is of the rows that say none**, and it read "three of the six" until 2026-09-11 while the table held two such rows and a third that has a default and stops no start. Count the rows before quoting the sentence. Currency is the fourth: unlike the other three, it does not gate an engine's start (nothing in the engine reads it), but a host that never declares one leaves its hub with no unit to show beside a figure.

----

## 15. Open

- Binding an AP2 mandate to direct-debit rails. The specification is written for card authorisation; no equivalent exists for account transfer, and one is needed.
- Multi-hop lineage attribution, where a product passes through several households before a purchase. The settlement side is out of scope here.
- Whether the feed extension should be proposed to the ACP community or remain a private extension.
- Default values for the exploration rate, the recovery deadline and the loss threshold. All are currently deployment parameters with no recommended figure, and §14b now lists every parameter of that kind in one place, with which of them have a default and why.
- **Whether a conforming implementation owes an authenticated read.** The engine authenticates nobody, so a party that obtains an offer id reads everything under it, and §7.2's promise about what a giver may see holds in the shape of every response and not against a determined asker. Deferred 2026-09-13 rather than decided against: it reaches every route here, and it is what proving clause 53 of the constitution needs, so the moment to do it is when a host is first certified. Opened 2026-09-12 as question 41 of the concept documents.
- **Whether a confirmation should be bound to a moment.** The canonical form of §10.5 names an offer and a set and nothing else, which is what let a withdrawn set be put back by resending the bytes. That is closed by refusing a confirmation twice, and the closure is narrower than the problem: it is the implementation remembering rather than the signature saying. A nonce issued with the offer, or the offer's own version, inside the signed bytes would say it. Both change what every implementation signs, so neither is decided here. Opened 2026-09-11.
- **How a hub learns that an offer was presented.** §13.2 sends the person's side a copy when a set is decided, and nothing at all when it is presented, so a hub has no way to know that its member has something waiting except to ask each presenter it knows for that household's offers (§9). That is what the reference hub does. It works because the registry names the presenters; it does not work for a presenter the person has never dealt with. Opened 2026-09-11.

----

## 16. Mandates

A mandate is the person's standing protections, and clauses 46, 47 and 58 are about what may change in it and who has to sign. Until 2026-09-09 it was a reference an offer carried, so all three were promises.

```
mandate
  id                       the household's identifier, a full stop, and a label (§13.2)
  household                `key:` and the base64url SHA-256 of the household's public key (§13.2)
  ceiling_out_of_network   what one offer may cost at merchants the registry does not list (clause 46)
  ceiling_daily            what may settle for this household in one day, across every presenter
  cooling_seconds          how long a decided set waits before it settles
  co_signers[]             keys named while the person had capacity (clause 47)
  lapses_at                a standing mandate lapses unless renewed (clause 58)
  version                  1 for a new mandate, then one more each time
```

`ceiling_daily` and `cooling_seconds` are absent when the person has not set
them, and absent is not zero: no daily ceiling and no cooling, against a
`ceiling_daily` of 0 that would refuse everything.

**The mandate an offer reads is the offer's household's.** Question 54, decided 2026-09-16. An offer names a mandate id, and nothing bound the two: an offer read another household's ceilings, cooling window and co-signers through the id alone. An implementation MUST read a mandate for an offer only when the mandate's `household` is the offer's, and a mandate of another household is unknown to that offer, which §16.2 already leaves alone. **What this does not settle** was that a mandate id and a key name were each one name across the whole host and belonged to whoever registered them first, so one household could take a name another household meant to use. That is question 55, decided 2026-09-16: a household's identifier is its key's fingerprint and a mandate's is that identifier with a label, so the **household half** of the binding above is now a property of the identifier and this section's check is the second of two (§13.2). **The other half was not bound at all until the same day**: an offer could name any label after its household's prefix, and a label the household never recorded is an unknown mandate, which the next section left alone, so naming one removed the ceilings and the cooling window together. Measured by a second refutation pass and closed in §16.2: an implementation that holds any mandate for that household refuses an offer naming one it does not hold.

**Three fields were added on 2026-09-10 and one of them left on 2026-09-12.**
`co_sign_categories` named the feed categories whose candidates needed a
co-signer's signature on the decided set, and §16.4 was the rule that read it.
It is removed rather than deprecated: a field nobody reads that everybody signs
is residue, and the signed form is seven lines rather than eight. **The
co-signers stay and so does clause 47**; what went is the per-purchase half.
Nothing stored breaks, because a signature is checked when its version is
submitted and is not retained (§16.1).

### 16.1 Who signs a change

Every version is signed by the household over the canonical form: `valence.mandate.2` and the host the version is recorded at, which is the relying party that host asserts for, then the fields above, one per line, in the order listed, with `co_signers` sorted, **each item percent-encoded**, and joined by commas, an absent `ceiling_daily` or `cooling_seconds` as an empty line, and the version inside the bytes so that an old signature cannot be replayed onto a new record. This sentence named no escaping until 2026-09-11, and the escaping is why the next paragraph but three exists.

**A co-signer is named by the key it signs with** (§13.2, question 55): the names in `co_signers` are `key:` names, because whoever holds the name holds the signature this section asks for.

A change **loosens** when it raises either ceiling, pushes `lapses_at` further out, drops a co-signer, or shortens `cooling_seconds`. A loosening MUST also carry the signature of every co-signer the **previous** version named. A tightening is the person's alone: lowering a ceiling and lengthening cooling are both tightenings.

**Bringing `lapses_at` forward loosens a mandate whose previous version names co-signers** (decided 2026-09-19, after the first refutation pass over question 68). It takes their protection away sooner, so it needs every one of them, as raising a ceiling does; pushing the lapse later stays a loosening as before, and a mandate that names nobody is the household's alone in both directions. It counted as a tightening until then, and question 68 reads the tightest value only among mandates that have not lapsed, so the household undid question 68 with it: measured on the reference, a household holding `.1` with an out-of-network ceiling of 0, a daily ceiling of 0, a day's cooling window and a co-signer moved `.1`'s lapse to a second away, alone, and once `.1` had lapsed an offer of 1,200 entirely outside the network presented, was decided and settled at once under a loose `.2` it had recorded alone. **What it costs** is that a household cannot end a co-signed mandate early by itself, including one whose co-signer it has lost; how long that can hold it is bounded by the next paragraph.

**A version's `lapses_at` is at most 400 days after it is recorded** (clause 58, decided the same day, widened from 366 on 2026-09-20). An implementation MUST refuse with `422 lapse_too_far` a version whose `lapses_at` is further than 400 days past the moment it records it, and SHOULD name its own clock in the refusal, because the party whose date is wrong is usually the device the lapse was computed on. **The bound was 366 days for a day**, a year plus the minutes between two clocks, and the second refutation pass over question 68 measured what that day of slack is spent on: the reference hub computes the lapse on the member's own device (`Date.now() + 365` days), so a phone two days fast had every button on its protections screen refused, tightenings included, because each writes a whole version. The bound exists to bound the freeze the paragraph below describes, and 34 days more of a freeze that already runs a year is a smaller cost than a member who can set no protection at all; a bound tight enough to be a tolerance budget is measuring the wrong thing. Question 68 made every mandate a household holds bind every offer it makes, and the paragraph above made its lapse the co-signers' to bring forward, so a mandate naming a co-signer nobody holds (a typo, or a key the person lost) holds its household until it lapses, and nothing bounded that: the same refutation pass recorded a mandate lapsing in the year 9999, whose daily ceiling of 0 then refused everything under every label. **A household that has lost a co-signer is therefore held for at most 400 days**, and that is the cost: nothing in this section lets it out sooner, since refusing a co-signer whose key is not registered at record time would not reach one lost afterwards. It is also the cost to every household of renewing at least yearly, which clause 58 already asks of a standing mandate. A claim that arrives by a move with a lapse beyond the bound can never be signed here, and the household records its own version 1 instead (§14.2).

**A protection is a whole number and never below zero, and a value outside the bounds of this section is read as the nearest one inside them** (decided 2026-09-20, after the third refutation pass over question 68). An implementation MUST refuse with `422 not_a_protection` a version whose `ceiling_out_of_network`, `ceiling_daily` or `cooling_seconds` is not a whole number or is below zero, and MUST apply that refusal wherever a version is recorded and not only at the HTTP route. **The bounds were in one place and the values were used in three.** `cooling_seconds` was bounded below at the route alone, and the pass recorded -1, 0.5 and a ceiling of -5 through the register, which is what the acceptance flow of a deployment and every test call; a negative window is not absent, so §16.5's longest selects it wherever it is a household's only one, and the screen shows a window no engine can honour. The bound above a window was enforced at the same one place, so a hub that is not this reference, and a row recorded before that bound existed, still fixed a decided set for thirty years. **At the reading end the value is read and not refused**: an engine MUST read a `cooling_seconds` above the bound of §16.5 as that bound, a negative window or ceiling as zero, and a fraction toward the protective side, up for a window and down for a ceiling. Refusing was considered and rejected for the reason §16.5's paragraph on the statement gives: a settlement that can never be made blocks that presenter's next box under §6.5, so a household would lose its deliveries over a protection it set before this section narrowed what one may hold.

**A mandate that arrived by a move is signed here before it is one** (§14.2, question 56, decided 2026-09-18). What a move carries is a claim, and this section is the route by which a claim becomes a mandate: the household signs the claim's own canonical bytes, at the version the claim carries. **Both shapes are bound to the host**, the assertion by the relying party inside the authenticator's data and the signature by the host line of the canonical form, so a claim is signed again at the host it arrived at and a signature made there records nowhere else. **Question 58**, decided 2026-09-19. The form named no host until then, so a signature made for one host recorded the same claim at another, and whoever relayed a submission once could do that without the person being present; a fourth refutation pass measured the reach as every version a household had ever signed, at any host that held none of its history, through three routes a version rule could not close (a claim planted with an older version's terms, a restart at version 1, and the reference hub writing version 1 after every move). The cost is every signature over the form, and that two hosts that assert for one relying party share one name here; a deployment that runs two hosts under one relying party MUST treat them as one host for this purpose. **The decided set (§10.5) and the settlement statement (§6.5) name no host, and what holds each to one is that the host mints the offer id**: an offer reaches another host only by a move, and a move leaves behind every offer a signature could still act on (§14.2, question 57). An implementation MUST mint offer ids itself and MUST NOT take one from a presenter, or it inherits this question for both forms. A lineage edge (§7.1) is bound to no host on purpose, since it states a public fact and is verified again wherever it arrives. Measured by the first refutation pass over this question.

**Signatures are verified at submission and MUST NOT be retained.** What a signature covers is the canonical form as it stood when the signature was made, and an implementation that keeps signatures in order to re-check them later has taken on a compatibility problem that this one does not have. An implementation MUST refuse with `422` a version that is unsigned, signed by the wrong key, or missing a co-signer's signature on a loosening, and MUST refuse a version that is not exactly one more than the last.

**The reference hub sends the first shape and not the second, since 2026-09-16.** Question 55 made a household the name of a key, and a WebAuthn `get` returns the credential id and never the public key, so the key a member carries between devices is one the hub makes and keeps inside the passkey's user handle. What the engine loses by it is the one thing the assertion shape gave it: a signature it could tell had followed a person's verification, because the challenge was the bytes and the authenticator signed its own data. **An implementation still MUST accept both**, and the shape is exercised by the conformance suites and by the iOS client rather than by the reference member. Named by a refutation pass the same day.

**A person signs, or their passkey asserts.** A key named here sends either the signature over those bytes or an assertion whose challenge is their SHA-256, in the shape §10.5 defines, and an implementation MUST accept both and MUST refuse a key that sends both at once. **The second shape is not a convenience.** An authenticator signs its own data and the hash of the client's, never bytes a caller hands it, so a person who holds a passkey and nothing else cannot produce the first, and until 2026-09-11 this section asked for the first alone: such a person could record no ceiling, no cooling window and no co-signer, and §16.5 went with it, because there is nothing to take a decided set back into. It was found by building the screen where a member sets their protections, which is how the same defect in §10.5 was found the same morning.

**The rule is "wherever a person's signature is checked once and then forgotten", which is not the same as "wherever a person signs".** §16.4's co-signature was the other place it applied, and took the same change on the same day after a review found that a family whose co-signer held a passkey could name a category needing a second signature and then have no way at all to give one; §16.4 itself was removed on 2026-09-12 and the rule outlived it. **§7.1's lineage edge is the one that stays**, and the reason is the one that settles §14.2's import question too: an edge is verified again every time it is imported, and an assertion names the host it was made for, so an edge signed by one could be re-verified nowhere but where it was made. A gift is therefore out of reach from a hub until §7.1 stops re-verifying, and that is written here rather than left to be discovered.

**Each item of the co-signer list is percent-encoded before the comma joins them.** A plain join is malleable: `["a","b"]` and `["a,b"]` are the same bytes, so whoever relays a change can fuse two co-signers into a name nobody holds, after which no loosening could ever be signed, and the signature still verifies. Measured 2026-09-11 by an adversarial pass, on the category list that left with §16.4 the following day. §7.1's edge form already escapes, for this reason.

This is what clause 47 means by "nothing else changes it": not the person alone, not a co-signer alone, and no layer, which holds no key at all.

**Two things about the cooling window are true and neither is obvious** (§16.5). It is read when a set is taken back or settled and not when it was signed, so a person who sets a window afterwards may take back a set that was final when they signed it, and a presenter entitled to settle at once is deferred for the length of a window the person added later. That direction is the person's to gain, and the other is not: shortening needs the co-signers. **Taking a set back asked for no signature at all** until 2026-09-20, so whoever held the offer id could do it, the presenter included, and a presenter refused a withdrawal under a decided offer could reach `presented` this way and withdraw from there. It was measured on 2026-09-11, named here rather than fixed, and the third refutation pass over question 68 measured what question 68 then did to it: the window is the interval in which the route is open, and question 68 made the window the longest across every mandate the household holds. §16.5 now asks for a signature over taking the set back. **That is not §15's nonce**, which binds a request to a person for every route at once and is still open; it binds this one request to the household's key and to the set that stands.

### 16.2 The ceiling

At presentation, an implementation that holds a mandate for the offer MUST refuse with `422` when what the offer could cost at merchants the registry does not list exceeds `ceiling_out_of_network`, and MUST refuse when the mandate has lapsed.

**The ceiling is the tightest across every mandate the household holds, and not the one the offer names** (question 68, decided 2026-09-19). An implementation MUST read, for an offer with no giver, the tightest `ceiling_out_of_network` among the mandates it holds for the offer's household that have not lapsed. Clause 47 is what this is worth. A version that loosens needs every co-signer the previous version named, and a register asks for them only where the identifier already has a row, so a household holding `<household>.1` with a ceiling of 0 and a co-signer recorded `<household>.2` at version 1, alone, with any ceiling it liked, and presented under the second: measured 2026-09-19, loosening the first was refused `unsigned` and an offer of 1,200 entirely outside the network presented under the second. **The signing rules for recording are unchanged**: a household records a new label alone, which is the reason question 56's first attempt was refused; what changed is that a mandate nobody else signed governs nothing by itself. **This sentence said until the same day that a household is never frozen out by a co-signer whose key nobody holds, and the first refutation pass over question 68 refuted it**: such a mandate now binds every label, and only its co-signers can bring its lapse forward (§16.1), so it holds the household until it lapses, which §16.1 bounds at 400 days. **What it costs** is that a household cannot hold one loose mandate beside one tight one and use each in its place: the tight one binds everything, and a household that wants a loose label has to loosen the tight one, which is a loosening and needs its co-signers. A hub answering `GET /_node/mandates?household={id}` MUST carry `ceiling_out_of_network`, the tightest, beside `has`, and an engine MUST refuse where the field is absent rather than read silence as no ceiling, for §16.3's reason. **The lapse and the section below are still about the mandate the offer names**: an offer whose named mandate has lapsed is refused `mandate_lapsed`, and one naming a mandate the household does not hold is refused `mandate_unknown`, whatever the household's other mandates say. The registry is what "in the network" means (§17); a person's limit on the rest is applied inside their own mandate, which is clause 46's ceiling under clause 47's structure. **This line cited clause 55 until 2026-09-11**, and clause 55's exclusion is of a fork of the hub's software, not of a merchant the registry does not list.

**The out-of-network ceiling is the payer's** (question 65, decided 2026-09-19), as the daily ceiling is (question 60, §16.3). For a ceremonial offer (§12) an implementation MUST compare what the offer could cost outside the network with the tightest `ceiling_out_of_network` among the mandates it holds for the giver that have not lapsed, and MUST NOT refuse a gift on the recipient's; the recipient's own lapse still refuses, since it is the recipient's mandate the offer names. A giver that holds no mandate **here** sets no ceiling, as an unknown mandate does, **and that is where this protection stops**: a giver whose household lives at another host is indistinguishable from one that set nothing, because §16.2's route answers for the mandates this host holds and nothing reads another host's (question 41's authenticated read is what would). Measured by the fifth refutation pass over question 66: a gift of 240,000 entirely outside the network presented for a giver at another host. The ceiling it replaces was the recipient's, which is the wrong party's, so this is narrower than it looks rather than a loss; it is written here because an implementation MUST NOT be read as bounding a gift whose giver it holds nothing for. `GET /_node/mandates?household=` answers the tightest as `ceiling_out_of_network` beside `ceiling_daily`, and an engine that reads it from a hub MUST refuse a hub that answers without it rather than read silence as no ceiling. The third refutation pass over question 64 measured the mirror of question 60 one screen above the gift check: a recipient with a ceiling of 0 had a gift it pays nothing for refused, and a giver with a ceiling of 0 presented a gift charging it 1,200 outside the network.

**An implementation that holds any mandate for the offer's household MUST refuse with `422 mandate_unknown` an offer naming one it does not hold.** Question 56's first half, decided 2026-09-16. An offer whose mandate this implementation does not hold is otherwise left alone: a deployment may carry mandates elsewhere, and refusing every offer whose mandate is unknown would be a gate rather than a protection, and a household that has set no protection here is every household before its first mandate. **What the unqualified rule cost was measured the day it was qualified**: a presenter naming any label after the household's own prefix got an offer with no out-of-network ceiling, no daily ceiling and no cooling window, having recorded nothing, imported nothing and forged nothing, and the household could not see it, because the decided set's signed bytes name the offer and its candidates and not the mandate (§10.5). An implementation that does not hold the household's mandates itself asks the hub **whether it has any**, over `GET /_node/mandates?household={id}`, which answers `has` and not the rows, and a hub it could not reach is not a hub that says there are none, for §13.2's reason. **One bit and not the rows**, because that route is reachable by whoever holds a household identifier, which every merchant does. **It is not a defence of a household's protections and this section does not claim to be one**: `GET /households/{id}/export` already hands every mandate a household has, co-signers' keys included, to whoever asks, and a presenter can read the bit anyway by presenting under a label of its own and seeing which answer comes back. What closes that read is question 41's authenticated one. The bit is narrow because a route should carry what its caller needs and no more, which here is one caller and one bit. **A hub that does not have the route refuses every such presentation**, because a 404 there is not an answer, and on a split deployment that is every household before its first mandate. Fail-closed and written down rather than measured later. **The refusal belongs wherever the mandate is read and not at presentation alone.** It was at presentation alone for an hour, and an offer presented while the household had set no protection still settled without the one it set afterwards, which is the ordinary order for a new member: the presenter had only to present first. §16.5 already reads a cooling window when a set is taken back or settled and not when it was signed. **What that costs** is that such an offer can no longer settle at all, and the presenter has to make another naming a mandate the household has; nothing settles under protections that were not applied, which is the direction to fail in.

### 16.3 The daily ceiling

At settlement, an implementation that holds a mandate for the offer MUST refuse with `422` when what has already settled for this household today, plus what this settlement would charge, exceeds `ceiling_daily`.

**The ceiling is the tightest across the payer's mandates** (question 60, decided 2026-09-19, and question 68 the same day). For an offer with no giver the payer is the household, and an implementation MUST read the tightest `ceiling_daily` among the mandates it holds for that household that have not lapsed, rather than the one the offer names: the escape §16.2 describes is the same here, and a household that had tightened one label settled freely under a second it recorded alone. For a ceremonial offer (§12) the payer is the giver, so an implementation MUST read the tightest `ceiling_daily` among the mandates it holds for the giver that have not lapsed, MUST sum the giver's day and MUST report the settlement to the giver's day, and MUST NOT refuse a gift on the recipient's ceiling. A gift names no mandate of the giver's, which is why the tightest governs. Measured by the fifth refutation pass over question 57: a giver with a ceiling of 500 was charged 1200, and a recipient with a ceiling of 500 had a gift refused that it pays nothing for. The recipient's mandate still governs what the recipient does, which is its cooling window and whether the offer names a mandate at all. A hub answering `GET /_node/mandates?household={id}` MUST carry `ceiling_daily`, the tightest, beside `has`, and an engine MUST refuse where the field is absent rather than read silence as no ceiling.

**A decided set keeps the daily ceiling it was decided under** (decided 2026-09-19, after the first refutation pass over question 68). When a set is decided, by the household's signature or by a collection that resolves a box's last line (§11.2), an implementation MUST record the tightest `ceiling_daily` among the payer's mandates live at that moment, and at settlement MUST refuse on the tighter of that value and the tightest live at settlement. A later lapse therefore does not remove it, whether the mandate reached its own date or its co-signers agreed to bring the date forward (§16.1). The paragraphs above read only mandates that have not lapsed, and the pass measured what that did to sets already decided, with nobody acting: a set decided under a daily ceiling of 500 was charged 900 once its one mandate had lapsed, and main had not done this, because it read the named mandate whether or not it had lapsed. **Recorded and not recomputed.** Recomputing against the decision's moment reads the rows as they stand at settlement, and a version recorded after the decision, which a loosening with its co-signers' signatures is, replaces the one the set was decided under; a recorded value is moved by nothing. A tightening after the decision still reaches the set, through the live half, as it always has. **What it costs**: a loosening the co-signers agree to does not reach a set already decided; and the engine asks for the ceiling when the set is decided as well as when it settles, so a decision waits on one more read. **A decision is never refused because that read failed, where this host has read that household before** (decided 2026-09-20, after the second refutation pass, and rebuilt the same day after the third). An implementation MUST record, for a read it could not make, the last value it read from the source for that household, MUST record which of the values it recorded came from an earlier reading rather than from the decision, and MUST NOT refuse the decision. **Where it has never read that household from the source it MUST refuse**, because there is nothing to fall back to and the alternative is a set decided under no protection at all. The first build fell back to no protection for every failed read, and the third pass measured what that is worth to the party holding the connection: on a split deployment (§13.1) the engine is the presenter's side and the decision arrives through it, so one silent read, at a moment that party chooses, took away a day-long cooling window and a ceiling of 500 and settled 900. **A protection that one party can switch off by not answering is not one.** The cost of the other end is measured too, and it is the case above run against a hub that has never carried `cooling_seconds`: the recipient cannot decline a gift at all, §12 defaults it and the giver is charged, so a deployment whose hub predates this sells nothing to that member until it is upgraded. The first build refused, and the pass measured the cost against a hub built one day earlier, which answers the household route without `cooling_seconds`: a household's refusal of a gift was refused `hub_refused`, the offer reached its expiry with every line still `offered`, §12 defaulted them, and the giver was charged 700 for goods the recipient had declined, where `origin/main` settles the same decision at 0. **A refusal must never become a purchase**, and a decision is the one place in this specification where the message is usually the person saying no; the settlement's own reads still refuse, so nothing settles under a protection that was not applied. The same holds for the collection route, which that hub refused outright. The ceiling is still not asked for at a decision that can owe nothing, a digital set with nothing kept that is not a gift, because a value that can never refuse is not worth a round trip; **that carve-out was written as a protection against a hub predating question 60 and was never one**, since the cooling read beside it was unconditional and rides on the same route. **What it does not reach**: a set that reaches its end by expiry and not by a decision (a ceremonial default, §12, or a box past its deadline, §11) has no decision to record at, and is held to the live ceiling alone, as before; and a store written before the record holds nothing recorded for the sets it already has.

**The ceiling counts per host** (question 63, decided 2026-09-19, accepted as a cost). A household that moves in the middle of a day can settle past its ceiling across the two hosts, because the settlements a move carries are not counted towards the new host's day, and a ceiling tightened at the new host does not reach a set left at the old one (§14.2). Counting the carried settlements was refused: the import authenticates nobody (§13.2), so anybody who can post one could fill a household's day with settlements that never happened. **That reason does not describe the reference, and this was found the same day.** `POST /households/{id}/settled`, the route an engine reports to the hub through, takes any row from any caller and replaces a row by its offer id, so the same anybody can already fill a household's day, and zero it: the third refutation pass over question 64 wrote a household's two settlements back at 0 and settled past its ceiling, and wrote 999,999,999 and had every settlement refused. **A ceiling is a protection only once the hub authenticates who reports to it**, and since 2026-09-22 it does: question 67 was decided that day without waiting on question 41, by authenticating the engine rather than the household (§13.2). A hub that accepts settled rows from any party other than its own engine has no ceiling. Question 63's reason still describes the import, which authenticates nobody.

**One payer's settlements run one at a time** (question 66, decided 2026-09-19). The ceiling is read, the ledger is told and the day is told, and wherever one of those waits on the network two settlements for one payer both read the day before either is counted: measured with a ledger whose commit is a round trip and with a day read over HTTP, 2,700 settled against a ceiling of 2,000. An implementation MUST serialise the read, the check, the commit and the report for each payer within one process. Across engines, the same payer’s hub MUST reserve capacity atomically before the ledger commits any positive amount. **A settlement retried after its report to the day failed MUST be reported again**, and the day keeps one row an offer, so the retry cannot count it twice; the reference answered a retry with the settlement and told nobody, and the day stayed short by that amount for the life of the host. A settlement a move carried is never reported, for question 63's reason. **A retry while the hub cannot be reached answers `422 hub_unreachable` on every attempt, for a settlement that is written and whose ledger has moved**, which is the direction this section chose: a presenter reading the refusal retries, and the retry is safe because the day keeps one row an offer. **An implementation MUST record where each settlement was made, as it makes it**, and MUST report to the day, and list as a giver's payment, only the settlements it made itself. **The record is positive.** A settlement that carries no record of where it was made is one to leave alone, because the absence of a record is the only thing a store can be sure of: three refutation passes over question 66 refuted three ways of inferring the answer afterwards (a settlement with no reservation on the ledger, a ledger that says it keeps its rows, and a store's own emptiness at its first open), and the third of them measured what reading silence as "made here" costs: an unauthenticated `POST /offers/{id}/settle` on a store written before the record told the payer's day 999,999 on a settlement a stranger had imported, and the payer's own gift was then refused on its daily ceiling. **A store written before the record cannot say which of its settlements a move carried and MUST be rebuilt**; the reference writes what the store can say about itself when it opens it, once, and warns. **What a host that keeps serving such a store does to its givers**, since nothing can make it rebuild: every gift it settled before the record is no longer listed as its giver's payment, in the giver's export either, so a giver that moves afterwards carries only what was settled since; and a retry of one of those settlements tells no day. Measured by the sixth refutation pass. The records are not lost from the store, only from what the host will vouch for, and a store rebuilt from the households' own exports has them back. The rule for question 66 is proven by the engine's unit tests and not by a conformance probe: the reference's in-memory ledger resolves every wait at once, so two settlements over HTTP never overlap, and a failed report needs a hub that fails on cue.

**The day is the deployment's, not this specification's.** A household's day needs a time zone, and a specification that named one would be deciding when a person's day starts. A deployment declares the boundary and MUST apply the same one to every household it holds.

**The sum is the household's own union.** It crosses presenters, so it is read by the person's own agent and by no merchant (clauses 8 and 9; clause 38 makes the agent the default recipient, and it is 8 and 9 that make the union nobody else's). A presenter learns only that this settlement was refused, which is what it learns when a household declines.

**A ceiling refuses, and a household can be left with a box it cannot settle at all.** Question 39, decided 2026-09-13, and the answer is that the refusal stands and the screen says so. Since §6.5 the party pressing the button is the household, so this refusal lands on the person rather than on a presenter's retry, and where a box's own consumed total is above the ceiling it can never be signed at that ceiling on any day: the sum does not change, and the cure is to raise the ceiling, which is a loosening. **What a loosening needs depends on whom the mandate names**, and this sentence said it needs "the people the person named" as though there always were some: §16.1 requires every co-signer the previous version named, so a mandate naming none is loosened by the person alone, and clause 47 was amended on 2026-09-13 to say so. Measured the same day: a household with no co-signers raised its daily ceiling and then removed it, signing alone, and the engine accepted both. **So a household that named nobody is never permanently stuck**, and one that named somebody is stuck until they sign. The first version of this paragraph, written 2026-09-13, had it the other way round for every household. **The two alternatives were both worse.** Exempting a statement settlement gives up the one protection that spans presenters at exactly the moment money moves. Letting the box settle across days needs a partial settlement this specification does not have, and a partial settlement of a document the household signed whole is a different signature. So a surface MUST say, where it offers a daily ceiling, that a ceiling can stop a box settling until it is raised, and MUST NOT tell a household that naming nobody leaves it no way to raise one; **a screen that renders this refusal as a wait is telling the household to come back tomorrow for something that may never become possible.**

**The sum is kept by the hub.** Section 13.2 defines the household's settlement copy and the interface through which engines report settlements and ask for the day's total. The reference implements this with its household ledger and local or remote day source. The previous version of this paragraph described the earlier engine-local sum and said neither interface was built, contradicting §13.2 and the implementation.

The reference engine authenticates a positive settlement reservation to the payer's hub at `POST /households/{id}/settled/reserve` before moving money. The hub counts both recorded settlements for its current day and unresolved reservations. A matching report completes the reservation, and a delayed report keeps capacity reserved. A reservation from a previous day with an uncertain ledger outcome needs reconciliation before retrying. All engines for a payer use the same hub writer.

### 16.4 Withdrawn on 2026-09-12

This section required a co-signer's signature on any decided set holding a
candidate whose `category` the person had named, and `co_sign_categories`
carried the list. **The number is kept so that citations of §16.5 and §16.6 do
not move**, exactly as the constitution kept clause 50's.

**Three reasons, in the order they weigh.** Nobody asked for it: stopping a
purchase by its kind rather than by its price was not requested by a customer,
a member, or any candidate in the market study. The ceilings cover the same
ground by amount, and **a ceiling is the protection a presenter cannot
relabel**, because it is arithmetic on a price rather than a judgement about a
word, which this section itself said. And the mechanism carried a defect nobody
noticed until the screen was built: a category set while no co-signer was named
locked the household out of it permanently, because a signature was required
from `co_signers` and there was nobody to give one.

**What it cost is worth recording.** The protection this section did offer was
against a presenter that is careless rather than one set on avoiding it: the
category is inside the catalogue's signed bytes, so a relaying party cannot
strip one, while the presenter itself may publish a version that omits it. If
stopping a purchase by kind is ever wanted again, it is built from nothing, and
the second build starts without the probes and the mutations this one had.

### 16.5 Cooling

A decided set under a mandate with `cooling_seconds` set does not settle when it is signed. `POST /offers/{id}/settle` MUST refuse with `422 mandate_cooling` until `cooling_seconds` have passed since the decision, and `DELETE /offers/{id}/decisions` withdraws the set before then, returning the offer to `presented`. Withdrawing is the person's alone and needs no co-signer. **The refusals of this section name themselves too**, as §16.6 requires of its own: `422 no_cooling` where the mandate sets no window, `422 cooling_over` once it has closed, and `409 not_withdrawable` where no confirmation is recorded for the set, whether a collection resolved it or it arrived by a move without one (question 50), and where a physical box is collected or past its expiry. **`409 not_withdrawable` is decided before the mandate is read**, so an offer it covers is refused with it whatever the mandate's window says. **They were unnamed here until 2026-09-13**, and a name the specification does not carry is one no probe has to assert and no second implementation has to produce: `cooling_over` lost its only assertion that day when the probe holding it was rewritten, and nothing could say so.

**The window is the tightest across every mandate the household holds, which is the longest** (question 68, decided 2026-09-19). An implementation MUST read the longest `cooling_seconds` among the mandates it holds for the offer's household that have not lapsed, at `POST /offers/{id}/settle` and at `DELETE /offers/{id}/decisions` alike, rather than the one the offer's mandate names; a mandate that sets no window contributes none and is not a window of zero. This is the one place in §16 where the tighter value is the larger one, and it is the same escape §16.2 describes: a household that had set a window on the label its offers named settled at once under a second label it recorded alone, and could not take that set back at all, because the second label's window was the one read. A hub answering `GET /_node/mandates?household={id}` MUST carry `cooling_seconds`, the longest, and an engine MUST refuse where it is absent rather than read silence as no window. **The window is asked for only where it can bar the settlement** (decided 2026-09-20, after the third refutation pass over question 68). It was asked for at every settlement, including one whose application is the household's signature over a statement and which no window bars, on the reasoning that a rule with nothing to disturb rests on nothing a break could catch. The pass measured the other end of that sentence: a hub predating this answers the household route without `cooling_seconds`, the read refuses, and on a statement settlement the refusal leaves the statement unsigned, so §6.5 blocks that presenter's next box and nothing times it out. **A protection this household may not even have set stops its deliveries**, which is a cost §6.5 was never meant to carry. The rule that a window never bars a statement is proven instead by a break of the test itself, which is the one place it has behaviour. **What it costs** is that a household cannot keep a short window for one kind of offer and a long one for another, and that a window it set once reaches every offer it makes until it is shortened, which is a loosening.

**A decided set keeps the window it was decided under** (decided 2026-09-19, with §16.3's paragraph of the same day). When a set is decided, an implementation MUST record the longest `cooling_seconds` among the household's mandates live at that moment, and at `POST /offers/{id}/settle` and `DELETE /offers/{id}/decisions` MUST read the longer of that window and the longest live then. So a lapse does not end a window already running: the first refutation pass over question 68 measured a set taken back 11 seconds into a day's window refused `no_cooling`, and a second set settled at once, once the one mandate that set the window had lapsed, whether by its own date or because the household brought the date forward alone (§16.1 now forbids the second). A window the household lengthens after the decision still reaches the set, as §16.1's paragraph on the cooling window says. The window is recorded rather than recomputed for §16.3's reason, and costs what §16.3's does: a shortening the co-signers agree to does not reach a set already decided, and a decision waits on the read. **A decision is never refused because that read failed**, where this host has read that household's window before; what could not be read is recorded as the last value read for it, and marked as having come from an earlier reading, for the reason §16.3 gives.

**A recorded `cooling_seconds` is at most 30 days** (decided 2026-09-20, after the second refutation pass over question 68). An implementation MUST refuse with `422 cooling_too_long` a version whose `cooling_seconds` is above 2,592,000. The paragraph above makes the window a set was decided under outlive the mandate that set it, and nothing bounded the window itself: the pass recorded thirty years, decided a set, dropped the window a second later and alone, and left that set unable to settle until 2056 while the household's own mandate showed no window at all. The presenter is given no cause it can see and its reserve expires under the hold. Lengthening a window is a tightening, so this needs no co-signer and no attacker; on `origin/main` the same sequence settled, because the window was read live and the decision recorded nothing. **What it costs** is the household that wanted a window longer than a month, and a window is time to change one's mind about a set just signed. A claim that arrives by a move with a longer window can never be signed here, as §16.1's bound on the lapse already says of a lapse beyond its own.

**Cooling does not make silence into consent** (clause 32). It applies only after the person has confirmed: the set is signed, and the window is time in which a signed decision can be taken back. An unconfirmed offer is still no order.

**A window belongs to a set the household signed, and to nothing else.** Question 42, decided 2026-09-13. §6.5 made a household's signature over the settlement statement the application for a physical box's consumed lines, and §11 has a collection move an offer out of `presented` once every line is resolved, stamping the moment the window runs from with the collection's time. The two together put a box the household never answered inside a cooling window: the household's signature over its statement was refused for the whole window, the signature was discarded, and §6.5's block on that presenter's next box stood meanwhile. **A member who set a day lost a day of deliveries after every swap with anything used, and the window protected a decision nobody had made.** So an implementation MUST NOT apply `cooling_seconds` to a settlement whose application is the household's signature over a statement (§6.5). The window keeps its whole meaning where it has one: a decided set in the digital binding, and a physical box the household answered itself.

**The alternative considered and refused** was to run the window from the household's signature instead of from the collection, which makes it a delay on the charge rather than a bar on the application. It needs somewhere to hold a signed statement that has not settled, which is a new state and a new surface, and it buys the household a period in which it may take back an application it has just made deliberately. The point of a cooling window is to undo a decision taken quickly; a statement is signed against a document listing what was used.

**A set that reached `decided` through a collection cannot be taken back.** Question 43, decided 2026-09-13. `DELETE /offers/{id}/decisions` MUST refuse, with `409`, an offer whose state came from a collection rather than from a signed set, which an implementation can tell because no confirmation was recorded for it. Withdrawing is the removal of a commitment, and **where the household signed nothing there is no commitment to remove**; this refusal is therefore decided before the signature the paragraph below asks for, so a set nobody signed answers `409` rather than being asked for a signature over a commitment that was never made. The route did three things instead. The box returned to `presented` with the collection's verdicts intact, so it reached no section of the household's own list and was invisible until it expired. The household's signature over the original statement was then refused as out of state. And §6.5's block lifted, because the block counts only boxes in `decided` and `expired`, so the presenter's next box presented at once; a presenter that then withdrew the box left the consumed goods charged to nobody. The route asked for no signature at all and a presenter knows its own offer ids, so this was reachable by the party it costs the household most. Found by a refutation pass on 2026-09-12.

**A set that arrives by a move with no confirmation recorded is refused the same way.** Question 50, decided 2026-09-15. §14 makes the register part of the export, and an offer it does not name is, to the receiving host, a set with no confirmation recorded; the question 43 test above reaches it without change. Refusing costs that household its cooling window on that set. **The alternative considered and refused** was to tell a collection by its row instead of by the register, which keeps the window and lets a set withdrawn on the receiving host be decided again with the confirmation it arrived without, by anyone who saw the signature on the way (§10.5). Neither choice closes the replay §14 names for a set withdrawn before the move; this one does not add a second.

**A signed set on a box past its expiry cannot be taken back.** Question 47, decided 2026-09-15. `DELETE /offers/{id}/decisions` MUST refuse, with `409 not_withdrawable`, a physical offer whose `expires_at` has passed. A withdrawal returns the lines no collection named to `offered`, and on a box past its expiry the deadline then makes them `lost` once the grace has passed, which §3.2 never bills. So a household that signed `kept`, let the box go uncollected, and withdrew inside a cooling window longer than the expiry and the grace kept the goods and settled at nothing, and the loss moved to whoever holds the stock. The rule runs from the expiry and not from the end of the grace, because a withdrawal inside the grace leaves the same lines to go `lost` a little later. **What it costs** is the part of a long window that outlasts the box: a household that wants to take back a set after the expiry can no longer do it, and what it kept is settled as kept. Found by a review of question 46 on 2026-09-15. **The reason given for leaving a digital offer untouched was wrong**, and the third refutation pass over question 68 falsified it: it read "its undecided lines become `returned` at expiry and nothing is kept for nothing", which is true of an ordinary digital offer and false of a ceremonial one, where clause 25's default ships exactly one line when nothing was kept (§12). So a digital gift withdrawn past its expiry is precisely the shape that turns a refusal into a charge, and it was the shape the pass measured. What confines this rule to physical boxes is not that a digital offer is harmless but that **a withdrawal now needs the household's own signature** (the paragraph below), so the party that can reopen a digital set past its expiry is the household itself, deciding again about its own gift. Were that signature not there, this rule would have to reach a ceremonial offer too.

**A signed decision is taken back by a signature over taking it back** (decided 2026-09-20, after the third refutation pass over question 68). `DELETE /offers/{id}/decisions` MUST carry the household's signature, or its passkey's assertion, over the canonical form

```
valence.withdraw.1
<offer id>
<the moment the set was decided>
```

and an implementation MUST refuse `422 bad_signature` where it does not verify against the key registered for the offer's household, and `422 unsigned` where no key is registered. The moment is inside the bytes, so a signature covers the set that stands and not the next one: a re-decision stamps a new moment, and a signature seen on the way is spent. An offer's representation MUST therefore carry `decided_at`, because a member's client cannot sign for a moment it cannot read. **The refusals that are decided before the mandate is read stay before this too**, so a set nobody signed still answers `409 not_withdrawable` rather than being asked to sign away a commitment it never made.

**Why it was not asked for, and what changed.** Withdrawing removes a commitment, and every other rule about signatures in this specification is about adding one; §16.1 recorded the hole in 2026-09-11 and left it for §15's nonce. Question 68 then made the window the longest `cooling_seconds` across every mandate the household holds, and **the window is the interval in which this route is open**, so the change lengthened it. The pass measured the join: a recipient signed `returned` on every line of a ceremonial offer, which owes nothing and was final; a caller holding nothing but the offer id took that back five days later; §12 defaulted the first line at the expiry and the giver was charged 1,200 for a gift the recipient had refused in writing. `origin/main` refuses the same attack, because there the window came from the label the offer named and had closed. **Two facts each checked, and a join nobody checked**: §16.1 names the unauthenticated route, §16.5 names the longer window, and both sections were right. **What it costs** is that a member whose key this host does not hold cannot take a set back at all, which is the member who moved and has not signed a mandate here (§14.2), and that a client must read the offer before it can sign.

**Why seconds and not a clock.** An order placed at night that runs the next morning is a cooling window expressed in seconds; expressed as a rule about clocks it would need a time zone, and the household's day would become this specification's business. §16.3 needs the boundary and says so, which is the difference between the two.

### 16.6 A refusal names the threshold that refused it

Refusals in this section share a status code, and a person MUST be able to tell them apart. The body carries an `error` of

```
mandate_ceiling_out_of_network | mandate_ceiling_daily |
mandate_cooling | mandate_lapsed | mandate_unknown
```

There were five until 2026-09-12, when §16.4 was withdrawn and
`mandate_co_sign_required` went with it. `mandate_unknown` joined on 2026-09-16 with
question 56's first half, and it is the one that says a protection was not
read rather than which threshold refused.

**This is the lesson of `novelty_from_this_catalogue`**, a mutation that survived every probe because two different refusals shared a status code and nothing else. A `422` with no name is a refusal no probe can tell from another `422`, and clause 36 requires that the reason an order was not executed be shown to the person.

These name refusals of a request. They are not the deliberation reasons of §10, which name why a candidate was left out of an offer, and `outside_mandate` stays the reason there.

**The discipline is not this section's alone, decided 2026-09-13 as question 45.** Every refusal this specification names anywhere carries that name in the `error` of its response, and a conforming implementation is read against the names here rather than against a reference's own vocabulary. **The measurement that prompted it**: of the four names above, one appeared in neither the reference nor the suites while the reference threw `over_ceiling` instead, one was asserted by nothing, and a conformance probe pinned the wrong word, so the suites were certifying a departure from this section. Five further names the specification used were asserted by no probe, and two the suites required appeared in no section, which means **an implementation built from this document alone would have failed those probes while conforming to every word**, the opposite of what a conformance suite is for.

**A status-only probe does not check the refusal name.** A mutation that changes the word is caught only where a probe asserts that word. Comparing the specification's defined names with actual response assertions is therefore a separate check. `scripts/refusals.py` is an aid to that review, but its substring and quoted-string searches can mistake prose, comments and request values for definitions or assertions; a reported match is not proof of either.

----

## 17. The endpoint registry

Added 2026-09-09. A merchant that speaks Valence has to be findable by a household's agent, and clause 1 forbids the infrastructure from being the place where things are found. Those two hold together only if the registry **resolves and does not rank**.

### 17.1 What it is

A shared, neutral directory of merchant endpoints. It answers one question: given a merchant's key, or a protocol, which endpoints exist and where. It is the routing layer clause 1 asks for, one that resolves and does not rank, made concrete. This sentence cited clause 2 until 2026-09-09; routing moved to clause 1 in the review and the citation did not follow, so it named the identity clause as authority for a directory.

```
entry
  merchant      the merchant's key identifier, which is the entry's only name
  endpoints     { valence, acp, ucp, ap2, mcp }  each a URL or absent
  mark          whether the merchant carries the Ataraxia mark. Recorded, never required
  signature     by the merchant's key, over the entry
  registered_at
```

### 17.2 What it never does

The line between a directory and the intent layer is whether the answer depends on anything but the question. A registry that returns different results to different askers, or in an order that says something, is ranking.

- **No order that means anything.** A list is returned in key order and in no other. There is no field for rank, score, popularity, relevance, featured, or recommended, and no parameter that sorts.
- **No query by intent.** The registry is queried by key or by protocol. It is not queried by product, category, occasion, price or any word a person would type when they want something. `?q=` is not a parameter and returns `404`, not an empty list.
- **No per-asker answer.** The same query returns the same list to every caller. There is no personalisation and no field that identifies who asked.
- **The mark is not a gate** (clause 55). An entry is listed whether or not it carries the mark. The mark is a fact in the entry, and an agent MAY prefer it, and the registry MUST NOT filter on it unless asked to by the caller.
- **No product data.** The entry names endpoints. What the merchant sells is behind those endpoints, in the merchant's own feed, and the registry does not copy it.

### 17.3 Why the line is here

Discovery in this design is vertical. A household's agent reads merchant feeds through the endpoints the registry resolves, and forms its own view in the household's own node. The index lives with the person. A registry that indexed products would move the index to the centre, and whoever holds the index takes the rent, which is the sentence clause 1 exists to make false.

A registry of endpoints is plumbing. A registry of products, however neutrally it answered, would be the layer that decides what a person sees, and that is the seat this specification returns to the person.

### 17.4 Conformance

An implementation of the registry is conformant when it:

1. lists entries in key order and accepts no sort parameter
2. carries no field from the list in §17.2 on any entry
3. refuses a query by product, category, occasion or free text with `404`
4. returns the same list to every caller for the same query
5. lists an entry that carries no mark

----

## Appendix A. Experimental contextual member statements

This opt-in internal deployment profile leaves §6.5 and §10.5 legacy canonical signatures unchanged. It adds no HTTP request field and no §13 conformance claim. Its identifier is `atarasy.member-statement-authorisation.1`.

The envelope contains `profile`, `environment`, `origin`, `rpID`, `id`, `principal`, `credential`, `household`, `keyFingerprint`, `offer`, `mandate`, `presenter`, `canonical`, `reviewedRevision`, `expiresAt` and `requestDigest`. Digests are lowercase SHA-256 hex; key fingerprint hashes the mandate key's SPKI DER. Request digest hashes UTF-8 JSON of `['atarasy.member-operation.1', JSON.stringify([1, environment, origin]), principal, credential, household, keyFingerprint, offer, mandate, presenter, canonical, reviewedRevision, expiresAt]`. The WebAuthn challenge is unpadded base64url SHA-256 of UTF-8 JSON of `[profile, JSON.stringify([1, environment, origin, rpID]), id, requestDigest, reviewedRevision]`.

The engine **MUST** explicitly configure environment and HTTPS origin, match RP, recompute both digests, compare canonical bytes to current lines and carriage, and verify the assertion with the registered mandate key. It **MUST** require the configured origin, `webauthn.get`, user presence and verification, and refuse cross-origin/top-origin assertions and expired envelopes. It **MUST NOT** accept a caller-supplied expected challenge or a verification boolean. A receipt for this profile **MUST** retain exact envelope/assertion identity so a different operation cannot receive success through legacy signature-only replay.

The trusted local adapter **MUST** validate current member authority, credential binding/counter, the complete reviewed snapshot and operation claim under the same database transaction as local ledger, daily report, engine receipt and committed outcome. The engine's cryptographic envelope verification alone does not establish current authority or a fresh review. The adapter **MUST NOT** expose this path until every writer shares that boundary. External ledgers require a separately specified uncertainty/reconciliation boundary. Exact committed read-back may return the stored receipt after operation expiry, under current access authority, without executing settlement again.

## Appendix B. Local engine reconstruction

A persistent deployment **MUST** reconstruct candidate lookup from stored offers when creating a fresh engine. Candidate identifiers **MUST** be unique within and across offers; ambiguous stored state **MUST** be refused, and an import **MUST NOT** introduce ambiguity into existing candidate references.

The bare receipt records of §7.6 contain opaque references and timestamps, not edge identifiers. A persistent deployment **MUST** preserve those exact records independently of lineage edges. Reconstruction **MUST NOT** mint replacement references or derive references from edge identifiers. Receipt imports preserve supplied reference/time records; reading them **MUST NOT** grant mutation of persisted engine state. A legacy store without receipt rows cannot reconstruct lost random references from edges and requires an explicit export or a declared history gap at migration.

Under the unified local boundary, accepting a lineage edge and writing its bare receipt **MUST** commit or roll back together. Ordinary write-through storage alone does not provide that multi-record guarantee. These are internal persistence requirements, not additional §13 external conformance probes.

## Appendix C. Digital quotation archives

A household archive carrying digital carriage quotations uses `valence-node/9` and includes `carriage_quotes` rows naming offer, carriage and quotation time. Quotations **MUST** travel only with their household’s digital offer, preserve the original amount and time, and remain at the source with offers excluded under §14.2. A repeated import **MUST NOT** add or replace a quotation for an offer already carried. Older archives carry no quotation. A host unable to retain a nonempty quotation register **MUST** refuse it. This archive does not transfer deployment-bound operation authorisation.
