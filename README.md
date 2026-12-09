# elysia-aid-vault

**English** · [한국어](README.ko.md)

Source code of the **elysia AID passkey vault**, a phone PWA that holds your exchange execution key (Upbit or MEXC) and signs only the requests you approve.

- Deployed at: https://elysia-aid.github.io
- Screen preview, no sign-up needed: https://elysia-aid.github.io/#/preview
- Build manifest of the deployed files: https://elysia-aid.github.io/release.json
- License: [Apache-2.0](LICENSE)
- Security policy and known limitations: [SECURITY.md](SECURITY.md)
- Enclave measurements the vault may seal to, with build records and reproduction steps: [enclave/README.md](enclave/README.md)

> **Current public test: virtual exchange, no real money.** The deployed service runs against an Upbit-style *virtual exchange*, shown in the app as "가상거래소(테스트)" (virtual exchange, test). Balances, addresses and transaction IDs are test values. Nothing is sent to a real exchange or blockchain. The approval steps (review on your phone, fingerprint or Face ID, signature) are the same as they will be with a real exchange.

## What it is

elysia AID lets an AI assistant (for example Claude, through a plugin) prepare exchange actions such as "buy 10,000 KRW of BTC" or "withdraw to my *Main wallet* address" on your behalf. The AI and the AID server never hold your execution key. Every action that moves funds becomes an *approval request* that you review and sign in this vault on your phone.

```
You ──"buy 10,000 KRW of BTC"──▶ AI assistant ──plan──▶ AID server ──approval request──▶ Vault (your phone)
                                                                                         │ review + passkey
Exchange ◀──signed request (re-checked by the server)── AID server ◀──signature───────────┘
```

| Package | Contents |
|---|---|
| `packages/vault` | The vault PWA (Vite). Runtime dependency: `zod` only |
| `packages/shared` | Approval request model, query building, WebCrypto signers (Upbit HS512 JWT, MEXC HMAC-SHA256), vault policy checks. Runs in the browser and in Node |

This repository contains only the vault and the shared library. The AID server is not part of this repository.

## Try it

There are three ways, from quickest to most complete. The app's screens are in Korean; the steps below name each button by what it does.

### 1. Look at the screens (1 minute, nothing to install)

Open https://elysia-aid.github.io/#/preview on a phone or desktop browser. It walks through the main screens (start, onboarding, home, approval list, approval detail, settings) with sample data. No passkey, no account, and nothing is saved or sent.

### 2. Run the vault locally in demo mode (5 minutes)

Requirements: Node 20 or newer, pnpm via Corepack.

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm --filter @elysia-aid/vault dev
```

Open the address Vite prints (for example `http://localhost:5173`). A build without `VITE_SERVER_ORIGIN` runs in **demo mode**: there is no server, approval requests are created inside the browser from the home screen's demo card, and signatures are only displayed, never sent. You need a passkey-capable browser (current Chrome, Safari or Edge with a fingerprint, Face ID, PIN or a phone nearby).

Things to try in demo mode:

1. Tap the main start button (start with the virtual exchange), create the vault with a passkey, and use the virtual exchange test key.
2. On the home screen, create a demo buy, sell or withdrawal request.
3. Open the request, check the values, and approve it with your passkey. The vault shows the query it built and signed.
4. Change the vault limits in settings and create a request above them: the vault refuses to sign.

### 3. Use the hosted test service with an AI assistant (about 10 minutes)

The hosted service (vault + AID server + virtual exchange) is open to anyone during the test with the public trial code **`VS8XQ-GUWNK`** (up to 100 sign-ups, until December 31, 2026): open https://elysia-aid.github.io/#/join/VS8XQ-GUWNK on your phone. Follow the full step-by-step **[tester guide](TESTING.md)** ([한국어](TESTING.ko.md)): setup, connecting claude.ai, what to ask first, the two limits, and troubleshooting. In short:

1. **Phone**: open the trial link (or a personal invite link from the operator), add the vault to the home screen (iPhone: Share → Add to Home Screen), and open it from the home screen icon from then on.
2. **Phone vault**: enter a name, create the account with the invite code, and confirm with your fingerprint or Face ID.
3. **Phone vault**: use the virtual exchange test key, keep the default limits, save, and turn on notifications.
4. **PC**: follow *How to connect an AI* on the vault's completion screen to add the plugin in claude.ai. On the consent screen, check that the **account code** matches the code on the vault home screen.
5. **AI app**: ask "What is the BTC price?" first (no funds move), then "Buy 10,000 KRW of BTC". Confirm the AI's plan, approve on your phone, and the AI reports the result.

Every Upbit-style request asks for your passkey each time; there is no tap-only approval for it.

## Threat model (summary)

What the vault is designed to guarantee:

