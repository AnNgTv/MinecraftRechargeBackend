# NIGHTMARE TCYT bank payments

## Current behavior
- Base conversion: 10,000 VND = 100 PlayerPoints (10 points per 1,000 VND).
- Recharge bonus: 0% by default.
- Donation bonus: +5%.
- Event bonus: `PAYMENT_EVENT_BONUS_PERCENT`; it applies to both transaction types and is added to the donation bonus (not compounded).
- Orders are stored in MySQL. A verified SePay webhook credits `recharge` payments to the player's website wallet (`nightmare_wallet_accounts`) and records a wallet ledger entry. It does not immediately issue PlayerPoints.
- Players can exchange wallet funds through `POST /api/wallet/exchange`; the fixed rate is 1,000 VND = 10 PlayerPoints. The backend debits the wallet and queues the points command for the Minecraft plugin. If the plugin reports failure, the backend automatically refunds the wallet in the same database transaction that finalizes the failed command.
- `donation` orders retain the existing direct PlayerPoints queue and donation bonus.
- Card recharge remains separate.

## Render environment variables
Set these in the backend Render service Environment. Never put secrets in website JavaScript or commit them.

- `BANK_BIN`: VietQR bank BIN.
- `BANK_ACCOUNT`: receiving bank account number.
- `BANK_ACCOUNT_NAME`: account holder name as accepted by VietQR.
- `SEPAY_ACCOUNT_NUMBER`: same receiving account number reported in SePay webhook payload.
- `SEPAY_WEBHOOK_SECRET`: SePay HMAC-SHA256 webhook secret.
- `POINTS_PER_1000_VND=10`
- `PAYMENT_EVENT_BONUS_PERCENT=0` (set to e.g. `20` during an event; reset to `0` afterwards).

Payments stay disabled until all bank and SePay values above are configured.

## Website wallet
- `GET /api/wallet` returns the available VND balance, lifetime deposits, and recent wallet ledger entries.
- `POST /api/wallet/exchange` accepts an integer `amount` that is at least 1,000 VND and divisible by 1,000. The player must have a Minecraft sync snapshot.
- Exchange requests are queued as approved PlayerPoints commands. A failed command triggers an idempotent wallet refund.
- Wallet funds are separate from the in-game Vault balance and are not spendable in the shop until a future shop checkout flow is implemented.

## SePay webhook
Configure an HTTP POST webhook to `https://minecraftrechargebackend.onrender.com/webhooks/sepay`, with HMAC-SHA256 authentication and the same secret as `SEPAY_WEBHOOK_SECRET`. The backend checks `X-SePay-Timestamp`, `X-SePay-Signature`, inbound transfer type, destination account, unique transaction ID, exact amount, and unique order content.

## Verify after deployment
1. `GET /api/payments/config` should return `enabled: true` only after environment variables are complete.
2. Create a small test order while logged into the website.
3. Confirm the QR amount and transfer content match the order.
4. Make a real low-value test transfer only after checking the receiving account and webhook in SePay.
5. Confirm the order moves from `pending` to `paid`, then `fulfilled` after the Minecraft plugin processes the command.

Do not manually mark orders paid or award points based on screenshots/receipts. If the plugin cannot safely process a command, reconcile it manually before retrying to avoid duplicate credits.
