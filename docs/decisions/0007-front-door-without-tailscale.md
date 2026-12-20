# 0007 A front door without Tailscale

Status: Accepted 2026-12-18 (hub-uqrf8). Shipped: owner-key approval,
`BEADS_FRONT_DOOR=proxy`, private CA and passkeys (see History).

## Decision

- Tailscale stays the default front door. A hub with no new settings behaves
  exactly as before: deploy checks the tailnet name, `/admin` answers only on
  `serve.sock` and trusts `Tailscale-User-Login`.
- An operator may choose `BEADS_FRONT_DOOR=proxy` in `deploy.env`: their own
  reverse proxy (Caddy is the documented profile) terminates TLS on the same
  ports, 443 and 10000. Keeping the ports keeps the pinned installer and its
  approval-link check unchanged.
- A proxy front door requires `"approval": "owner-key"` in `enroll.json`. The
  owner signs in to `/admin` with a 256-bit key they hold; the hub keeps only
  its SHA-256 digest. Sign-in sets a 12-hour `__Host-` cookie (Secure, HttpOnly,
  SameSite=Strict) signed with a per-process key. Owner-key mode never reads the
  Tailscale header. Deploy refuses a proxy front door with header approval.
- Public ingress stays opt-in. The proxy profile forwards only `/admin*` and
  `/approve/*` on 10000. Core, Dolt and household stay on loopback; 18133's CLI
  and automation routes get no proxy route.

## Where Tailscale is load-bearing (main at 5337ab4)

| Place                                                                | Replacement                                                    | Slice |
| -------------------------------------------------------------------- | -------------------------------------------------------------- | ----- |
| `hub/deploy.sh` 47-60: `tailscale status` must match the host        | `BEADS_FRONT_DOOR=proxy` skips it                              | 1     |
| `hub/enroll.js` 382-406: socket-only, `Tailscale-User-Login` = owner | Owner key and session cookie; TCP allowed in that mode         | 1     |
| `hub/units/*` `--allowed-host ${BEADS_EXPECTED_HOST}`                | None needed: any DNS name works                                | -     |
| Runbook: `tailscale serve` 10000/10443, `tailscale funnel` 443       | Caddy profile with automatic TLS                               | 1     |
| TLS: certificates come from Tailscale                                | Caddy ACME; custom CA option for `bdh`, the installer and `bd` | 2     |
| `scripts/install.sh` 17, `hub/public.js` 460-462, `docs/client.md`   | Copy that names the operator's front door, not Tailscale       | later |
| `X-Forwarded-For` trust (runbook 264) for per-network enrol limits   | Caddy replaces it for untrusted clients by default; documented | 1     |
| Owner login is a Tailscale identity                                  | Passkey (WebAuthn), owner key as recovery                      | 3     |

## Threat model for public approval

- Anyone on the internet can reach the sign-in form. The key is 256 random bits,
  compared in constant time against its digest; five wrong keys in a minute
  block that address for a minute. There is no global lockout, so a flood cannot
  lock the owner out.
- The session cookie cannot be forged without the per-process key, expires after
  12 hours, and dies on restart. Form posts still need the exact
  `https://<host>:10000` origin, and the CSP forbids framing.
- A proxy copies client headers. That is why owner-key mode ignores
  `Tailscale-User-Login` and why deploy refuses `proxy` with header approval.
  `X-Forwarded-Host` is a routing check, not authentication.
- Approval still shows the 12-character code to match on the requesting device.
- Accepted risk: a leaked key gives an attacker the owner's approval page until
  the owner rotates the digest and restarts automation. A phishable shared
  secret is weaker than a tailnet identity; passkeys close that gap.
- Where 10000 can stay on a LAN or WireGuard, restrict it with `remote_ip`.

## Private CA (slice 2)

A homelab hub behind Caddy's internal CA or step-ca, on a `.lan` name, needs
clients that trust that CA without turning off verification and without the
system trust store.

- The owner gives each client two things out of band: the CA certificate file
  and its SHA-256 (`sha256sum root.crt` on the hub host). The installer takes
  them as `BEADS_HUB_CA` and `BEADS_HUB_CA_SHA256`. A CA without a pin, or one
  that does not match, stops the install before anything reaches the hub.
