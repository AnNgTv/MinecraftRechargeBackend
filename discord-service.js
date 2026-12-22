'use strict';

const crypto = require('crypto');
const express = require('express');
const { startDiscordBot, sendSupportFeedback } = require('./discord-bot');

const app = express();
const port = Number.parseInt(process.env.PORT || process.env.DISCORD_BOT_PORT || '3001', 10);
const sharedKey = String(process.env.DISCORD_BOT_SHARED_KEY || '');

app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

function requireDiscordKey(req, res, next) {
  const supplied = String(req.get('X-Discord-Key') || '');
  const expected = sharedKey;
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (!expected || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(403).json({ status: 'error', message: 'Discord relay authentication failed.' });
  }
  next();
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'nightmare-discord-bot' });
});

app.post('/internal/support-feedback', requireDiscordKey, async (req, res) => {
  const channelId = String(req.body?.channelId || '');
  const embed = req.body?.embed;
  if (!/^\d{17,20}$/.test(channelId) || !embed || typeof embed !== 'object' ||
      typeof embed.title !== 'string' || !Array.isArray(embed.fields) || embed.fields.length > 10) {
    return res.status(400).json({ status: 'error', message: 'Invalid feedback payload.' });
  }
  try {
    const result = await sendSupportFeedback(channelId, embed);
    return res.status(200).json({ status: 'success', messageId: result.messageId });
  } catch (error) {
    console.error('[Discord] Support feedback delivery failed:', error.message || error);
    return res.status(503).json({ status: 'error', message: 'Discord feedback channel is unavailable.' });
  }
});

app.listen(port, () => {
  console.log('[Discord] Feedback relay listening on port ' + port);
});

startDiscordBot().catch((error) => {
  console.error('[Discord] Fatal startup error:', error.message || error);
  process.exitCode = 1;
});
