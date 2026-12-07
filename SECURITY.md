# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue for a security problem.

Useful details: affected file or commit, steps to reproduce, and the impact you expect (for example "the vault signs a withdrawal to an address that is not in the address book"). Please do not test against other people's accounts or real funds. The deployed service can be exercised in demo mode (a build without `VITE_SERVER_ORIGIN`) or with a mock exchange.

We will acknowledge the report, keep you informed while we investigate, and credit you in the fix unless you prefer otherwise.

## Scope

In scope: the code in this repository (`packages/vault`, `packages/shared`), its build and the reproducibility of the deployed files at https://elysia-aid.github.io.

The AID server is not part of this repository. Reports about it are welcome through the same channel, but its source is not public.

## Known limitations

These are known and accepted for the current version. Reports that only restate them are not treated as new vulnerabilities, but ideas for reducing them are welcome.

### Signing is not cryptographically bound to the passkey biometric

The execution key is a non-extractable WebCrypto `CryptoKey` in IndexedDB. The browser protects the key material, but it does **not** require a passkey or biometric check to use the key. The vault asks for your passkey before signing, but that check is enforced by the vault's own JavaScript.

Consequence: modified JavaScript served from the vault origin (https://elysia-aid.github.io), for example after a compromise of the GitHub organization, its Pages deployment or this repository's release workflow, can sign exchange requests **without your fingerprint**, and it can skip the vault's own limits and address-book checks. It still cannot read the secret key out, so the key cannot be copied and used elsewhere later.

What limits the damage:

- **Vault limits**: per-asset amount limits and allowed symbols, checked before signing. These protect against mistakes and a misbehaving AI or server, not against modified vault code.
- **Server checks and limits**: the AID server forwards a signed request only if it matches an approval request it created (same `params`), within its per-request limit and before the approval expires. Modified vault code alone cannot get arbitrary requests through the server.
- **Exchange IP binding and withdrawal whitelist**: the execution key can be bound to the server's IP address at the exchange, and withdrawals can go only to addresses you registered at the exchange (when the exchange whitelist is enabled). These are enforced by the exchange, not by our code.
- **Public, reproducible builds**: this repository and `release.json` let anyone check that the served files match this source (see [README](README.md#verify-that-the-deployed-vault-matches-this-source)).

A planned mitigation is a separate gate that accepts a request only together with a passkey (WebAuthn) signature over that exact request.

### Other limitations

- **Web delivery**: the browser loads the vault code from the server each time it is opened. A host could serve different files to different users. Checking the served files from your own device (README step 3) is the defense; a public deployment pipeline is planned. That check covers only the paths listed in the manifest: it confirms that `index.html` and the files it loads are the published ones, and does not detect extra paths the host might also serve.
- **Approval session (MEXC only)**: Upbit-style requests always require the passkey. For MEXC, if you enable it, spot orders can be approved with a tap for 5 or 10 minutes (at most 10 orders) after one passkey check. Someone holding your unlocked phone during that window can approve pending spot orders up to that cap. Withdrawals always require the passkey.
- **Entering the key**: when you first paste the execution key, the secret is briefly present in page memory before it becomes a non-extractable key. Enter keys only into a vault build you have verified, and rotate keys rarely.
- **Device compromise**: malware with control of your phone or browser profile is out of scope.
