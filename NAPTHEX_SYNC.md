# NapTheX integration

NapTheX reports a transaction only after its card provider status is explicitly approved and the plugin has dispatched the configured reward commands.

## Endpoint

- Method: `POST`
- Path: `/internal/plugin/napthex/recharges`
- Authentication: `X-Plugin-Key: <PLUGIN_SHARED_KEY>`
- Transport: HTTPS only

Example body:

```json
{
  "request_id": "napthex_<sha256>",
  "username": "ExamplePlayer",
  "telco": "VIETTEL",
  "amount": 50000,
  "transaction_id": "provider-transaction-id"
}
```

The endpoint does not accept or store card PINs or serial numbers. It stores only credited records in `nightmare_card_recharges`, with `source='napthex'` and `status='credited'`. The request ID is unique, so retrying a request does not duplicate a recharge. Reusing an ID with different player/value data returns HTTP 409.

## Plugin configuration

In the NapTheX server config:

```yaml
backend-sync:
  enable: true
  url: "https://minecraftrechargebackend.onrender.com"
  shared-key: "same-value-as-PLUGIN_SHARED_KEY"
```

Keep the shared key private. Do not commit a real key into either repository.

## Consumers

- Website profile totals include NapTheX credited records.
- Recent recharge history includes NapTheX records.
- Recharge leaderboard includes NapTheX records.
- Admin card recharge history includes NapTheX records.
- Discord bot polls pending NapTheX notifications using `DISCORD_BOT_SHARED_KEY` and the configured credit channel.

The backend currently uses its existing MySQL pool and schema. This integration does not connect the Minecraft plugin directly to database credentials.
