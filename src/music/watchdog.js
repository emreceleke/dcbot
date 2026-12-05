import { config, log } from '../config.js';
import { recordAutoSkip, recordEvent, recordPlayerStall, recordRecovery } from '../diagnostics.js';

/**
 * Oynatıcı bekçisi + otomatik toparlama.
 *
 * Lavalink'te ses sunucu tarafında çalınır; bot yalnızca durumu izler. Ama
 * node bağlantısı yarı kopmuş veya düğüm ses çerçevelerine yetişemiyorsa
 * `player.playing` hâlâ `true` kalır, ses kesilir. Sonuç: kart
 * "4:06 / 5:26"da donar.
 *
 * Önemli ayrıntı: `player.position` **hesaplanmış** bir değerdir
 * (`lastPosition + geçen süre`), bu yüzden hiç durmadan artar ve takılmayı
 * göstermez. Gerçek ölçü Lavalink'in gönderdiği ham `player.lastPosition`
 * değeridir; bekçi onu izler.
 *
 * - `lastPosition` belirlenen süre boyunca değişmezse parça 0'a sarılır
 *   (`seek(0)`) ve baştan çalınır.
 * - Parça başına en fazla `STUCK_RECOVERY_ATTEMPTS` deneme yapılır; böylece
 *   bozuk bir parça sonsuza kadar baştan başlamaz.
 * - `player.connected === false` ise Discord ses bağlantısı kopmuştur, seek
 *   işe yaramaz; yalnızca teşhis yazılır.
 */
const INTERVAL = 10_000;

const health = new Map();
const recoveryState = new Map();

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
  recoveryState.delete(guildId);
}

function describe(player) {
  const node = player?.node;
  return (
    `node=${node?.id ?? '?'} nodeConnected=${node?.connected ?? '?'} ` +
    `voiceConnected=${player?.connected ?? '?'} ` +
    `ping=${Number.isFinite(node?.heartBeatPing) ? Math.round(node.heartBeatPing) : '?'}ms ` +
    `rawPos=${player?.lastPosition ?? '?'} vol=${player?.volume ?? '?'} ` +
    `track="${player?.queue?.current?.info?.title ?? '?'}"`
  );
}

/** Parça değiştiyse deneme hakkını sıfırla; aynı parçaysa mevcut durumu döndür. */
function stateFor(guildId, current) {
  const trackKey = current?.encoded ?? current?.info?.identifier ?? current?.info?.uri ?? null;
  const state = recoveryState.get(guildId);
  const sameTrack = state && (trackKey ? state.trackKey === trackKey : state.trackRef === current);
  if (sameTrack) return state;

  const fresh = { trackRef: current, trackKey, attempts: 0, lastAttemptAt: 0, exhausted: false };
  recoveryState.set(guildId, fresh);
  return fresh;
}

/** Takılan parçayı baştan başlatır. Deneme yapıldıysa `true`. */
async function recover(player, guildId, state, maxAttempts, current) {
  // lavalink-client `seek` yalnızca isSeekable === true iken çalışır.
  if (current.info?.isSeekable !== true) {
    state.attempts = maxAttempts;
    log.warn(`[recover] "${current.info?.title ?? '?'}" seek desteklemiyor (canlı yayın olabilir).`);
    return false;
  }

  state.attempts += 1;
  state.lastAttemptAt = Date.now();

  try {
    await player.seek(0);
  } catch (error) {
    log.error(`[recover] Parça baştan başlatılamadı (${guildId}):`, error?.message ?? error);
    return false;
  }

  recordRecovery(
    `baştan başlatıldı (${state.attempts}/${maxAttempts}): ${current.info?.title ?? '?'}`,
  );
  log.warn(
    `[recover] ${guildId}: "${current.info?.title ?? '?'}" takıldı, ` +
      `baştan başlatıldı (${state.attempts}/${maxAttempts}).`,
  );

  return true;
}

