import { log } from '../config.js';
import { recordEvent, recordPlayerStall } from '../diagnostics.js';

/**
 * Oynatıcı bekçisi.
 *
 * Lavalink'te ses sunucu tarafında çalınır; bot yalnızca durumu izler. Ama
 * node bağlantısı yarı kopmuş veya Discord voice websocket'i düşmüşse
 * `player.playing` hâlâ `true` kalır, ses kesilir. Sonuç: kart
 * "4:06 / 5:26"da donar.
 *
 * Önemli ayrıntı: `player.position` **hesaplanmış** bir değerdir
 * (`lastPosition + geçen süre`), bu yüzden hiç durmadan artar ve takılmayı
 * göstermez. Gerçek ölçü Lavalink'in gönderdiği ham `player.lastPosition`
 * değeridir. Bekçi onu izler.
 *
 * - `lastPosition` 40 sn boyunca değişmezse: Lavalink parçayı çalamıyor.
 * - `player.connected === false`: Discord ses bağlantısı kopmuş.
 *
 * **Hiçbir şeyi otomatik durdurmaz** — yanlış pozitifte müziği kesmemek için
 * yalnızca teşhis yazar.
 */
const STALE_AFTER = 40_000;
const INTERVAL = 20_000;

const health = new Map();

export function getPlayerHealth(guildId) {
  const entry = health.get(guildId);
  if (!entry) return null;

  return {
    position: entry.rawPosition,
    lastChangeAt: entry.lastChangeAt,
    stalledForMs: Date.now() - entry.lastChangeAt,
    connected: entry.connected,
  };
}

export function forgetPlayerHealth(guildId) {
  health.delete(guildId);
}

function describe(player) {
  const node = player?.node;
  return (
    `node=${node?.id ?? '?'} nodeConnected=${node?.connected ?? '?'} ` +
    `voiceConnected=${player?.connected ?? '?'} ping=${node?.heartBeatPing ?? '?'}ms ` +
    `rawPos=${player?.lastPosition ?? '?'} vol=${player?.volume ?? '?'} ` +
    `track="${player?.queue?.current?.info?.title ?? '?'}"`
  );
}

export function startPlayerWatchdog(client, { interval = INTERVAL, stale = STALE_AFTER } = {}) {
  const timer = setInterval(() => {
    const now = Date.now();
    const seen = new Set();

    for (const player of client.lavalink?.players?.values?.() ?? []) {
      const guildId = player?.guildId;
      if (!guildId) continue;
      seen.add(guildId);

      // Duraklatılmış/bitmiş oynatıcıda pozisyon ilerlemez; takılma değil.
      if (!player.queue?.current || player.paused || !player.playing) {
        health.delete(guildId);
        continue;
      }

      const rawPosition = Number(player.lastPosition ?? 0);
      const connected = player.connected !== false;
      const previous = health.get(guildId);

      if (!previous) {
        health.set(guildId, { rawPosition, lastChangeAt: now, connected });
        continue;
      }

      // Ses bağlantısı düştüyse tek seferlik uyarı.
      if (previous.connected && !connected) {
        recordEvent('voice', 'Discord ses bağlantısı koptu');
        log.warn(`[voice] Ses bağlantısı koptu (${guildId}). ${describe(player)}`);
      }

      // Canlı yayında pozisyon sabit kalır; takılma sayma.
      const isStream = player.queue.current.info?.isStream === true;

      if (rawPosition !== previous.rawPosition) {
        health.set(guildId, { rawPosition, lastChangeAt: now, connected });
        continue;
      }

      const stalledFor = now - previous.lastChangeAt;
      health.set(guildId, { rawPosition, lastChangeAt: previous.lastChangeAt, connected });

      // Yalnızca ses bağlantısı sağlamken "çalamıyor" teşhisi anlamlı.
      if (isStream || !connected || stalledFor < stale) continue;

      recordPlayerStall(`pozisyon ${Math.round(stalledFor / 1000)} sn dondu`);
      log.warn(
        `[stuck] ${guildId}: ${Math.round(stalledFor / 1000)} sn boyunca ` +
          `Lavalink pozisyonu ilerlemedi. ${describe(player)}`,
      );

      // Aynı takılmayı her turda loglamamak için sayacı sıfırla.
      health.set(guildId, { rawPosition, lastChangeAt: now, connected });
    }

    // Oyuncusu kapanan sunucuların kaydını temizle.
    for (const guildId of health.keys()) {
      if (!seen.has(guildId)) health.delete(guildId);
    }
  }, interval);

  timer.unref?.();
  return timer;
}
