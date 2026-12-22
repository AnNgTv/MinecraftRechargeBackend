'use strict';

const { startDiscordBot } = require('./discord-bot');

startDiscordBot().catch((error) => {
  console.error('[Discord] Fatal startup error:', error.message || error);
  process.exitCode = 1;
});