export function startPlayerWatchdog(
  client,
  {
    interval = INTERVAL,
    stale = config.recovery.afterMs,
    maxAttempts = config.recovery.maxAttempts,
    recoverEnabled = config.recovery.enabled,
    skipEnabled = config.recovery.skip,
    skipMaxMs = config.recovery.skipMaxMs,
    successMs = 60_000,
  } = {},
) {
  let running = false;

  async function tick() {
    if (running) return;
    running = true;

    try {
      const now = Date.now();
      const seen = new Set();

      for (const player of client.lavalink?.players?.values?.() ?? []) {
        const guildId = player?.guildId;
        if (!guildId) continue;
        seen.add(guildId);

        const current = player.queue?.current;

        // Duraklatılmış/bitmiş oynatıcıda pozisyon ilerlemez; takılma değil.
        if (!current || player.paused || !player.playing) {
          health.delete(guildId);
          recoveryState.delete(guildId);
          continue;
        }

        const state = stateFor(guildId, current);
        const rawPosition = Number(player.lastPosition ?? 0);
        const connected = player.connected !== false;
        const previous = health.get(guildId);

        if (!previous) {
          health.set(guildId, { rawPosition, lastChangeAt: now, connected, lastLoggedAt: 0 });
          continue;
        }

        // Ses bağlantısı düştüyse tek seferlik uyarı.
        if (previous.connected && !connected) {
          recordEvent('voice', 'Discord ses bağlantısı koptu');
          log.warn(`[voice] Ses bağlantısı koptu (${guildId}). ${describe(player)}`);
        }

        // Canlı yayında pozisyon sabit kalır; takılma sayma.
        const isStream = current.info?.isStream === true;

        if (rawPosition !== previous.rawPosition) {
          health.set(guildId, { rawPosition, lastChangeAt: now, connected, lastLoggedAt: 0 });
          // Toparlama işe yaradıysa (bir dakika sorunsuz çaldıysa) hakkı geri ver.
          if (state.attempts > 0 && now - state.lastAttemptAt >= successMs) {
            state.attempts = 0;
            state.exhausted = false;
          }
          continue;
        }

        const stalledFor = now - previous.lastChangeAt;
        health.set(guildId, {
          rawPosition,
          lastChangeAt: previous.lastChangeAt,
          connected,
          lastLoggedAt: previous.lastLoggedAt ?? 0,
        });

        // Yalnızca ses bağlantısı sağlamken "çalamıyor" teşhisi anlamlı.
        if (isStream || !connected || stalledFor < stale) continue;

        // Teşhis logunu en fazla `stale` süresinde bir yaz.
        if (now - (previous.lastLoggedAt ?? 0) >= stale) {
          recordPlayerStall(`pozisyon ${Math.round(stalledFor / 1000)} sn dondu`);
          log.warn(
            `[stuck] ${guildId}: ${Math.round(stalledFor / 1000)} sn boyunca ` +
              `Lavalink pozisyonu ilerlemedi. ${describe(player)}`,
          );
          health.set(guildId, {
            rawPosition,
            lastChangeAt: previous.lastChangeAt,
            connected,
            lastLoggedAt: now,
          });
        }

        if (!recoverEnabled) continue;

        // Lavalink düğümü kopuksa seek gönderilemez; deneme hakkını boşa harcama.
        if (player.node?.connected === false) continue;

        // Node WebSocket'i sağlıksızsa (kalp atışı yok/negatif) bot node'dan
        // haber alamıyordur; pozisyonun "donması" gerçek bir takılma değil,
        // node aslında çalıyor olabilir. Bu durumda seek göndermek çalan sesi
        // baştan başlatır. Yeniden bağlanmayı bekle (autoMove/resume devreye girer).
        const nodePing = Number(player.node?.heartBeatPing);
        if (Number.isFinite(nodePing) && nodePing < 0) {
          if (now - (previous.lastLoggedAt ?? 0) >= stale) {
            log.warn(
              `[stuck] ${guildId}: node kalp atışı sağlıksız (ping=${Math.round(nodePing)}ms), ` +
                'seek yapılmadı; yeniden bağlanma bekleniyor.',
            );
            health.set(guildId, {
              rawPosition,
              lastChangeAt: previous.lastChangeAt,
              connected,
              lastLoggedAt: now,
            });
          }
          continue;
        }

        if (state.attempts >= maxAttempts) {
          if (!state.exhausted) {
            state.exhausted = true;

            const title = current.info?.title ?? '?';
            const duration = Number(current.info?.duration);
            const shortEnough =
              Number.isFinite(duration) && duration > 0 && duration <= skipMaxMs;

            if (!skipEnabled) {
              log.warn(
                `[recover] ${guildId}: "${title}" için deneme hakkı bitti ` +
                  `(${maxAttempts}/${maxAttempts}), otomatik atlama kapalı. /skip ile geçebilirsin.`,
              );
            } else if (!shortEnough) {
              log.warn(
                `[recover] ${guildId}: "${title}" için deneme hakkı bitti; parça ` +
                  `${Math.round(skipMaxMs / 60_000)} dk'dan uzun (veya süresi bilinmiyor), ` +
                  'otomatik atlanmadı. /skip ile geçebilirsin.',
              );
            } else {
              try {
                // `false`: kuyruk boşsa hata fırlatma; queueEnd/autoplay devreye girsin.
                await player.skip(0, false);
                recordAutoSkip(
                  `takıldı, atlandı (${Math.round(duration / 60_000)} dk): ${title}`,
                );
                log.warn(
                  `[recover] ${guildId}: "${title}" takıldı ve kurtarılamadı, ` +
                    'sıradaki parçaya geçildi.',
                );
              } catch (error) {
                log.error(
                  `[skip] ${guildId}: takılan parça atlanamadı:`,
                  error?.message ?? error,
                );
              }
            }
          }

          health.set(guildId, {
            rawPosition,
            lastChangeAt: now,
            connected,
            lastLoggedAt: now,
          });
          continue;
        }

        await recover(player, guildId, state, maxAttempts, current);

        // Denemeden sonra sayacı sıfırla; bir sonraki turda hemen yeniden
        // tetiklenmesin. Gerçekten düzelmezse `stale` sonra tekrar denenir.
        health.set(guildId, {
          rawPosition,
          lastChangeAt: now,
          connected,
          lastLoggedAt: now,
        });
      }

      // Oyuncusu kapanan sunucuların kaydını temizle.
      for (const guildId of health.keys()) {
        if (!seen.has(guildId)) health.delete(guildId);
      }
      for (const guildId of recoveryState.keys()) {
        if (!seen.has(guildId)) recoveryState.delete(guildId);
      }
    } finally {
      running = false;
    }
  }

  // İlk ölçümü hemen al: /status açılıştan hemen sonra da dolu görünsün.
  tick().catch((error) => log.error('Bekçi ilk taraması başarısız:', error));
  const timer = setInterval(() => {
    tick().catch((error) => log.error('Bekçi taraması başarısız:', error));
  }, interval);

  timer.unref?.();
  return timer;
}
