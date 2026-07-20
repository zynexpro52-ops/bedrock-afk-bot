const { createClient } = require('bedrock-protocol');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');

function now() {
  return (new Date()).toISOString();
}

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    console.error(`[${now()}] Failed to load config.json:`, e);
    process.exit(1);
  }
}

const config = loadConfig();
const serverHost = config.server?.host || '127.0.0.1';
const serverPort = config.server?.port || 19132;
const username = config.account?.username || 'AFK_Bot';
const offlineMode = config.account?.offlineMode !== undefined ? !!config.account.offlineMode : true;
const startupMessage = config.startupMessage || `AFK Bot online`;
const keepAliveEnabled = config.keepAlive?.enabled !== false;
const keepAliveIntervalMs = (config.keepAlive?.intervalSeconds || 240) * 1000;
const keepAliveMessage = (config.keepAlive?.message !== undefined) ? config.keepAlive.message : '.';
let reconnectDelay = config.reconnect?.initialDelayMs || 5000;
const reconnectMax = config.reconnect?.maxDelayMs || 300000;

let client = null;
let keepAliveTimer = null;
let reconnectTimer = null;
let isShuttingDown = false;

function log(...args) {
  if (config.logTimestamps) {
    console.log(`[${now()}]`, ...args);
  } else {
    console.log(...args);
  }
}

function sendChat(message) {
  if (!client) return;
  try {
    client.queue('text', {
      type: 'chat',
      needs_translation: false,
      source_name: username,
      xuid: '',
      platform_chat_id: '',
      message: message
    });
  } catch (err) {
    log('Failed to send chat:', err && err.message ? err.message : err);
  }
}

function startKeepAlive() {
  if (!keepAliveEnabled) return;
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    if (client) {
      sendChat(keepAliveMessage);
      log('Keep-alive message sent.');
    }
  }, keepAliveIntervalMs);
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function cleanupClient() {
  try {
    stopKeepAlive();
    if (client) {
      client.removeAllListeners();
      try {
        client.close();
      } catch (e) {
        // ignore close errors
      }
      client = null;
    }
  } catch (e) {
    // swallow cleanup errors
  }
}

function scheduleReconnect(reason) {
  if (isShuttingDown) return;
  if (reconnectTimer) return; // already scheduled
  log(`Scheduling reconnect in ${reconnectDelay / 1000}s. Reason:`, reason);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startClient();
    // exponential backoff
    reconnectDelay = Math.min(reconnectDelay * 2, reconnectMax);
  }, reconnectDelay);
}

function startClient() {
  if (isShuttingDown) return;
  cleanupClient();

  try {
    log(`Connecting to ${serverHost}:${serverPort} as ${username} (offline=${offlineMode})`);
    client = createClient({
      host: serverHost,
      port: serverPort,
      username: username,
      offline: offlineMode
    });
  } catch (err) {
    log('Failed to create client:', err && err.message ? err.message : err);
    scheduleReconnect(err && err.message ? err.message : 'createClient error');
    return;
  }

  client.on('connect', () => {
    log('Connected to server.');
    // Reset reconnect delay on successful connect
    reconnectDelay = config.reconnect?.initialDelayMs || 5000;

    // Send startup message
    sendChat(startupMessage);
    startKeepAlive();
  });

  client.on('text', (packet) => {
    // packet.message and packet.source_name expected from bedrock-protocol
    // Log everything to console
    try {
      const source = packet.source_name || 'unknown';
      const msg = packet.message || '';
      log(`[CHAT] <${source}>: ${msg}`);
    } catch (e) {
      log('Error processing text packet:', e && e.message ? e.message : e);
    }
  });

  client.on('disconnect', (packet) => {
    // packet may include reason or message depending on server
    log('Disconnected from server. Packet:', packet);
    cleanupClient();
    scheduleReconnect('disconnect');
  });

  client.on('kick', (packet) => {
    // Some versions emit 'kick' with reason; handle similarly
    log('Kicked from server. Packet:', packet);
    cleanupClient();
    scheduleReconnect('kick');
  });

  client.on('error', (err) => {
    log('Client error:', err && err.message ? err.message : err);
    cleanupClient();
    scheduleReconnect('error');
  });

  // Safety fallback: if socket closes without specific events
  client.on('close', () => {
    log('Connection closed.');
    cleanupClient();
    scheduleReconnect('close');
  });

  // Optional: listen for warn/info events if library emits them
  client.on('warn', (w) => log('Warn:', w));
}

// Graceful shutdown handling
function shutdown() {
  isShuttingDown = true;
  log('Shutting down...');
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  cleanupClient();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.on('uncaughtException', (err) => {
  log('Uncaught exception:', err && err.stack ? err.stack : err);
  // attempt to continue / reconnect
  cleanupClient();
  scheduleReconnect('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  log('Unhandled rejection:', reason);
  cleanupClient();
  scheduleReconnect('unhandledRejection');
});

// Start the client for the first time
startClient();
