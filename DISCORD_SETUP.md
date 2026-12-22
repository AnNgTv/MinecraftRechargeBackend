# NIGHTMARE TCYT Discord integration

The Discord Gateway runs in the existing dedicated Render service **`nightmare-discord-bot`**, repository `AnNgTv/discord-bot`. The MinecraftRechargeBackend remains responsible for Discord OAuth linking, player lookups, staff security events, and website APIs. Do not start a second Gateway client with the same token in the backend service.

## 1. Existing bot service

Keep the existing Render service connected to:
- Repository: `https://github.com/AnNgTv/discord-bot`
- Build command: `npm install`
- Start command: `npm start`
- Health endpoint: `/health`
- Public URL: `https://nightmare-discord-bot.onrender.com`

The bot service already exposes the authenticated `POST /internal/support-feedback` relay used by the website. It validates the shared key and configured feedback channel before sending the rating embed.

## 2. Environment variables

On the **MinecraftRechargeBackend** Render service:
- `DISCORD_BOT_SHARED_KEY`: random shared secret.
- `DISCORD_BOT_SERVICE_URL=https://nightmare-discord-bot.onrender.com`
- `DISCORD_SUPPORT_FEEDBACK_CHANNEL_ID`: private feedback channel ID.
- `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `DISCORD_REDIRECT_URI=https://minecraftrechargebackend.onrender.com/api/discord/callback`.

On the **nightmare-discord-bot** Render service:
- `BANK_TOKEN`: Bank bot token (or retain the existing legacy `TOKEN` setting).
- `NIGHTMARE_TOKEN`: NIGHTMARE TCYT bot token.
- `DISCORD_BOT_SHARED_KEY`: exactly the same shared secret as the backend.
- `BACKEND_URL=https://minecraftrechargebackend.onrender.com`
- `DISCORD_GUILD_ID`: NIGHTMARE TCYT server ID.
- `DISCORD_VERIFIED_ROLE_ID`: verified role ID.
- `DISCORD_WELCOME_CHANNEL_ID`: optional welcome channel.
- `DISCORD_SECURITY_CHANNEL_ID`: private staff security-alert channel.
- `DISCORD_STAFF_ROLE_IDS`: comma-separated staff role IDs.
- `DISCORD_RANK_ROLE_MAP`: JSON mapping exact Minecraft rank names to Discord role IDs.
- `DISCORD_SUPPORT_URL=https://anngtv.github.io/nmtcyt.github.io/support/`
- `DISCORD_SUPPORT_FEEDBACK_CHANNEL_ID`: same feedback channel ID configured in the backend.
- `CREDIT_REVIEW_CHANNEL_ID`, `CREDIT_REVIEW_ROLE_IDS`, and `CREDIT_REVIEW_POLL_MS` for the Bank bot's credit review.

Never put bot tokens or shared keys in GitHub. Set the same `DISCORD_BOT_SHARED_KEY` in both Render services.

## 3. Bot behavior

- Bank bot: credit notifications and approve/reject buttons.
- NIGHTMARE TCYT bot: welcome messages, `/ping`, `/verify`, `/sync`, and rank synchronization.
- Website support ratings: delivered to the configured private feedback channel through the authenticated relay.
- QTV security events: delivered to the configured private security channel.

## 4. Hosting limitation

The existing bot service is on a free plan and may sleep during inactivity. Its uptime is not guaranteed 24/7.
