# Member host move

Development and production deployments suspend member-facing host move. The export, import and retirement endpoints return `503 host_move_suspended`. Existing members can still export their own account, use the normal recovery ceremony, leave when eligible, and cancel an abandoned move with `POST /member/host-move/:id/cancel` and an empty JSON object. Cancellation requires the owning household's session.

## Recovery containment

An archive carried by a member cannot transfer host shares, recovery configurations, history or keys. The receiving runtime rejects archives with non-empty recovery sections before processing any other record. A source household with an active recovery configuration or unresolved recovery request needs an operator-assisted transition. Recovery keys on a receiving host must be registered with the owner's normal passkey proof.

The non-recovery move requires explicit `hostMoveTrust` when composing the service. It supplies an Ed25519 signing key and pinned Ed25519 public keys keyed by exact HTTPS peer origin. Production and development entry points have no such policy. Recovery transfers also need recipient-bound confidential transport for host shares and independently authenticated recovery keys before release.

If a previous hosted build allowed these routes, use restricted access to check which artifact was live and review historical export/import metadata. Identify affected recovery epochs and verify any keys established by import against the owner's independent proof. If exposure is established, rotate affected recovery material with the household and assess re-encryption of historical ciphertext. Keep archive bodies, host shares and keys out of incident logs and reports.

## Trusted test flow

The source returns a `NodeExport` and opaque private-node records, with an empty recovery section. The `sourceProof` signs the digest of the exact archive bytes, including both origins, the household, the move ID and its issue time. The import must carry that proof. There is one live move per household, and a draft expires after the configured ceremony lifetime. The target validates the engine archive and dependencies and rolls back any import that leaves an active offer behind. The member re-encrypts private envelopes for the target and supplies matching IDs, revisions and timestamps.

After the target has persisted its records, it returns a WebAuthn assertion and a `targetProof` from the pinned target key over the receipt. The source verifies both proofs and requires a second source-origin assertion before revoking access there. The tests provision the same synthetic credential at two HTTPS origins. A real device enrolment/migration flow needs separate validation.
