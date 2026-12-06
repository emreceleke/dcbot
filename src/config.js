/**
 * Ortam değişkenlerini toplar, doğrular ve teşhis araçları sunar.
 *
 * Tasarım notu: Bu bot hem `node index.js` (Pterodactyl panelleri) hem de
 * `npm start` ile çalışmalı. Panellerde .env dosyası olmayabilir; orada
 * değişkenler panel arayüzünden gelir. Bu yüzden .env okuma işi burada,
 * harici bir bağımlılık olmadan yapılır ve **panel değişkenleri her zaman kazanır**.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(moduleDir, '..');

/** Bağımlılık gerektirmeyen minimal .env okuyucu. */
function loadDotEnv() {
  for (const file of [path.join(process.cwd(), '.env'), path.join(projectRoot, '.env')]) {
    if (!existsSync(file)) continue;

    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      const eq = line.indexOf('=');
      if (eq === -1) continue;

      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();

      if (
        (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
        (value.startsWith("'") && value.endsWith("'") && value.length > 1)
      ) {
        value = value.slice(1, -1);
      }

      // Panelden gelen gerçek ortam değişkeni her zaman üstündür.
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

loadDotEnv();

// ─── Yardımcılar ────────────────────────────────────────────────────────────

function readString(name) {
  return process.env[name]?.trim() || null;
}

function required(name) {
  const value = readString(name);
  if (!value) {
    throw new ConfigError(
      `Zorunlu ortam değişkeni eksik: ${name}`,
      name === 'DISCORD_TOKEN'
        ? 'Discord Developer Portal → Bot → Reset Token ile al, panelde "DISCORD_TOKEN" olarak ekle.'
        : 'Discord Developer Portal → General Information → Application ID.',
    );
  }
  return value;
}

function bool(name, fallback) {
  const raw = readString(name)?.toLowerCase();
  if (raw === undefined || raw === null || raw === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(raw);
}

function int(name, fallback) {
  const raw = readString(name);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new ConfigError(`${name} sayı olmalı, alınan değer: "${raw}"`);
  }
  return parsed;
}

export class ConfigError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'ConfigError';
    this.hint = hint;
  }
}

// ─── Yapılandırma ───────────────────────────────────────────────────────────

/**
 * Tek bir Lavalink düğümünü okur. `prefix` "LAVALINK_" veya "LAVALINK_2_"
 * gibidir. Anahtar tanımlı değilse `null` döner (yedek düğüm yok sayılır).
 */
function readLavalinkNode(prefix, fallbackId) {
  const host = readString(`${prefix}HOST`);
  if (!host) return null;

  const port = int(`${prefix}PORT`, 2333);
  const secure = bool(`${prefix}SECURE`, false);

  // lavalink-client SSL'de portu 443 ile sınırlıyor; net bir hata verelim.
  if (secure && port !== 443) {
    throw new ConfigError(
      `${prefix}SECURE=true iken ${prefix}PORT 443 olmalı (alınan: ${port}).`,
      'SSL kullanmak için portu 443 yap; farklı port kullanacaksan SECURE=false bırak.',
    );
  }

  return {
    id: readString(`${prefix}NAME`) || fallbackId,
    host,
    port,
    password: readString(`${prefix}PASSWORD`) || 'youshallnotpass',
    secure,
  };
}

const primaryNode = readLavalinkNode('LAVALINK_', 'main') ?? {
  id: 'main',
  host: '127.0.0.1',
  port: 2333,
  password: 'youshallnotpass',
  secure: false,
};

/**
 * Düğüm listesi. İlk düğüm birincil, sonrakiler yedektir.
 *
 * Yedek düğüm tanımlıysa (`LAVALINK_2_HOST`, `LAVALINK_3_HOST` ... `LAVALINK_8_HOST`)
 * düğüm koptuğunda oynatıcı otomatik olarak yedeğe taşınır; şarkı kaldığı
 * yerden devam eder. Tanımlı değilse davranış eskisi gibi tek düğümdür.
 */
const lavalinkNodes = [primaryNode];
for (let i = 2; i <= 8; i += 1) {
  const extra = readLavalinkNode(`LAVALINK_${i}_`, `node${i}`);
  if (extra) lavalinkNodes.push(extra);
}

export const config = {
  token: required('DISCORD_TOKEN'),
  clientId: required('CLIENT_ID'),
  devGuildId: readString('DEV_GUILD_ID'),

  // Geriye dönük uyumluluk için birincil düğüm ayrıca `lavalink` altında.
  lavalink: primaryNode,
  lavalinkNodes,

  defaultVolume: int('DEFAULT_VOLUME', 80),
  searchPlatform: readString('SEARCH_PLATFORM') || 'ytmsearch',
  maxPlaylistSize: int('MAX_PLAYLIST_SIZE', 100),
  autoplay: bool('AUTOPLAY', true),
  lastfmKey: readString('LASTFM_API_KEY'),

  // Sunucuya yeni katılanlara verilecek rol. ID verilirse önce o denenir,
  // yoksa isim eşleşmesi kullanılır.
  autoRole: {
    enabled: bool('AUTO_ROLE', true),
    id: readString('AUTO_ROLE_ID'),
    name: readString('AUTO_ROLE_NAME') || 'HUMAN',
  },

  // Takılan parçayı baştan başlatma (otomatik toparlama).
  // Lavalink bir süre yeni pozisyon bildirmezse parça 0'a sarılır.
  recovery: {
    enabled: bool('STUCK_RECOVERY', true),
    afterMs: int('STUCK_RECOVERY_MS', 30_000),
    maxAttempts: int('STUCK_RECOVERY_ATTEMPTS', 2),
    // Denemeler tükendiyse sıradaki parçaya geç. 10 dakikadan uzun
    // parçalarda otomatik atlama yapılmaz (uzun parçayı kaybetmemek için).
    skip: bool('STUCK_RECOVERY_SKIP', true),
    skipMaxMs: int('STUCK_SKIP_MAX_MS', 10 * 60_000),
  },

  // `/settings` komutunu kullanabilecek rol (ada göre). Yönetici izni ve
  // sunucu sahibi her durumda yetkili sayılır.
  adminRoleName: readString('ADMIN_ROLE_NAME') || 'ADMIN',

  logLevel: readString('LOG_LEVEL') || 'info',
};

// ─── Logger ─────────────────────────────────────────────────────────────────

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

export const log = {
  error: (...args) => LEVELS.error <= threshold && console.error('[error]', ...args),
  warn: (...args) => LEVELS.warn <= threshold && console.warn('[warn] ', ...args),
  info: (...args) => LEVELS.info <= threshold && console.log('[info] ', ...args),
  debug: (...args) => LEVELS.debug <= threshold && console.log('[debug]', ...args),
};

// ─── Teşhis ─────────────────────────────────────────────────────────────────

/** Ortam değişkenlerinin durumunu özetler (sırları maskeleyerek). */
export function envSummary() {
  const mask = (value) => {
    if (!value) return 'YOK';
    if (value.length <= 8) return '***';
    return `${value.slice(0, 4)}…${value.slice(-2)} (${value.length} karakter)`;
  };

  return {
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    token: mask(config.token),
    clientId: config.clientId,
    devGuildId: config.devGuildId ?? 'yok (global kayıt)',
    lavalink: config.lavalinkNodes
      .map(
        (node) =>
          `${node.id}=${node.host}:${node.port}${node.secure ? ' (SSL)' : ''}`,
      )
      .join(', '),
    searchPlatform: config.searchPlatform,
    autoplay: config.autoplay,
    autoRole: config.autoRole.enabled
      ? `${config.autoRole.name}${config.autoRole.id ? ` (id=${config.autoRole.id})` : ''}`
      : 'kapalı',
    adminRole: config.adminRoleName,
    recovery: config.recovery.enabled
      ? `açık (${Math.round(config.recovery.afterMs / 1000)} sn, ${config.recovery.maxAttempts} deneme)`
      : 'kapalı',
    lastfm: config.lastfmKey ? 'var' : 'yok (YouTube mix kullanılacak)',
    cwd: process.cwd(),
  };
}
