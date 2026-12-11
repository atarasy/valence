# PostgreSQL transaction foundation

First implementation stage of Vault decision 58, following the confirmed Vercel plus Neon selection. This package implements ordered engine persistence, immutable deployment identity and a database-enforced writer lock. Decision 59 now adds the member HTTP runtime: authority, login, enrolment, bindings, operation journal and prepared reviews use scoped record namespaces in this PostgreSQL store. No SQLite database is opened by a hosted request. The SQLite implementation remains an independent regression baseline.

## Run

Install the pinned dependencies with `bun install --frozen-lockfile`. Generate migrations with `bun run generate`. Run `DATABASE_URL_UNPOOLED=... bun migrate.ts` against a dedicated development database using a direct connection. Provisioning identity is an explicit trusted call to `initialiseDeployment`, separate from HTTP and migration execution. Application traffic can use a pooled URL. Neither migration nor bootstrap runs at module import.

## Running it locally (OPS-01)

No Neon, no Vercel, no `api-dev.vox.delivery`. `local.ts` runs the same store and the same HTTP surface as `deployment/entry.ts`, against a throwaway local PostgreSQL, with the peer address read off the TCP connection instead of Vercel's `x-vercel-forwarded-for` header.

Prerequisites: Bun 1.4.5 or a later compatible security release, the four repositories (`valence`, `atarasy`, `ataraxia`, `vox`) cloned side by side in one parent directory, and PostgreSQL 16 or newer from Homebrew, running and reachable at a local address.

Make a private directory outside all four checkouts, in the same parent directory, for the files this section writes (a household's private key, a presenter credential's token). This README calls it `<parent>/private/`; on a walkthrough cloned into `~/ops01` that is `~/ops01/private`.

```
mkdir -p <parent>/private
brew install postgresql@16
brew services start postgresql@16
createdb atarasy_local
cd experiments/member-postgres
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd ../member-login   # local-household.ts and the server it starts both import from here
LOCAL_DATABASE_URL=postgres://127.0.0.1/atarasy_local bun local.ts
```

This applies the tracked migrations, initialises a deployment named `atarasy_local` scoped to `environment: 'local'`, `origin: http://127.0.0.1:8788`, and serves on `127.0.0.1:8788`. Set `PORT` to use a different one; `LOCAL_DATABASE_URL` must point at `127.0.0.1`, `localhost`, `::1` or a unix socket (`assertLocalDatabaseUrl` in `local-shared.ts` refuses anything else, so this can never reach Neon).

With the server running, issue a presenter credential in a second terminal from real ed25519 key pairs:

```
openssl genpkey -algorithm ed25519 -out <parent>/private/presenter.pem
openssl genpkey -algorithm ed25519 -out <parent>/private/merchant.pem
LOCAL_DATABASE_URL=postgres://127.0.0.1/atarasy_local \
  bun local-presenter-credential.ts issue ops01-presenter "OPS-01 presenter" <parent>/private/presenter.pem ops01-merchant <parent>/private/merchant.pem <parent>/private/credential.json
```

`local-presenter-credential.ts` is the local counterpart of `deployment/presenter-credential.ts issue`, with the same argument order and the same exclusive-create/0600/never-printed handling of the output file, minus the Neon project check and with `assertLocalDatabaseUrl` in its place. It reads the presenter and merchant *public* keys from whatever PEM files are given (a private key PEM works too; `createPublicKey` derives the public half), and it must be run against the same `LOCAL_DATABASE_URL` and `PORT` the server is using, since both read the same fixed deployment id (`atarasy_local`) and build the same origin from `PORT`.

The written file is `{"presenter":"...","displayName":"...","token":"apr1_..."}`; the field Vox's `VOX_PRESENTER_TOKEN` reads is `token`.

Presenter credentials expire 90 days after issue, including existing credentials. Issuing a replacement invalidates all earlier credentials for that presenter. Run `bun local-presenter-credential.ts revoke <presenter>` with the same local configuration to invalidate them without issuing a replacement.

