const axios = require('axios');
const {
  Client, GatewayIntentBits, Partials, REST, Routes, SlashCommandBuilder,
  EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

const API = String(process.env.DISCORD_API_BASE || 'https://minecraftrechargebackend.onrender.com').replace(/\/$/, '');
const KEY = process.env.DISCORD_BOT_SHARED_KEY || '';
const TOKEN = process.env.DISCORD_BOT_TOKEN || '';
const GUILD_ID = process.env.DISCORD_GUILD_ID || '';
const STAFF_ROLES = (process.env.DISCORD_STAFF_ROLE_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
const VERIFIED_ROLE = process.env.DISCORD_VERIFIED_ROLE_ID || '';
const WELCOME_CHANNEL = process.env.DISCORD_WELCOME_CHANNEL_ID || '';
const CREDIT_CHANNEL = process.env.DISCORD_CREDIT_CHANNEL_ID || '';
const SUPPORT_URL = process.env.DISCORD_SUPPORT_URL || 'https://anngtv.github.io/nmtcyt.github.io/support/';
const RANK_ROLE_MAP = (() => {
  try { return JSON.parse(process.env.DISCORD_RANK_ROLE_MAP || '{}'); }
  catch (_) { console.error('[Discord] DISCORD_RANK_ROLE_MAP is not valid JSON'); return {}; }
})();

if (!TOKEN) {
  console.log('[Discord] Bot disabled: DISCORD_BOT_TOKEN is not configured.');
  module.exports = { startDiscordBot: async () => false };
} else {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
    partials: [Partials.GuildMember],
  });
  const api = axios.create({
    baseURL: API, timeout: 15000,
    headers: { 'X-Discord-Key': KEY, 'Content-Type': 'application/json' },
  });
  const notifiedCredits = new Set();
  let polling = false;

  function isStaff(member) {
    if (!STAFF_ROLES.length) return Boolean(member.permissions && member.permissions.has('Administrator'));
    return STAFF_ROLES.some(id => member.roles.cache.has(id));
  }

  function commands() {
    return [
      new SlashCommandBuilder().setName('ping').setDescription('Kiểm tra trạng thái bot NIGHTMARE TCYT.'),
      new SlashCommandBuilder().setName('verify').setDescription('Mở trang liên kết tài khoản Minecraft với Discord.'),
      new SlashCommandBuilder().setName('sync').setDescription('Đồng bộ xác minh và rank Minecraft với Discord.'),
      new SlashCommandBuilder().setName('credits').setDescription('Xem và xử lý yêu cầu cộng xu/tiền đang chờ.'),
    ].map(command => command.toJSON());
  }

  async function syncMember(member, quiet) {
    let response;
    try { response = await api.get('/internal/discord/player/' + member.id); }
    catch (error) {
      if (error.response?.status === 404) {
        if (!quiet) await member.send('Tài khoản Discord này chưa được liên kết với Minecraft. Mở ' + SUPPORT_URL + ' để đăng nhập và liên kết.').catch(() => {});
        return { linked: false };
      }
      throw error;
    }
    const player = response.data && response.data.player;
    if (!player) {
      if (!quiet) await member.send('Tài khoản Discord này chưa được liên kết với Minecraft. Mở ' + SUPPORT_URL + ' để đăng nhập và liên kết.').catch(() => {});
      return { linked: false };
    }
    const wanted = new Set();
    if (VERIFIED_ROLE) wanted.add(VERIFIED_ROLE);
    const rankRole = RANK_ROLE_MAP[String(player.rank || '').toLowerCase()] || RANK_ROLE_MAP[String(player.rank || '')];
    if (rankRole) wanted.add(rankRole);
    const managed = new Set([VERIFIED_ROLE, ...Object.values(RANK_ROLE_MAP)].filter(Boolean));
    const remove = member.roles.cache.filter(role => managed.has(role.id) && !wanted.has(role.id)).map(role => role.id);
    if (remove.length) await member.roles.remove(remove, 'NIGHTMARE TCYT account sync');
    const add = [...wanted].filter(id => !member.roles.cache.has(id));
    if (add.length) await member.roles.add(add, 'NIGHTMARE TCYT account sync');
    return { linked: true, username: player.username, rank: player.rank || 'Chưa có rank' };
  }

  const SECURITY_CHANNEL = process.env.DISCORD_SECURITY_CHANNEL_ID || CREDIT_CHANNEL;
  let securityPolling = false;
  async function notifyStaffSecurityEvents() {
    if (securityPolling || !SECURITY_CHANNEL) return;
    securityPolling = true;
    try {
      const response = await api.get('/internal/discord/security-events');
      const events = response.data && response.data.events || [];
      if (!events.length) return;
      const channel = await client.channels.fetch(SECURITY_CHANNEL).catch(() => null);
      if (!channel || !channel.isTextBased()) return;
      for (const event of events) {
        const embed = new EmbedBuilder()
          .setColor(0xef4444)
          .setTitle('Cảnh báo bảo mật tài khoản QTV')
          .setDescription('Tài khoản: **' + event.username + '**\nSự kiện: **' + event.eventType + '**\nChi tiết: ' + (event.details || 'Không có'))
          .setTimestamp(event.createdAt ? new Date(event.createdAt) : new Date())
          .setFooter({ text: 'NIGHTMARE TCYT • Security #' + event.id });
        await channel.send({ embeds: [embed] });
        await api.post('/internal/discord/security-events/' + encodeURIComponent(event.id) + '/notified', {});
      }
    } catch (error) {
      console.error('[Discord] Staff security notification failed:', error.response?.status || error.message);
    } finally { securityPolling = false; }
  }

  async function notifyPendingCredits() {
    if (polling || !CREDIT_CHANNEL) return;
    polling = true;
    try {
      const response = await api.get('/internal/discord/credits/pending');
      const requests = response.data && response.data.requests || [];
      const channel = await client.channels.fetch(CREDIT_CHANNEL).catch(() => null);
      if (!channel || !channel.isTextBased()) return;
      for (const item of requests) {
        if (notifiedCredits.has(item.id)) continue;
        const embed = new EmbedBuilder()
          .setColor(0x8b5cf6)
          .setTitle('Yêu cầu cộng tài nguyên đang chờ')
          .setDescription('Người chơi: **' + item.username + '**\nLoại: **' + item.type + '**\nSố lượng: **' + Number(item.amount).toLocaleString('vi-VN') + '**')
          .setFooter({ text: 'NIGHTMARE TCYT • ' + item.id });
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('credit:approve:' + item.id).setLabel('Duyệt').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId('credit:reject:' + item.id).setLabel('Từ chối').setStyle(ButtonStyle.Danger),
        );
        await channel.send({ embeds: [embed], components: [row] });
        notifiedCredits.add(item.id);
      }
      if (notifiedCredits.size > 1000) notifiedCredits.clear();
    } catch (error) {
      console.error('[Discord] Credit notification failed:', error.response?.status || error.message);
    } finally { polling = false; }
  }

  let napthexPolling = false;
  async function notifyNapTheXRecharges() {
    if (napthexPolling || !CREDIT_CHANNEL) return;
    napthexPolling = true;
    try {
      const response = await api.get('/internal/discord/napthex-recharges/pending');
      const recharges = response.data && response.data.recharges || [];
      if (!recharges.length) return;
      const channel = await client.channels.fetch(CREDIT_CHANNEL).catch(() => null);
      if (!channel || !channel.isTextBased()) return;
      for (const item of recharges) {
        const embed = new EmbedBuilder()
          .setColor(0x22c55e)
          .setTitle('Nạp thẻ thành công • NapTheX')
          .setDescription('Người chơi: **' + item.username + '**\\nLoại thẻ: **' + item.telco + '**\\nMệnh giá: **' + Number(item.amount).toLocaleString('vi-VN') + 'đ**')
          .setTimestamp(item.creditedAt ? new Date(item.creditedAt) : new Date())
          .setFooter({ text: 'NIGHTMARE TCYT • ' + item.id });
        await channel.send({ embeds: [embed] });
        await api.post('/internal/discord/napthex-recharges/' + encodeURIComponent(item.id) + '/notified', {});
      }
    } catch (error) {
      console.error('[Discord] NapTheX recharge notification failed:', error.response?.status || error.message);
    } finally { napthexPolling = false; }
  }

  client.once('ready', async () => {
    console.log('[Discord] Logged in as ' + client.user.tag);
    try {
      const rest = new REST({ version: '10' }).setToken(TOKEN);
      if (GUILD_ID) await rest.put(Routes.applicationGuildCommands(client.user.id, GUILD_ID), { body: commands() });
      else await rest.put(Routes.applicationCommands(client.user.id), { body: commands() });
      console.log('[Discord] Slash commands registered.');
    } catch (error) { console.error('[Discord] Command registration failed:', error.message); }
    await notifyPendingCredits();
    setInterval(notifyPendingCredits, 30000);
    await notifyNapTheXRecharges();
    setInterval(notifyNapTheXRecharges, 30000);
    await notifyStaffSecurityEvents();
    setInterval(notifyStaffSecurityEvents, 15000);
    setInterval(async () => {
      if (!GUILD_ID) return;
      try {
        const guild = await client.guilds.fetch(GUILD_ID);
        const members = await guild.members.fetch();
        for (const member of members.values()) {
          if (member.user.bot) continue;
          try { await syncMember(member, true); }
          catch (error) { if (error.response?.status !== 404) console.error('[Discord] Member sync failed:', member.id, error.response?.status || error.message); }
        }
      } catch (error) { console.error('[Discord] Scheduled role sync failed:', error.message); }
    }, 300000);
  });

  client.on('guildMemberAdd', async member => {
    if (!WELCOME_CHANNEL) return;
    const channel = await client.channels.fetch(WELCOME_CHANNEL).catch(() => null);
    if (channel && channel.isTextBased()) {
      await channel.send('Chào mừng <@' + member.id + '> đến với **NIGHTMARE TCYT**! Dùng `/verify` để liên kết tài khoản Minecraft với Discord.');
    }
  });

  client.on('interactionCreate', async interaction => {
    try {
      if (interaction.isChatInputCommand()) {
        if (interaction.commandName === 'ping') return interaction.reply({ content: 'Pong! Bot NIGHTMARE TCYT đang hoạt động.', ephemeral: true });
        if (interaction.commandName === 'verify') return interaction.reply({ content: 'Đăng nhập tài khoản Minecraft trên website, sau đó chọn **Liên kết Discord**: ' + SUPPORT_URL, ephemeral: true });
        if (interaction.commandName === 'sync') {
          await interaction.deferReply({ ephemeral: true });
          const member = await interaction.guild.members.fetch(interaction.user.id);
          const result = await syncMember(member, true);
          if (!result.linked) return interaction.editReply('Chưa tìm thấy liên kết. Hãy dùng `/verify` trước.');
          return interaction.editReply('Đã đồng bộ **' + result.username + '** • Rank: **' + result.rank + '**.');
        }
        if (interaction.commandName === 'credits') {
          const member = await interaction.guild.members.fetch(interaction.user.id);
          if (!isStaff(member)) return interaction.reply({ content: 'Bạn không có quyền dùng lệnh này.', ephemeral: true });
          await interaction.deferReply({ ephemeral: true });
          const response = await api.get('/internal/discord/credits/pending');
          const requests = response.data && response.data.requests || [];
          if (!requests.length) return interaction.editReply('Hiện không có yêu cầu nào đang chờ.');
          const messages = requests.slice(0, 10).map(item => '**' + item.username + '** • ' + item.type + ' • ' + Number(item.amount).toLocaleString('vi-VN') + ' • `' + item.id + '`');
          return interaction.editReply('**Yêu cầu đang chờ:**\n' + messages.join('\n') + '\n\nCác yêu cầu mới cũng được gửi vào kênh thông báo để staff duyệt bằng nút.');
        }
      }
      if (interaction.isButton() && interaction.customId.startsWith('credit:')) {
        const member = await interaction.guild.members.fetch(interaction.user.id);
        if (!isStaff(member)) return interaction.reply({ content: 'Bạn không có quyền xử lý yêu cầu này.', ephemeral: true });
        const parts = interaction.customId.split(':');
        const decision = parts[1];
        const id = parts.slice(2).join(':');
        if (!['approve', 'reject'].includes(decision)) return interaction.reply({ content: 'Thao tác không hợp lệ.', ephemeral: true });
        await interaction.deferUpdate();
        await api.post('/internal/discord/credits/' + encodeURIComponent(id) + '/decision', { decision, moderatorId: interaction.user.id });
        const old = interaction.message.embeds[0];
        const updated = EmbedBuilder.from(old).setColor(decision === 'approve' ? 0x22c55e : 0xef4444).addFields({ name: 'Kết quả', value: decision === 'approve' ? 'Đã duyệt bởi <@' + interaction.user.id + '>.' : 'Đã từ chối bởi <@' + interaction.user.id + '>.' });
        await interaction.message.edit({ embeds: [updated], components: [] });
        return;
      }
    } catch (error) {
      console.error('[Discord] Interaction failed:', error.response?.data || error.message);
      const message = error.response?.status === 409 ? 'Yêu cầu đã được xử lý trước đó.' : 'Không thể hoàn tất thao tác. Hãy thử lại sau.';
      if (interaction.deferred || interaction.replied) await interaction.followUp({ content: message, ephemeral: true }).catch(() => {});
      else await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
    }
  });

  client.on('debug', message => {
    if (/websocket|heartbeat|identify|ready|session/i.test(message)) console.log('[Discord][debug]', message.slice(0, 240));
  });
  client.on('warn', message => console.warn('[Discord][warn]', String(message).slice(0, 300)));
  client.on('error', error => console.error('[Discord][client error]', error.message));
  client.on('shardError', error => console.error('[Discord][shard error]', error.message));
  client.on('shardDisconnect', (event, shardId) => console.warn('[Discord] Gateway disconnected:', shardId, event.code, event.reason || ''));
  client.on('shardReconnecting', shardId => console.log('[Discord] Gateway reconnecting:', shardId));
  client.on('shardReady', shardId => console.log('[Discord] Gateway shard ready:', shardId));

  async function startDiscordBot() {
    if (!KEY) throw new Error('DISCORD_BOT_SHARED_KEY is required when the bot token is configured.');
    console.log('[Discord] Starting Gateway login...');
    try {
      const gateway = await axios.get('https://discord.com/api/v10/gateway/bot', {
        timeout: 10000,
        headers: { Authorization: 'Bot ' + TOKEN },
      });
      console.log('[Discord] Authenticated Gateway preflight:', JSON.stringify({
        status: gateway.status,
        gatewayUrlReceived: Boolean(gateway.data?.url),
        shards: gateway.data?.shards || null,
        sessionRemaining: gateway.data?.session_start_limit?.remaining ?? null
      }));
    } catch (error) {
      console.error('[Discord] Discord REST preflight failed:', JSON.stringify({
        code: error.code || null,
        status: error.response?.status || null,
        apiCode: error.response?.data?.code || null,
        apiMessage: typeof error.response?.data?.message === 'string' ? error.response.data.message.slice(0, 180) : null,
        retryAfter: error.response?.headers?.['retry-after'] || null,
        rateLimitReset: error.response?.headers?.['x-ratelimit-reset-after'] || null,
        cfRay: error.response?.headers?.['cf-ray'] || null,
        message: error.response ? null : String(error.message).slice(0, 180)
      }));
    }
    const timer = setTimeout(() => {
      if (!client.isReady()) console.warn('[Discord] Gateway login is taking longer than 20 seconds; waiting for Discord connection.');
    }, 20000);
    try {
      await client.login(TOKEN);
      console.log('[Discord] Gateway login promise resolved.');
      return true;
    } finally {
      clearTimeout(timer);
    }
  }
  module.exports = { startDiscordBot };
}