1. **The execution key lives only on your phone.** When you enter it, it is turned into a non-extractable WebCrypto `CryptoKey` and stored in IndexedDB. From then on no code, including this app, can read the secret back; it can only ask the browser to sign with it.
2. **The vault signs what it shows you, not what the server sends.** For each approval request the vault validates the structured `params`, displays them, checks its own policy, and builds the exchange query itself. It never signs a query string received from the server.
3. **Withdrawals go only to address-book entries.** Requests refer to an address by its label. The vault resolves the label from its own address book (the original copy, stored on the device) and refuses unknown labels.
4. **Local limits.** The vault enforces your own per-asset amount limits and an allowed symbol list before signing. For Upbit-style requests the limit is the KRW total for buys and the coin amount for sells and withdrawals.
5. **Biometric step per approval.** Opening the vault for an approval requires your passkey (fingerprint / Face ID). Upbit-style requests always require it. For MEXC only, an optional *approval session* (off by default, 5 or 10 minutes, at most 10 orders, spot orders only) lets you approve further spot orders with a tap; withdrawals always require the passkey.
6. **No third-party code at runtime.** No external scripts. The build ships a strict Content Security Policy as a `<meta>` tag: `default-src 'none'`, scripts and styles from the vault origin only, `connect-src` limited to the vault itself and the AID server origin.

Outside the vault, the AID server re-checks every signed request against the approved `params` before forwarding it to the exchange, and applies its own per-request limit (in USD). These server checks are not verifiable from this repository.

What the vault does **not** protect against is described in [SECURITY.md](SECURITY.md#known-limitations). In short: if someone can serve modified JavaScript from the vault origin, that code can sign without your fingerprint. This is why there are vault limits, server limits and the exchange withdrawal whitelist, and why this source is published with reproducible builds.

## Build and test

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm test        # shared unit tests + vault tests in headless Chromium (Playwright)
pnpm build       # packages/vault/dist (demo mode: no server, nothing is sent)
```

If Playwright has no browser yet: `pnpm --filter @elysia-aid/vault exec playwright install chromium`.

Production build with manifest:

```sh
VITE_SERVER_ORIGIN=https://aid.dev.elysia.land pnpm release
# -> packages/vault/dist and packages/vault/dist/release.json
```

`pnpm release` refuses to write `release.json` if the working tree has uncommitted changes.

## Verify that the deployed vault matches this source

`release.json` lists the SHA-256 of every deployed file and a `manifest_sha256`: the SHA-256 of the lines `"<sha256>  <path>\n"` (the `sha256sum` format) for all files, sorted by path. `release.json` itself and `csp.txt` are excluded. The build is reproducible: the bundle contains only the short commit id, no timestamps, and the same commit and settings produce the same files on different machines and Node versions.

The `commit` in `release.json` is the commit of **this repository** the deployed files were built from: https://elysia-aid.github.io is built and deployed from this repository (GitHub Actions `.github/workflows/pages.yml` builds a version tag, publishes a build provenance attestation for every served file, and deploys to GitHub Pages; we do not use a custom domain, so the files are served by GitHub to everyone alike). Changes are made in a private development repository and exported here; each export commit names its private source commit in its message.

1. Read the deployed manifest:
   ```sh
   curl -s https://elysia-aid.github.io/release.json > deployed.json
   ```
2. Build the same commit in a directory **outside any git repository**, so the build uses `BUILD_COMMIT` instead of a local commit id (if any parent folder is a git repository, the build picks up that repository's commit and the manifest will not match):
   ```sh
   git checkout <commit from deployed.json>
   VERIFY_DIR="$(mktemp -d)"
   git archive HEAD | tar -x -C "$VERIFY_DIR"
   cd "$VERIFY_DIR"
   git rev-parse --git-dir 2>/dev/null && echo "inside a git repository: choose another directory"
   pnpm install --frozen-lockfile
   cd packages/vault
   BUILD_COMMIT=<commit from deployed.json> VITE_SERVER_ORIGIN=https://aid.dev.elysia.land pnpm exec vite build --emptyOutDir --outDir ../../verify-dist
   BUILD_COMMIT=<commit from deployed.json> node scripts/release-manifest.mjs --dist ../../verify-dist
   ```
   The last command prints `manifest <sha256>`. It must equal `manifest_sha256` in `deployed.json`.
3. Do not trust `release.json` alone; it is served by the same host. Hash the files that are actually served and compare them with your local build:
   ```sh
   cd ../../verify-dist
   for f in $(node -e 'for (const p of Object.keys(require("./release.json").files)) console.log(p)'); do
     printf '%s  %s\n' "$(curl -s "https://elysia-aid.github.io/$f" | shasum -a 256 | cut -d" " -f1)" "$f"
   done > served.sha256
   shasum -a 256 -c served.sha256
   ```
   Every line must say `OK`. Run this from the device and network you actually use if you are concerned about targeted delivery.

## Notes on source comments

Most source comments are written in Korean. Some refer to the private design document by section or decision ID. Short meanings:

| Reference | Meaning |
|---|---|
| `design-v1` flow 1 / flow 2 | Onboarding / approval flow of the design document |
| Rule 3 (`CLAUDE.md`) | The vault displays values from `params` and builds the query itself; it never signs a server-provided string |
| D3 | One vault per device; the server stores no vault data, not even ciphertext |
| D7 | Read-only exchange key (balances only), sent once to the server for encrypted storage; never kept in the vault |
| D9 | The server keeps a public copy of the address book only to resolve labels; the vault holds the original |
| D13 | Approval session (tap to approve spot orders for a short time; MEXC only) |
| D16 | Optional sharing of vault limits with the AI, one request at a time |
| M1–M3, A-4, B2, B4-1, B5 | Internal milestone names |
| `legacy` | The earlier local implementation; shared test vectors were generated with it |
| `mock-upbit` | The Upbit-style virtual exchange used in the current public test |

This repository is exported from the private development repository without history.