```
curl -i http://127.0.0.1:8788/presenter/self
# 401 {"error":"unauthorised", ...}

curl -i http://127.0.0.1:8788/presenter/self \
  -H "authorization: Bearer $(python3 -c "import json;print(json.load(open('<parent>/private/credential.json'))['token'])")"
# 200 {"presenter":"ops01-presenter","displayName":"OPS-01 presenter"}
```

A presenter with no household still has nobody to offer to, and no passkey can enrol one here (see "No passkey ceremony works here" below), so `local-household.ts` makes the one household the presenter side needs before Vox is pointed at this deployment:

```
LOCAL_DATABASE_URL=postgres://127.0.0.1/atarasy_local PORT=8788 \
  bun local-household.ts create ops01-presenter <parent>/private/household.json
```

It writes the same rows a real enrolment and adoption would (`provisionUnclaimedPrincipal`, `registerCredential`, `login.provisionVerifiedPasskey`, `authority.markCredentialProven`, `authority.adoptHousehold`, the sequence `http.test.ts`'s own fixtures use), against a P-256 key pair generated here instead of a device's, and records a standing mandate signed by that same pair through `engine.mandates.record`; `bindings.importMandate` only writes a claim, and an offer against a claim answers `mandate_unavailable`. The presenter named on the command line is granted at provisioning, so its offers to this household are allowed. Like `local-presenter-credential.ts`, it must run against the same `LOCAL_DATABASE_URL` and `PORT` as `local.ts`, and its output file is exclusive-create, 0600 and never printed beyond what stdout shows:

```
{"household":"key:...","mandate":"key:....1"}
```

The file itself also holds `privateKeyPem`, the household's own key, needed to sign a mandate change or a settlement statement later. `presenter-http.test.ts` has the request shapes for the catalogue, disclosure and offer a presenter credential then publishes, deliberates on, presents and reads back against this household and mandate.

**Reset.** Stop the server, then drop *both* schemas the migrator owns, not only `atarasy_member`:

```
psql postgres://127.0.0.1/atarasy_local -c 'DROP SCHEMA IF EXISTS atarasy_member CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE;'
rm -f <parent>/private/credential.json <parent>/private/household.json
```

Dropping only `atarasy_member` leaves `bun local.ts`'s next run believing every migration is already applied, because drizzle's own migration ledger lives in the separate `drizzle` schema; the server then fails on its first query with `relation "atarasy_member.control" does not exist` (measured 2026-09-23). Dropping both and restarting `bun local.ts` recreates the schema, the control row and an empty engine from nothing. `local-presenter-credential.ts` and `local-household.ts` both write their output file with an exclusive create, so a `credential.json` or `household.json` left over from before the reset makes the next `issue` or `create` fail `EEXIST` even though the rows it names are gone; remove both files along with the schemas.

**What this does not cover.** The https-only checks inside `login.ts`'s portable-assertion verification (host move), `member-host-move.ts`, `operational-snapshot.ts` and `statement-authorisation.ts` (physical-box settlement statements) are unchanged, so host move, the operator migration tooling and physical-box statement acceptance still require a real https origin and are not reachable from a local deployment. The checks in `engine/src/shared/member-decision.ts`, `member-withdrawal.ts` and `member-statement.ts`, and this package's own `authority.ts`, `login.ts`, `config.ts` and `store.ts`, accept the local origin so that the runtime starts and the presenter routes answer.

**No passkey ceremony works here.** WebAuthn does not allow an IP address as a relying party ID, and this deployment's relying party is `127.0.0.1`, so member sign-in, enrolment, digital decisions and withdrawals cannot complete against it; that is what `local-household.ts` stands in for, by writing the rows a passkey ceremony would rather than running one. What the local deployment is for is the presenter side: registering a presenter, synthesising the household its offers go to, and the Vox workbench publishing catalogues and disclosures, creating, deliberating on and presenting offers, and reading them back. A member's own decision is still exercised on the reference engine with the web hub (atarasy's README) or on a device against the development deployment.

Tests: `ATARASY_TEST_POSTGRES_URL=<disposable local PostgreSQL> bun test local.test.ts` covers the `assertLocalDatabaseUrl` guard and a real `/presenter/self` round trip (401 without a token, 200 with the one `local-presenter-credential.ts`'s underlying `registerPresenter` issues) against the same `startLocalServer()` `local.ts` uses, `local-household.ts`'s own guard against a non-local database, and, spawned as the CLI it is, a household it creates being offered to by its granted presenter and presented. A throwaway instance is enough (`initdb`, `pg_ctl start -o "-p <port> -k <short socket dir>"`, `createdb`); on macOS the default socket-directory path under `initdb`'s own data directory can exceed the 103-byte unix-socket limit, so point `-k` at a short path such as `/tmp/pgsock-XXXXXX` instead.

[Blind private-node records](PRIVATE_NODE.md) add authenticated, revisioned ciphertext storage for the native IOS-B19 boundary. The database never receives the native envelope key or record plaintext; recovery and host move remain separate ceremonies.

[Member recovery](MEMBER_RECOVERY.md) adds the authenticated two-participant recovery ceremony, durable pre-release log and trusted independent-notice delivery boundary for IOS-B20. No delivery provider is connected by the deployed entry.

[Member host move](MEMBER_HOST_MOVE.md) documents the hosted suspension and the local IOS-B21 exercise. Recovery remains in place while a cross-host trust design is pending.

[Protected member refresh](MEMBER_REFRESH.md) adds an authenticated APNs subscription and trusted generic-wake delivery boundary for IOS-B22. Push payloads contain no household, presenter, offer, product, state or count; actual content remains a bounded foreground read.

[Android passkey origins](ANDROID_PASSKEY_ORIGINS.md) pins the exact release signing-certificate origins accepted from Credential Manager. The development allow-list is empty until a release identity and Digital Asset Links association are reviewed.

For tests, set `ATARASY_TEST_POSTGRES_URL` to an isolated PostgreSQL database and run `bun test store.test.ts --timeout 30000`. Tests apply tracked migrations and create/remove their own uniquely named deployment rows. They never read DATABASE_URL. Do not point the test URL at a production database. Test fixtures use synthetic identities, signatures and a copied local engine fixture; no member credentials are imported from a live account.

## Behaviour and limits

Every unit checks out one pg connection, begins a transaction and locks the deployment control row with FOR UPDATE before loading state. Scope, enabled state and writer epoch must match. All writers sharing that deployment row are serialised, including separate offers sharing a daily ceiling. The engine operates on synchronous in-memory maps loaded under the lock; explicit set/delete/clear calls stage ordered writes for the same transaction. Values are serialised at set time. A later object mutation without set is not persisted. Existing keys retain order; delete and reinsert moves a key to the end.

Results must be structured-cloneable. Captured map methods and iterators cannot operate after the callback ends. Exceptions, invalid output, database errors and payload-limit failures roll back. No callback or uncertain commit is retried automatically. The pool retains TLS verification defaults. Production integration must install an idle-pool error handler and Vercel pool lifecycle integration before serving requests.

The snapshot hard limits are 10,000 business rows, 16 MiB encoded business state, 1 MiB per value and 10,000 staged writes per transaction. Public business writes stop growing the snapshot above 9,000 rows or 15,000,000 bytes. Login verification, logout, recovery and leave have reserved headroom. Each trusted transport peer may hold up to four outstanding login challenges. Issuance and one-time consumption use a bounded admission namespace outside business capacity and operational snapshots. A verification consumes the challenge before checking its assertion, even when completion arrives over a different peer. Admission counters also have their own bounded workload. Private-node limits are documented in [PRIVATE_NODE.md](PRIVATE_NODE.md). The business snapshot is loaded in full and all work for one deployment is serialised. This is a development baseline, not an established capacity claim. Lock/statement limits are 5 seconds and idle-transaction timeout is 10 seconds; callbacks must only perform bounded local work and must not dispatch external effects. Administrative direct SQL is outside the writer fencing guarantee.

The authenticated `GET /member/account/export` and `GET /presenter/export` routes stream larger archives as the same JSON response once the scoped snapshot has committed. A disconnected client can retry the export. Other response limits are independent.

## Member persistence composition

| Existing component | Required PostgreSQL replacement |
|---|---|
| Atomic engine Store | Implemented here; preserve engine canonical bytes and map semantics |
| Member authority | Scoped principal, credential/session revocation and ownership records under the same lock |
| Verified login | Library verification, durable challenge consumption and credential counter/revision checks |
| Enrolment | Invitation and handle records; consumed failed ceremony with staged activation savepoint rollback |
| Mandate bindings | Immutable credential-to-mandate association and current authority checks |
| Operation journal/reviews | Unique operation claims, exact request/review identity and durable outcome reconciliation |
| HTTP admission | Shared database counters plus bounded per-process pending requests; Vercel-controlled peer header |
| Local snapshots/cutover | PostgreSQL-specific import, writer activation and rollback rehearsal; no file-copy substitution |

## Measured boundary

Six real local PostgreSQL integration tests pass: actual engine settlement survives a fresh pool; competing offers respect one daily allowance; a post-settlement exception rolls back; set-time bytes/order/capability lifetime are preserved; stale or disabled writers are refused; and a competing callback waits for the control lock. Removing FOR UPDATE in an isolated copy makes the lock test fail at the early-entry assertion. This is not Neon cloud, Vercel deployment or native-device evidence.

Use Vercel project `voxtech/atarasy-api-dev`, created for this development service, then add Neon through that project's Storage/Marketplace connection. Do not attach one of the five unrelated databases in Vercel: Vox. The API origin remains https://api-dev.vox.delivery. No public API has been deployed yet.

The same six tests subsequently passed on the dedicated Neon branch dev-postgres-foundation-20260913 (br-soft-sound-b3i9xnjm) in project young-pond-73223516, with 20 assertions. The first remote run exceeded Bun's default five-second test timeout in three multi-step fixtures; the rerun used a 30-second test timeout without changing database lock or statement deadlines. Neon connections explicitly use sslmode=verify-full. The default branch was not migrated. This extends database evidence to Neon, not to the unimplemented member API or Vercel runtime. That branch was archived and then deleted on 2026-12-05; the record above is all that remains of it, so a rerun needs a new branch.

## Development HTTP deployment

The public surface remains the six auth routes, scoped member reads and statement-operation routes. Configuration in deployment/config.json pins api-dev.vox.delivery, development environment and RP ID, a five-minute ceremony/operation lifetime, a one-hour session lifetime and 60 requests per peer per minute. Exploration rate 0.2, one reminder and three recovery grace days are explicit development defaults, not a production commercial policy. The dedicated development project uses the Vercel production environment slot.

Run deployment/build.ts with an explicit new isolated output directory (existing output is refused) to bundle the API and write its Vercel configuration. It builds the development target unless given `--target production`. Vercel uses Bun 1.x, Singapore and a 60-second function limit. The entry integrates the pg pool lifecycle, rejects other origins, takes the trusted peer from x-vercel-forwarded-for, and keeps generic errors free of connection details, logging only a fixed, safe reason when startup or a request fails (`deployment/serve.ts`'s `failureReason`). Documented ingress behaviour: https://vercel.com/docs/headers/request-headers. Requests bypassing Vercel are not supported by this entry. The schema/bootstrap command is separate from the deployed bundle and verifies the exact dedicated Neon project ID. Before deploying, compare config.ts/deployment/config.json with the last deployed commit; if the runtime profile changed, rebind the database with `rebind-runtime.ts` first (see MIGRATION_COMMAND.md), then promote.

AASA is published with status 200 and application identifier `83W4J65UE6.dev.atarasy.prototype`. The signed device build, provisioning profile and Associated Domains entitlement were checked on 2026-09-13; direct HTTPS checks confirmed JSON without redirects. Physical-device association and passkey ceremonies remain unverified. No real member principal, invitation, credential or mandate is provisioned by deployment. API availability does not constitute a successful native ceremony.

Member record references are validated in application code under one PostgreSQL deployment lock. They are not relational foreign keys. The primary key prevents duplicate record identities; a PostgreSQL partial unique index additionally prevents two blocking operations for one offer. Staged savepoints restore both map state and write buffers synchronously. The removed-savepoint negative control leaves a passkey after failed activation and is caught by the public registration test.

Local verification now covers 13 tests and 54 assertions. Neon first ran the original 11 tests (48 assertions); two additional tests cover database-enforced operation uniqueness and expired/wrong-challenge assertions. Keep the separate run logs rather than implying one larger cloud run. Native signing, actual member provisioning, workload capacity and a populated-database rollback rehearsal remain separate acceptance work.

## Question 55: the household is the name of its key

Measured 2026-09-16 against merged valence `7dd1781`, on a throwaway local PostgreSQL: **12 of this package's 20 tests failed**. A household's identifier is now `key:` and the base64url SHA-256 of its public key, and a mandate's is that identifier with a label, so the fixtures' `house` and `mandate-1` were refused at `createOffer` with `422 name_is_not_the_key`. The tests carried the old shape; the deployed bundle still built, which is why a build is not evidence here.

Two of the three causes were fixtures: `http.test.ts` now takes the household and mandate the unified fixture derives from its own pair, and `presenter-http.test.ts` derives both from a pair of its own.

The third was the acceptance flow and is a change to the service. `prepareDeviceAcceptance` used to invent `dev_house_<uuid>` and provision a principal with it, and `prepareStatementAcceptance` registered the device's passkey under a mandate's own name. Neither survives: the key a mandate's operations are checked against is the household's, the identifier names it, and that key is the passkey, which does not exist when the invitation is issued. **A principal is now provisioned without a household and adopts one at the first statement**, from the registered credential. `adoptHousehold` runs once, only from unclaimed and only to a name that is the name of a key; both refusals are asserted. After the change: **20 tests pass with 143 assertions**, where before the change the same 20 held 50.

**This package had no mutation scripts and no conformance probe until 2026-09-18**, which is how seven refutation rounds each found a defect under the previous round's fix: every rule they closed arrived with no negative beside it. It has a corpus now.

**The mutation corpus was removed on 2026-09-22** by the founder's decision, with `scripts/mutate.sh` and `scripts/sweep.sh`. The paragraphs below describe what it measured while it existed.

**Two of the fifteen did not start caught, and both are worth knowing.** `gate_restates_the_mandate_form` was the harness's own gap, above. `enrolment_writes_before_the_refusal` was real: swapping the passkey write back in front of the authority's refusal changed nothing observable, because the caller wraps the enrolment in a savepoint and the roll-back hides it. **What is left of that rule is the order, and the order is only visible from inside the store**, so `http.test.ts` now replaces the store's `map` for one run and requires no write to `member_passkeys` when the credential is refused. The engine met the same shape on the same day in `import-atomic.test.ts`.

The corpus covers what the seven rounds closed: the household adoption's three conditions and its key reader, the two writers of a principal's household, the credential a household admits, logout and the unclaimed session, the acceptance step's credential rule, the three halves of `retire`, the enrolment's write order, the read gate's mandate form and the mandate route's path filter.

A refutation pass the same day found six things under that change and one larger than it. **`adoptHousehold` checked the shape of a name and not that the key was this principal's, and checked nothing about who else held it**: two principals adopted one household, and `permitted()` keys a read on the household alone, so that was one read scope. It now refuses a household anybody holds, runs in a transaction, and its comment says what it does not check. **A principal that had not adopted could not end its own session**: `resolveSession` threw, the transport swallowed the throw, and logout answered 204 while the session stayed live for its hour; logout now revokes by the token. **`member-read/gate.ts` held a second copy of the mandate form** that accepted a name no key has, and now calls `householdOfMandate`.

**A seventh round was the first that could not get through the boundary.** It enumerated every writer of the principal, credential and passkey records and measured each one closed, and reported that its remaining findings were behavioural but that **none of them was a confidentiality boundary**. Four are closed here. `retire` revoked rows and left them, so the same device could never enrol again while the tool's own message told the operator to do exactly that; the rows are removed now, and a re-enrolment is asserted. This package's own `PostgreSQL writer fenced` printed as `unknown`, indistinguishable from a bad password, so the store's refusals carry a class and the allow-list has three. `enrolVerifiedPasskey` wrote the passkey before the authority could refuse, which made a refused enrolment's cleanliness a property of its caller's savepoint rather than of the order; the order is right way round now. And the half of `retire` that drops a ceremony opened and not finished had no negative, which is why one is here.

**The seventh round's own conclusion is worth keeping: an eighth pass over this boundary is low value, and a mutation corpus for this package is high value**, because every defect this branch shipped arrived under a rule with no negative beside it.

**A sixth round found the fifth round's defect open through a different door, and the door says where the rule belongs.** Requiring exactly one credential is a check at the instant of the acceptance step, and the route that adds a credential asked nothing about the household, so an enrolment ceremony held open across that step and finished afterwards produced a credential that read the household's session, offer list, offer, settlement statement and mandate terms, all 200, having proved nothing. **`registerCredential` refuses a principal that has a household**, which is the invariant's own layer; `retire` now drops outstanding invitations and half-finished ceremonies as well as credentials; and the printable reasons are an allow-list of two error classes rather than a guess, because guessing from a `code` hid every engine refusal and guessing from the constructor printed the driver's text. Three rules the fifth round shipped had no test and one assertion could not fail while the engine refused first: all four are proven here now, each watched failing.

**A fifth round found that the fourth's own repair had opened something worse, which is the shape every round here has had.** To stop an unused registration bricking the acceptance, the step had stopped requiring the device to be the only credential and asked only that exactly one had signed in. Measured over HTTP: with two enrolled and one signed in, the step ran silently and adopted whichever had signed in, so an invitation used by the wrong party took the household with no refusal, and the other credential then read that household's session, offer list, offer, settlement statement and mandate, all 200, having proved nothing, with nothing able to remove it. It requires exactly one credential again **and** that it has signed, and `retire` now undoes the whole enrolment step rather than the unproven part of it, because a deployment with two signed-in credentials was one no command could leave. The same round found that `ValenceError` carries a `code`, so the error filter added a round earlier printed every engine refusal as unknown, `name_is_not_the_key` included, which is the last thing standing behind the household rule; the filter names the driver now. **Three of the fourth round's new rules had no test**, and each of the three was watched failing before this was written.

**A fourth round closed round three's attack and found three things under it.** The proof and the name were still two facts about two objects: the adoption proved possession of a credential and then named the household from whatever resolver the caller passed, so a genuinely proven credential adopted somebody else's household. **The authority now reads the credential's key through the login that holds it**, bound once at construction, and the adoption takes no key from its caller. The operator CLI printed PostgreSQL's own text, including a role name in an authentication failure, so it now prints only this tool's own reasons. And **a registration that never signed in bricked the acceptance**: the step counted active credentials, so one unused enrolment made it refuse for ever with no command that cleared it. It counts signed-in credentials now, says how many of each there are, and `retire` revokes the unproven ones so another invitation can be issued.

**A third round found what the first two had both stood on: nothing in the chain that ends in a household identifier was signed.** Enrolment runs with `attestationType: 'none'`, so a registered public key is a value the client sends and no signature covers it, and `adoptHousehold` named the household after those bytes. Measured over HTTP: a principal enrolled a second credential carrying another household's public key, whose private half it never held, adopted that household, signed in with its own passkey and read the victim's session, offer list, offer, settlement statement and mandate, all 200. Deleting the uniqueness check had been justified by "two holders of one key are that key", which was never true because no key was proved. **So a credential now carries whether it has ever signed anything**, set where an assertion verifies, and the adoption refuses one that has not. Both halves are asserted, and the assertions were watched failing with the rule removed.

**A second round refuted three of the earlier fixes, and the most useful finding was that one of them had rebuilt what question 55 abolished.** Refusing a household any principal already held made a name a first-come, permanent claim in `member_principals`, enforced on one of the two methods that write that column: a row planted by `provisionPrincipal`, which proved nothing about any key, locked the key's real holder out for the life of the deployment, with no route back, which is `409 identity_exists` by another name. And the half it was written to close stayed open, because the other writer did not consult it: two principals on one household, measured over HTTP, the second reading the first's offer and settlement statement. **The repair is the one the constitution's own reasoning points at.** `adoptHousehold` now takes the principal's credential and a `keyOf` resolver, exactly as `Mandates.record` takes one, and derives the household from the key that principal holds; `provisionPrincipal` refuses a household that is a key's name at all. There is no uniqueness check, on purpose: two principals reach one household only by proving one key, and two holders of one key are that key.

The third round also corrected four sentences in these documents: the operator CLI's bare `catch` printed a fixed line and discarded the reason, so this file named a diagnosis the operator could never see, and it told the operator to clear acceptance entries with a command that does not exist. **`RemoteMandates` still cannot read a mandate from these services**, because `get` needs a member session and `holdsAny`'s route is not in the composition at all; an engine composed against one of them fails closed on every presentation, which is the right direction and is not a hub.

The same round found that the gate fix shipped without a test, so reverting it left 196 tests green for a failure the commit itself called a recurrence; `gate.test.ts` now covers the form. And that **`/_node/mandates/{id}` was unreachable through every composition in the repository**, because both path filters read `[A-Za-z0-9_-]+` and an identifier carries a colon and a full stop, so no household could read its own mandate and `RemoteMandates` read every one as absent. Both filters now admit the identifier and `http.test.ts` reads one raw and percent-encoded.

**The one that outlives this package is the mandate the operator writes.** `Mandates.importMandate` checks no signature, no name and no version, and the household is now the real name of a real device key, so the acceptance flow mints a version 1 that key's holder never signed and can only build a version 2 on top of. The §14 node import route calls the same function, which is question 56's open half. The ceiling written here is one box's price, which is the quantity §16.2 bounds, and **it contains nothing on this service**: no registry is supplied, so every merchant reads as in network and the out-of-network total is always zero, which the second round measured by setting the field to 0 and watching the whole acceptance run. The other three fields are the widest the shape allows and are left so, because a cooling window would stop the acceptance settling, a daily ceiling would stop the second box, and a co-signer is a key nobody holds. **What contains this is that it is a development deployment**, which is a fact about how it is used and not a property of the code. The fix is for the device to record its own mandate with an assertion, which §16.1's `record` already accepts and this service has no route for.

## The second deployment, 2026-09-18

`deployment/identity.ts` names the logical deployment and the three commands that used to repeat the literal now import it. It reads `atarasy_api_dev_2`, and the move is what question 55 costs here: the first deployment holds an acceptance prepared under the old rules, a household named `dev_house_<uuid>` and a mandate named `dev_mandate_<uuid>`, with nine settled boxes and a Vox presenter grant. The current code refuses that household, `statement` cannot prepare another box under it, and `retire` refuses because a statement exists, so that deployment cannot run another acceptance.

**The alternative was to delete those rows**, which the operator procedure used to say. A second id leaves the record of what was done where it is and starts clean. The first deployment was disabled in `atarasy_member.control` rather than removed, and its 149 rows are untouched.

Measured after the deploy: `/auth/session` 401, `/auth/login/options` 200 with a challenge written under the new id, AASA 200 with `83W4J65UE6.dev.atarasy.prototype`, and an engine route 404 `request_unavailable`, which is the restricted composition answering as it should. **No device has enrolled against the new deployment yet**, so nothing here is evidence about a native ceremony.

## Production deployment

[Production](deployment/PRODUCTION.md) is a second target of the same code at `https://members.vox.delivery`, in its own Vercel project and its own Neon project. `deployment/targets.ts` holds both targets; `build.ts` and `bootstrap.ts` take `--target production`; `review-invite.ts` issues the single-use App Review invitation, and the reviewer's own steps do the rest: the first sign-in adopts the household and grants the review shop, and signing the version-1 mandate presents one digital proposal in the same request (`review-proposal.ts` is the operator fallback). The production entry also serves `/privacy` and `/support`. **Production and development share no data, credentials or passkeys**: the Neon projects, the deployment ids and the relying parties all differ. Every command that connects checks the Neon project id and then refuses a database that already holds the other target's deployment.

## Adoption at the first sign-in and the invitation lifetime, 2026-09-23

Two founder decisions, in every environment. **A household is adopted at the first sign-in whose assertion verifies** (`member-adoption.ts`, called by `login.finish` before the session is created): the principal takes the household its credential's key names, the key is registered under that name, and the version-1 mandate is written as a claim for the device to sign. Registration alone adopts nothing, a household another live principal holds is refused, and a later sign-in changes nothing. The claim's defaults and the reason for each are in [PRODUCTION.md](deployment/PRODUCTION.md). **Invitations live `invitationLifetimeMs`, fourteen days**, a configuration value of their own; ceremonies and operations keep `maximumLifetimeMs`. That changed the runtime profile to `atarasy.member-runtime.3`, so **the development deployment needs `rebind-runtime.ts` run immediately before its next promotion**, or it answers 503 on every route; the exact order is in PRODUCTION.md.

## Physical-device acceptance preparation

[Trusted operator procedure](deployment/DEVICE_ACCEPTANCE.md) prepares a separate authentication-only test account. Its helpers are absent from the deployed HTTP entry. **Since 2026-09-16 the `statement` step does create a real household and a real mandate**, because a household's identifier is now the name of a key and the key is the device's own passkey. Preparation itself still creates neither: the principal it makes has no household until that step. The sentence that used to stand here said the flow created neither at all, and was left behind by question 55. See `device-acceptance.test.ts` for the isolated public-registration verification.

## Operational snapshot candidate

[Same-deployment snapshots](OPERATIONAL_SNAPSHOT.md) now preserve all PostgreSQL deployment rows and restore into an absent, disabled candidate with matching schema. They retain digital operation history, incarnation heads and passkey counters. Atomic source freeze now issues a durable ticket and final snapshot; target binding and retire-before-enable activation are implemented and tested with interruption recovery. Abort-before-retirement and subsequent moves with retained history are implemented; routing, operator transport and deployment acceptance remain open.

[Operator migration commands](MIGRATION_COMMAND.md) expose inspection, freeze, in-memory restoration, activation and abort through an explicit plan and dedicated connection environment. They verify persisted runtime configuration and emit redacted summaries; routing and deployed binary attestation remain separate.

The build now emits a runtime manifest. Migration mutations require `ATARASY_MIGRATION_ARTIFACT_DIR` and recompute its complete permitted file inventory against the plan before connecting. This verifies the local bundle, not a running hosted deployment.
