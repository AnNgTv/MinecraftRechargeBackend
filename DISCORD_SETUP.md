# NIGHTMARE TCYT Discord Bot Setup

The Discord bot runs as a **separate Render Web Service** from the MinecraftRechargeBackend API. The backend continues to serve the website and Discord OAuth/API routes; the bot service connects to Discord Gateway and exposes a small authenticated HTTPS relay for support ratings.

## 1. Create the Discord application

1. Open https://discord.com/developers/applications and create an application named NIGHTMARE TCYT.
2. In OAuth2, add this exact redirect URL:
   `https://minecraftrechargebackend.onrender.com/api/discord/callback`
3. In the Bot page, add a bot user and store its token only in the bot service environment as `DISCORD_BOT_TOKEN`. Never paste the token into chat, GitHub, or this file.
4. Enable **Server Members Intent**. This is used for welcome events and periodic role synchronization.
5. Invite the bot with OAuth2 scopes `bot` and `applications.commands`. Grant View Channels, Send Messages, Embed Links, Read Message History, and Manage Roles. Keep the bot's highest role above the verified and rank roles it manages.

## 2. Render services and environment

Keep the existing `MinecraftRechargeBackend` web service for the API and OAuth callback. Create a separate **Web Service** named `nightmare-discord-bot` from the same repository and branch. It must be a Web Service, not a Background Worker, because the backend sends support-rating events to its HTTPS relay.

For the bot worker:
- Build command: `npm ci`
- Start command: `npm run start:discord`
- Health check path: `/health`

Configure the backend and bot service with the same `DISCORD_BOT_SHARED_KEY`. Keep all secrets in Render Environment, never in the repository.

Required bot worker variables:
- `DISCORD_BOT_TOKEN`: bot token from the Developer Portal.
- `DISCORD_BOT_SHARED_KEY`: random secret shared with the backend.
- `DISCORD_API_BASE`: `https://minecraftrechargebackend.onrender.com`.
- `DISCORD_BOT_SERVICE_URL`: the public HTTPS URL of this bot Web Service, for example `https://nightmare-discord-bot.onrender.com`.
- `DISCORD_GUILD_ID`: NIGHTMARE TCYT server ID.
- `DISCORD_STAFF_ROLE_IDS`: comma-separated IDs of staff roles allowed to approve credit requests.
- `DISCORD_VERIFIED_ROLE_ID`: role granted after account linking.
- `DISCORD_WELCOME_CHANNEL_ID`: optional welcome channel ID.
- `DISCORD_CREDIT_CHANNEL_ID`: channel for pending credit request notifications.
- `DISCORD_SUPPORT_URL` (or `DISCORD_SUPPORT_PAGE_URL`): `https://anngtv.github.io/nmtcyt.github.io/support/`.
- `DISCORD_RANK_ROLE_MAP`: JSON mapping exact Minecraft rank names to Discord role IDs, for example `{"vip":"111111111111111111","mvp":"222222222222222222"}`.

Backend-only OAuth variables:
- `DISCORD_CLIENT_ID`
- `DISCORD_CLIENT_SECRET`
- `DISCORD_REDIRECT_URI`: `https://minecraftrechargebackend.onrender.com/api/discord/callback`

Generate a new shared key privately and set the exact same value in both services. Do not reuse the Discord bot token as the shared key.

## 3. Current bot commands

- `/ping`: bot health response.
- `/verify`: opens the website page where the Minecraft account owner starts Discord linking.
- `/sync`: refreshes the caller's verified and rank roles.
- `/credits`: staff-only view of pending credit requests.
- Pending credit requests are posted to the configured credit channel with approve/reject buttons. Staff role IDs are checked again on every action.

Support ratings are forwarded through the bot service's authenticated `POST /internal/support-feedback` endpoint. The backend uses `DISCORD_BOT_SHARED_KEY` as `X-Discord-Key`; keep the key identical on both services.

Ticket handling and wider moderation tools are intentionally not enabled until the website ticket system and staff permissions are finalized.

## 4. Hosting limitation

A Background Worker avoids relying on the website's HTTP request lifecycle, but availability still depends on the Render plan and service health. A free web service that sleeps is not a reliable 24/7 Discord Gateway host.
