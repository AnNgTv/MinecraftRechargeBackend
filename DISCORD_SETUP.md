# NIGHTMARE TCYT Discord Bot Setup

The Discord bot runs inside the existing MinecraftRechargeBackend process. No second hosting service is required for the first deployment. On a sleeping/free web service, Discord Gateway availability is not guaranteed 24/7.

## 1. Create the Discord application

1. Open https://discord.com/developers/applications and create an application named NIGHTMARE TCYT.
2. In OAuth2, add this exact redirect URL:
   `https://minecraftrechargebackend.onrender.com/api/discord/callback`
3. In the Bot page, add a bot user and copy its token directly into Render Environment as `DISCORD_BOT_TOKEN`. Never paste the token into chat, GitHub, or this file.
4. Enable **Server Members Intent**. This is used for welcome events and periodic role synchronization.
5. Invite the bot to the NIGHTMARE TCYT server with OAuth2 scopes `bot` and `applications.commands`. Grant View Channels, Send Messages, Embed Links, Read Message History, and Manage Roles. Keep the bot's highest role above the verified and rank roles it manages.

## 2. Render environment

Add these values to the existing MinecraftRechargeBackend web service. Keep secrets private:

- `DISCORD_BOT_TOKEN`: bot token from the Developer Portal.
- `DISCORD_BOT_SHARED_KEY`: a new random secret shared only by this backend and its bot module.
- `DISCORD_CLIENT_ID`: application ID.
- `DISCORD_CLIENT_SECRET`: OAuth2 client secret.
- `DISCORD_REDIRECT_URI`: `https://minecraftrechargebackend.onrender.com/api/discord/callback`.
- `DISCORD_SUPPORT_PAGE_URL`: `https://anngtv.github.io/nmtcyt.github.io/support/`.
- `DISCORD_API_BASE`: `https://minecraftrechargebackend.onrender.com`.
- `DISCORD_GUILD_ID`: NIGHTMARE TCYT server ID.
- `DISCORD_STAFF_ROLE_IDS`: comma-separated IDs of staff roles allowed to approve credit requests.
- `DISCORD_VERIFIED_ROLE_ID`: role granted after account linking.
- `DISCORD_WELCOME_CHANNEL_ID`: optional welcome channel ID.
- `DISCORD_CREDIT_CHANNEL_ID`: channel for pending credit request notifications.
- `DISCORD_RANK_ROLE_MAP`: JSON object mapping exact Minecraft rank names to Discord role IDs, for example `{"vip":"111111111111111111","mvp":"222222222222222222"}`. Replace example IDs and rank names with real values.

Generate a shared secret in Termux with `openssl rand -hex 32`. Use the same output for `DISCORD_BOT_SHARED_KEY` in Render only.

## 3. Deployment

Deploy the latest `master` branch. The backend creates the Discord link tables automatically. Use `npm install` as the build command if the Render service is configured with `npm ci`, because the dependency lockfile must be refreshed after adding discord.js.

## 4. Current bot commands

- `/ping`: bot health response.
- `/verify`: opens the website support page where the Minecraft account owner starts Discord OAuth2 linking.
- `/sync`: refreshes the caller's verified and rank roles.
- `/credits`: staff-only view of pending credit requests.
- Pending credit requests are posted to the configured credit channel with approve/reject buttons. Staff role IDs are checked again on every action.

Ticket handling and wider moderation tools are intentionally not enabled until the website ticket system and staff permissions are finalized.

## 5. Free-hosting limitation

The bot shares the existing Render web process. If that service sleeps, the bot disconnects and reconnects when the service wakes. This is a no-extra-hosting starting point, not a 24/7 guarantee.