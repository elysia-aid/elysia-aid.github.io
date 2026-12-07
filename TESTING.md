# elysia AID tester guide

**English** · [한국어](TESTING.ko.md)

You tell an AI what to do, and you approve the moment money moves on your own phone with your fingerprint. Ask Claude "Buy 10,000 KRW of BTC" and the AI prepares an exchange request. The request runs only after you check it in the **vault app** on your phone and approve it with your fingerprint (or Face ID). The AI and the server do not hold the trading key.

> **This test uses a practice account on a virtual exchange.** It is not connected to a real exchange account or real money, and nothing moves to a real exchange or blockchain. Balances, addresses and transaction IDs (txId) are all practice values. You do not need to create exchange API keys: the vault creates a practice key and a test wallet for you. The flow "AI makes a request → you check it on your phone → you approve with your fingerprint" is the same as the real thing.

The vault app is in Korean. This guide quotes each button label in Korean, followed by its meaning, so you can match it on screen. The virtual exchange appears in the app as "가상거래소(테스트)" ("virtual exchange (test)").

To look at the screens before you start, open https://elysia-aid.github.io/#/preview. It walks through every screen with sample data and does not save or send anything.
> **This vault (https://elysia-aid.github.io, GitHub Pages) is separate from the vault at vault.elysia.land.** It has its own AID server, so accounts, passkeys and exchange keys are not shared. If you use vault.elysia.land, you can keep using it; you do not have to move. To try this vault, sign up here with the trial code and register your exchange keys again. In claude.ai, add this vault's connector URL (below) as its own connector; when you connect, the sign-in opens in the vault ("패스키로 로그인", "sign in with a passkey").

## How one request travels

```
You ──"Buy 10,000 KRW of BTC"──▶ AI (Claude) ──① request──▶ AID server ──② notify──▶ Vault on your phone
                                                                                    │ ③ check + fingerprint
Virtual exchange ◀──⑤ re-check, then send── AID server ◀──④ signs exactly what you saw──┘
```

1. **Request**: when you ask, the AI calls the AID server's tools to prepare a request. Before that it shows the fee and the amount you will receive and asks whether to proceed.
2. **Notify**: the server sends your phone only a "new request" notification. The notification contains no amounts or addresses.
3. **Check and fingerprint**: the vault app decodes the request itself and shows the asset, amount or quantity, destination, fee and time left. You read it and use your fingerprint.
4. **Sign**: the vault signs exactly what you saw and sends the signature back. If the request is outside the limits you set in the vault, it does not sign.
5. **Send**: the server checks that the signed request matches the approved one, then sends it to the exchange.
6. **Result**: the AI tells you the result in the chat. An approval request expires if you do not act on it within about 5 minutes.

## What is stored where

| Item | Where | Notes |
|---|---|---|
| Exchange execution key (trade, withdraw) | This phone only | Stored inside the vault app in a form that cannot be exported. The server, your PC and the AI cannot see it. This test uses a practice key the vault creates |
| Vault limits | This phone only | Your per-request maximum for each asset. The vault refuses to sign anything above it |
| Address book (destination wallets) | Original on the phone, copy on the server | Withdrawals can only name an address book label. The AI cannot add a new address. A test wallet is already in it for this test |
| Login passkey | Phone | The key you use with fingerprint or Face ID. The server only has the public key to verify it |
| Account and approval history | AID server | Records who approved what and when. Keys and secrets are never recorded |

## What you need

- One phone (Android Chrome or iPhone Safari) with fingerprint or Face ID turned on.
- One PC (you add the connector on claude.ai in a desktop browser).
- One claude.ai account.
- **Public trial link**: https://elysia-aid.github.io/#/join/VS8XQ-GUWNK
  - Trial code `VS8XQ-GUWNK`. It is a shared code anyone can use, for up to 100 sign-ups until December 31, 2026. One network (IP address) can create up to 5 accounts per hour.
  - When the cap is reached or the period ends, sign-up says the invite code is invalid or expired. If the operator gave you a personal invite link, you can use that instead.

## Get started (about 10 minutes)

| # | Where | What to do |
|---|---|---|
| 1 | Phone | Open the trial link above (or your personal invite link) → **Add to Home Screen**. iPhone: Safari Share button (square with an up arrow) → Add to Home Screen → Add. Android: Chrome menu (⋮) → Add to Home screen (or Install app). **From then on, open the vault only from the AID vault icon on your home screen** |
| 2 | Phone vault | "가상거래소(테스트)로 시작하기" (Start with the virtual exchange) → enter a name → "초대 코드로 계정 만들기" (Create account with invite code) → fingerprint. The code fills in automatically. If it is empty on iPhone, copy it with the copy button on the invite screen and paste it, or type `VS8XQ-GUWNK` |
| 3 | Phone vault | The address book already has a test wallet, so tap "다음" (Next) → "가상거래소(테스트) 테스트 키 사용" (Use the virtual exchange test key) → keep the default limits and tap "다음" (Next) → save |
| 4 | Phone vault | On the completion screen, tap "알림 켜기" (Turn on notifications) |
| 5 | PC | Open "AI 연결 방법 보기" (How to connect an AI) on the completion screen, keep it on your phone, and follow it to add the connector in claude.ai on your PC (see "Connect claude.ai" below) |
| 6 | Phone vault | Tap "연결 확인" (Check connection). When the home screen shows "연결된 AI: Claude" (Connected AI: Claude), you are ready |

If you get stuck, ask Claude **"How do I start with elysia?"** It tells you the one next step, with a link into the vault.

## Connect claude.ai (the hardest step)

1. On your PC, claude.ai → your name (bottom left) → **Settings** → **Connectors**
2. At the bottom, **Add custom connector** → name `elysia AID`, URL `https://aid.dev.elysia.land/mcp` → **Add**
3. Click **Connect** next to elysia AID → in the login window, sign in with a passkey
4. If your PC has no passkey, choose **Use another device** (or "phone or tablet") → scan the QR code on the PC with your phone camera → fingerprint. If several accounts appear, pick the account name shown on the vault home screen
5. Check that the **account code** on the consent screen (4 letters, for example `PDAS`) matches the large account code on the vault screen → **Allow**
   - **If the codes differ**: do not allow. Choose to sign in with a different account → sign in with this phone as in step 4
6. When you are back in claude.ai you are done. Tap "연결 확인" (Check connection) in the vault, and make sure elysia AID is turned on in the tools menu under the chat box. Once connected, the same connector also works in the Claude mobile app.

## First things to ask

Try them in order. Prices and amounts are in Korean won (KRW), and markets look like `KRW-BTC`.

| Ask Claude | Type |
|---|---|
| What is the BTC price? | Read only · no approval |
| Show my virtual exchange balance | Read only · no approval |
| Buy 10,000 KRW of BTC | Spot buy · approve on phone |
| Send 0.01 ETH to my test wallet | (Optional) Withdrawal · approve on phone |
| What are my vault limits? | (Optional) Fingerprint on the phone, then send |

- For any request that moves funds, Claude first asks you to confirm, showing the fee and the amount you will receive. Reply "proceed", a notification arrives on your phone, and after you check the request in the vault and use your fingerprint you see the approval complete. Every virtual exchange order and withdrawal asks for your fingerprint each time.
- When you ask for your vault limits, the vault list shows a request from the AI to read your limits. Open it with your fingerprint, check the values it will send, then send or reject it. Keys and the address book are never sent.
- If Claude refuses because it thinks this is a mock connector and it cannot place orders, open the vault home screen, find the tips for talking to Claude, tap the item about this refusal, copy the sentence it shows and send it to Claude as is. Or restart from the connector menu with **elysia 시작하기 / elysia 현물 주문 / elysia 출금** (start / spot order / withdraw), in apps that support it.

## What to check on the approval screen

- **What**: the asset, amount or quantity, and buy or sell. It should match what you said in the chat.
- **Where to**: for a withdrawal, the destination name, full address and network. It should be an address from your address book.
- **How much**: the fee and the amount you will receive. They should match what the AI told you.
- **Until when**: the time left. After it runs out the request expires and you need to ask again.

If anything looks wrong, tap **reject**. A rejected request does not run, and Claude tells you it was rejected.

## Two limits

A request runs only if it passes **both** limits below. The vault's limits screen shows the same picture.

| | ① What the AI may request | ② What your phone allows |
|---|---|---|
| Where | AID server | Vault on this phone |
| Set by | The operator (now $100 per request, $300 per day) | You (maximum per request for each asset) |
| If exceeded | The request never reaches your phone. Claude says the server per-request limit was exceeded | The phone refuses to sign and rejects it automatically. Claude says the phone vault did not sign because it does not match its own policy |
| Korean won | Converted to US dollars at a fixed rate | Compared in KRW as is |

When you buy by amount (KRW) the vault checks your KRW limit. When you sell or withdraw by quantity it checks the limit for that coin.

## Troubleshooting

| Symptom | What to do |
|---|---|
| On iPhone, opening the home screen icon says there is no vault | You created the vault in Safari. On iPhone, Safari and the home screen app have separate storage. Register again from the home screen icon |
| No notifications | Vault settings → turn on notifications → send a test notification. On iPhone, notifications only work in the home screen app. Without a notification, open the vault app and the request is in the pending list |
| Claude works, but the vault home screen shows no connected AI | Your PC signed in with a different account. In claude.ai Settings → Connectors, disconnect elysia AID → connect again → choose "Use another device" and pick this phone → check the account code on the consent screen |
| The account code on the consent screen differs from the phone | **Do not allow.** Sign in with a different account → sign in with this phone |
| After scanning the QR code, several accounts appear on the phone | Pick the account name shown on the vault home screen. You can rename the account in vault settings to tell them apart. Delete unused passkeys in your password manager |
| Claude refuses, saying it is a mock connector and cannot order | Copy the suggested sentence from the vault home screen and send it, or restart with **elysia 시작하기** (start) in the connector menu |
| Claude says it is not connected | Turn on elysia AID in the tools menu under the chat box. Also tap "연결 확인" (Check connection) in the vault |
| After signing in, the vault says this account is already connected to another vault app | A vault app for this account exists elsewhere (another phone, or Safari versus the home screen app on iPhone). If you have a vault app you normally use, cancel and open that one. Switching disconnects the other app |
| The vault home screen says this phone's vault was disconnected | Someone signed in to the same account elsewhere. To keep using this phone, reconnect it and sign in with your passkey. If it was not you, reconnect and tell the operator |
| Claude says the phone vault did not sign because it does not match its own policy | You went over ② what your phone allows. Lower the amount or quantity, or change the limits in vault settings |
| Claude says the server per-request limit was exceeded | You went over ① what the AI may request (in US dollars), so the request never reached your phone. Lower the amount |
| The vault is gone (app reinstalled, storage cleared) | On the vault start screen choose to register again. The virtual exchange works right away without issuing keys |
| Anything else | Vault settings → troubleshooting → open the diagnostic information and send a screenshot of the whole screen to the operator. Keys never appear on that screen |

> Never paste **keys, passwords or seed phrases** into an AI chat. The operator will never ask for them.

## Feedback we would like

- How long each step took and where you were stuck the longest
- What you first said to Claude, and whether its answers were easy to follow
- Whether the approval screen made it clear what you were approving
- Whether the two-limits picture made sense
- Whether the phone approval step felt reassuring or tedious
- What would worry you about connecting a real exchange account
