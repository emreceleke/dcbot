import { log } from '../config.js';

/**
 * Parça hatalarında otomatik yeniden deneme.
 *
 * Lavalink düğümleri YouTube sesini genellikle kendi proxy'leri üzerinden
 * çeker (`sophon`, `yt-sosor` vb.). Proxy yoğunken parça ortasında
 * `Packet read error: HTTP 502` gibi **geçici** hatalar döner. Bu durumda
 * parçayı hemen kaybetmek yerine:
 *
 *   1. hata → aynı düğümde bir kez daha dene
 *   2. hata → başka düğüm varsa oraya taşı ve orada dene
 *   3. hata → vazgeç, sıradaki parçaya geç (kütüphanenin autoSkip'i)
 *
 * Yalnızca geçici akış hatalarında devreye girer; parça gerçekten bozuksa
 * (yaş kısıtı, kaldırılmış video) boşuna uğraşmaz.
 */

// Lavalink'in döndürdüğü "tekrar denenebilir" hata metinleri.
const TRANSIENT =
  /packet read error|http\s*(?:5\d\d|40[38]|410|429)|timed? ?out|timeout|io error|connection (?:reset|closed|refused)|econnreset|econnrefused|broken pipe|proxy/i;

/** Hata metni geçici bir akış/proxy hatası mı? */
export function isTransientStreamError(message) {
  return TRANSIENT.test(String(message ?? ''));
}

/** Parçayı düğümler arasında eşleştirmek için kararlı bir anahtar. */
export function trackKey(track) {
  return track?.info?.identifier ?? track?.info?.uri ?? track?.encoded ?? null;
}

export const RETRY_WINDOW_MS = 120_000;

/**
 * Deneme sayacını ilerletir. Aynı parça `windowMs` içinde tekrar hata
 * verirse aşama büyür; süre geçtiyse baştan başlar.
 */
export function nextAttempt(state, key, at, windowMs = RETRY_WINDOW_MS) {
  const fresh = !state || state.key !== key || at - state.at > windowMs;
  return { key, stage: fresh ? 1 : state.stage + 1, at };
}

/** Oyuncunun düğümü dışında, bağlı ve en az yüklü düğüm. */
export function findOtherNode(manager, player) {
  const candidates = manager?.nodeManager?.leastUsedNodes?.('cpuLavalink') ?? [];
  return (
    candidates.find(
      (node) => node?.connected && node.sessionId && node.id !== player?.node?.id,
    ) ?? null
  );
}

/** `manager` olaylarına yeniden deneme mantığını bağlar. */
export function installTrackFailover(manager, { recordEvent } = {}) {
  /** guildId → { key, stage, at } */
  const attempts = new Map();
  /** guildId → parça anahtarı: trackStart'ta düğüm değiştirilecek */
  const pendingMove = new Map();
  const note = (...args) => recordEvent?.(...args);

  manager.on('trackError', (player, track, payload) => {
    const message = payload?.exception?.message ?? payload?.message ?? '';
    if (!isTransientStreamError(message)) return;

    // Yalnızca Lavalink'in çözebildiği (encoded) parçalar yeniden denenebilir.
    if (!track?.encoded) return;

    const key = trackKey(track);
    const guildId = player?.guildId;
    if (!key || !guildId || !player?.queue) return;

    // Tekrar/kuyruk döngüsü açıkken kuyruk mantığı farklı işler; parçayı
    // kuyruğa kopyalamak sonra ikinci kez çalınmasına yol açar.
    if (player.repeatMode && player.repeatMode !== 'off') return;

    const title = track?.info?.title ?? '?';
    const state = nextAttempt(attempts.get(guildId), key, Date.now());

    if (state.stage > 2) {
      attempts.delete(guildId);
      pendingMove.delete(guildId);
      note('recover', `yeniden deneme hakkı bitti, atlanacak: ${title}`);
      return;
    }

    attempts.set(guildId, state);

    // Parçayı kuyruğun başına koy: kütüphane sıradaki parçayı alırken bunu
    // `queue.current` yapar ve parça yeniden başlar. `trackError` olayı
    // `trackEnd`'den önce geldiği için yarış yok.
    player.queue.tracks.unshift(track);

    if (state.stage === 1) {
      note('recover', `yeniden denenecek (1/2): ${title}`);
      log.warn(`[retry] ${guildId}: "${title}" akış hatası, aynı düğümde yeniden denenecek.`);
      return;
    }

    const target = findOtherNode(manager, player);
    if (!target) {
      note('recover', `yeniden denenecek (2/2): ${title}`);
      log.warn(`[retry] ${guildId}: "${title}" ikinci deneme, yedek düğüm yok.`);
      return;
    }

    pendingMove.set(guildId, key);
    note('node', `"${title}" yedek düğüme taşınacak (${target.id})`);
    log.warn(`[retry] ${guildId}: "${title}" ${player.node?.id} üzerinde çalınamadı, ${target.id} düğümüne taşınacak.`);
  });

  manager.on('trackStart', (player, track) => {
    const guildId = player?.guildId;
    const key = trackKey(track);
    if (!guildId) return;

    // Parça değiştiyse eski deneme geçmişini temizle.
    const state = attempts.get(guildId);
    if (state && key && state.key !== key) attempts.delete(guildId);

    if (!key || pendingMove.get(guildId) !== key) return;
    pendingMove.delete(guildId);

    const target = findOtherNode(manager, player);
    if (!target) return;

    player
      .changeNode(target.id)
      .then(() => {
        note('node', `yedek düğüme taşındı (${target.id}): ${track?.info?.title ?? '?'}`);
        log.warn(`[retry] ${guildId}: parça ${target.id} düğümüne taşındı.`);
      })
      .catch((error) => {
        log.error(
          `[retry] ${guildId}: düğüm değiştirilemedi:`,
          error?.message ?? error,
        );
      });
  });
}