- The installer saves the CA as `~/.config/beads-hub/ca.pem` (0600). Every hub
  request from the installer, `bdh`, self-update and `bdh unclaim` adds
  `curl --cacert` with that file. `bd connect --ca-file` records it in bd's
  sidecar, and bd then trusts only that file for the hub. GitHub downloads keep
  the system store.
- No saved CA means no new flags: publicly trusted and Tailscale hubs behave as
  before. The installer bytes change, so each client self-updates once.
- `--cacert` and bd's `ca_file` replace the default roots for hub traffic, so
  the CA cannot vouch for other hosts, and a hub moving to a public certificate
  needs `ca.pem` removed and a reinstall.
- `scripts/join.sh` and the cloud hook take the same two variables and the same
  pin check, and send nothing on a missing or wrong pin. `join.sh` uses the
  checked copy for its one request. The cloud hook downloads the installer with
  the checked copy and hands that copy to the installer, which saves it.

Accepted risk: the pin only proves the file is the one the owner sent. Rotating
the CA means sending every client the new file and pin.

## Passkey sign-in (slice 3)

The owner key is a shared, phishable secret. Owner-key hubs now also accept a
passkey on `/admin/login`.

- Registering a passkey needs a session started with the owner key. A passkey
  session can approve and administer, but cannot add or remove passkeys, so a
  stolen passkey session cannot plant a lasting credential. The key stays as
  recovery.
- Credentials (id, public key, sign count) live in `passkeys.json`, mode 0600,
  in the operator config directory. Nothing goes in the repository.
- Sign-in uses a single-use, server-issued challenge that expires in two
  minutes. The hub checks the rpIdHash against the hub host, the exact
  `https://<host>:10000` origin, type `webauthn.get`, the user-present flag, the
  signature over `authData || sha256(clientDataJSON)`, and that a non-zero
  counter increases. A failed passkey counts toward the same per-address limit
  as a wrong key. Success sets the same 12-hour cookie, which records the
  method.
- ES256 and Ed25519 only, decoded with a minimal CBOR reader on `node:crypto`;
  no new runtime dependency. Attestation is `none` and not verified: the owner
  key session is what vouches for a new passkey.
- Accepted risk: user verification is requested, not required, so a security key
  without a PIN signs in on touch alone. Synced passkeys report a zero counter,
  so clone detection only works for authenticators that count.
- Tailscale hubs are unchanged: no passkey routes, no script on owner pages.

## Rejected

- Serving the CA or its pin from the hub (`/join`, `/install`): the client would
  fetch it over the TLS it cannot yet verify, which is trust on first use.
- `SSL_CERT_FILE` or `CURL_CA_BUNDLE`: process-wide, so the private CA could
  vouch for GitHub and any other host the client calls.
- The system trust store: needs root, and every other program would trust the CA
  too.

- Letting a proxy inject `Tailscale-User-Login`: owner identity becomes whatever
  the proxy says, and one misconfiguration is an auth bypass.
- A one-time code printed on the host console for each approval: it needs SSH
  per approval, which is worse than the key for a phone-only owner.
- New ports: the installer pins `:10000`.

## Revisit if

- Passkeys prove reliable on the owner's devices: consider refusing owner-key
  sign-in except for adding a passkey.
- A second approver is needed (hub-8of83): keys per approver, not one shared.

## History

- 2026-12-18 (hub-acpi7) Private CA: a pinned, operator-supplied CA file for the
  installer, `bdh` and `bd`, scoped to hub traffic.
- 2026-12-19 (hub-f3rsf) The same pinned CA for `scripts/join.sh` and the cloud
  hook.
- 2026-12-19 (hub-o71od) Passkey sign-in for owner-key hubs; the owner key stays
  as recovery and is required to add or remove a passkey.
- 2026-12-19 (hub-a9xbb) Checked end to end on a fresh runner with Caddy's
  internal CA (`Front door` workflow). Caddy sends `X-Forwarded-Host` as
  `<host>:10000` and replaces client `X-Forwarded-Host` and `X-Forwarded-For`,
  as assumed above.
