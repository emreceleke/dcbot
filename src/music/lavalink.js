import { LavalinkManager } from 'lavalink-client';
import { config, log } from '../config.js';
import {
  recordEvent,
  recordNodeDisconnect,
  recordNodeReconnect,
  recordTrackError,
  recordTrackStuck,
} from '../diagnostics.js';
import { installTrackFailover } from './failover.js';

/**
 * Lavalink istemcisini kurar.
 *
 * Bot sesi kendisi işlemez: sesin tamamı Lavalink düğümünde çözülür/kodlanır,
 * bot yalnızca komut gönderir. Bu yüzden bot container'ında ffmpeg/opus gerekmez
 * ve RAM kullanımı ~150 MB civarında kalır.
 */
export function createLavalink(client) {
  const manager = new LavalinkManager({
    // Birden fazla düğüm tanımlanabilir (LAVALINK_2_*, LAVALINK_3_* ...).
    // Biri koparsa oynatıcı diğerine taşınır (aşağıdaki `autoMove`).
    nodes: config.lavalinkNodes.map((node) => ({
      id: node.id,
      host: node.host,
      port: node.port,
      authorization: node.password,
      secure: node.secure,
    })),

    // Discord'un ses gateway payload'larını Lavalink'e iletir.
    sendToShard: (guildId, payload) => {
      client.guilds.cache.get(guildId)?.shard?.send(payload);
    },

    // Hatalı/çalınmayan parçayı otomatik geç.
    autoSkip: true,
    // Düğüm kopunca oyuncuyu bağlı başka bir düğüme taşı (şarkı kaldığı
    // yerden sürer). Yedek düğüm yoksa oynatıcı donar, bekçi devreye girer.
    autoMove: true,
    // Kütüphanenin kendi yaşam döngüsü çağrıları süreci çökertmesin.
    catchLifeCycleRejections: true,

    client: {
      id: config.clientId,
      username: 'MusicBot',
    },

    playerOptions: {
      defaultSearchPlatform: config.searchPlatform,
      volumeDecrementer: 1,
      // Yeniden deneme akışı hata sayacını besler; kütüphanenin varsayılanı
      // (35 sn'de 3 hata) oynatıcıyı tümden yok edip kuyruğu kaybettirebilir.
      // Sınırı gevşetip kararı kendi yeniden deneme mantığımıza bırakıyoruz.
      maxErrorsPerTime: { threshold: 35_000, maxAmount: 6 },
      // Lavalink'ten kopunca tekrar bağlan, ama oyuncuyu hemen yok etme.
      onDisconnect: {
        autoReconnect: true,
        destroyPlayer: false,
      },
      // Kuyruk boşaldıktan 60 sn sonra ses kanalından çık.
      onEmptyQueue: {
        destroyAfterMs: 60_000,
      },
    },

    // Lavalink'in reddedeceği filtre/kaynak kombinasyonlarını istememek için.
    advancedOptions: {
      enableDebugEvents: config.logLevel === 'debug',
    },
  });

  manager.nodeManager.on('error', (node, error) => {
    log.error(`Lavalink düğümü "${node.id}" hata verdi:`, error?.message ?? error);
  });

  // Her düğümün ilk bağlantısı "yeniden bağlanma" sayılmaz; sonrakiler sayılır.
  const seenNodes = new Set();

  manager.nodeManager.on('connect', (node) => {
    if (!seenNodes.has(node.id)) {
      seenNodes.add(node.id);
      recordEvent('node', `Lavalink bağlandı (${node.id})`);
    } else {
      recordNodeReconnect(`Lavalink yeniden bağlandı (${node.id})`);
    }

    const target = `${node.options.host}:${node.options.port}${node.options.secure ? ' (SSL)' : ''}`;
    log.info(`Lavalink düğümüne bağlandı: ${node.id} → ${target}`);
    // Oturum devamlılığı: bot yeniden başlarsa çalan şarkı kaldığı yerden sürer.
    node.updateSession(true, 360_000);

    // Oturum devam ettirilemediyse oynatıcı "durdu" kalır ve kendiliğinden
    // başlamaz. Birkaç saniye sonra kuyruğu kaldığı yerden sürdürmeyi dene.
    const resumeTimer = setTimeout(() => resumePlayersOnNode(manager, node), 4_000);
    resumeTimer.unref?.();
  });

  // Discord'un ses bağlantısını kapattığı durum (WebSocketClosedEvent).
  // code: Discord'un kapatma kodu, byRemote: karşı taraf mı kapattı.
  manager.on('playerSocketClosed', (player, payload) => {
    recordEvent(
      'voice',
      `ses bağlantısı kapandı (kod ${payload?.code ?? '?'}${payload?.byRemote ? ', uzak taraf' : ''})`,
    );
    log.warn(
      `[voice] Discord ses bağlantısı kapandı: kod=${payload?.code ?? '?'} ` +
        `uzak=${payload?.byRemote ?? '?'} sebep="${payload?.reason ?? '?'}" guild=${player?.guildId ?? '?'}`,
    );
  });

  manager.nodeManager.on('disconnect', (node, reason) => {
    const code = reason?.code ?? reason?.status ?? '?';
    const detail = reason?.reason ?? reason?.msg ?? '';
    recordNodeDisconnect(
      `Lavalink koptu (${node.id}, kod ${code}${detail ? `: ${detail}` : ''})`,
    );
    log.warn(`Lavalink düğümü koptu: ${node.id} — ${JSON.stringify(reason)}`);
  });

  manager.on('trackStart', (player, track) => {
    recordEvent('track', `başladı: ${track?.info?.title ?? '?'}`);
  });

  manager.on('trackEnd', (player, track, payload) => {
    recordEvent('track', `bitti (${payload?.reason ?? '?'}): ${track?.info?.title ?? '?'}`);
  });

  // Lavalink "parça takıldı" bildirimi: pozisyon ilerlemez, ses kesilir.
  manager.on('trackStuck', (player, track, payload) => {
    recordTrackStuck(`takıldı: ${track?.info?.title ?? '?'}`);
    log.warn(
      `[stuck] Parça takıldı ("${track?.info?.title ?? '?'}") ` +
        `pos=${payload?.thresholdMs ?? '?'}ms guild=${player?.guildId ?? '?'}`,
    );
  });

  // Hem TrackExceptionEvent hem de istemci tarafı hatalar buraya düşer.
  manager.on('trackError', (player, track, payload) => {
    const exception = payload?.exception;
    recordTrackError(`hata: ${track?.info?.title ?? '?'} — ${exception?.message ?? payload?.message ?? 'bilinmiyor'}`);
    log.error(
      `Parça hatası ("${track?.info?.title ?? '?'}"): ${exception?.message ?? payload?.message ?? payload}`,
    );
  });

  // Geçici akış hatalarında parçayı yeniden dene / yedek düğüme taşı.
  installTrackFailover(manager, { recordEvent });

  return manager;
}

/**
 * Yeni oynatıcı için düğüm seçer: bağlı düğümler arasından **en az yüklü**
 * olanı (Lavalink CPU'su), eşitlikte daha az oyuncusu olanı. Böylece
 * tanımlı sıradan bağımsız olarak sağlıklı düğüm kullanılır.
 */
export function pickNode(manager) {
  const nodes = [...(manager?.nodeManager?.nodes?.values?.() ?? [])].filter(
    (node) => node?.connected && node.sessionId,
  );
  if (!nodes.length) return null;

  const load = (node) => {
    const value = Number(node.stats?.cpu?.lavalinkLoad);
    return Number.isFinite(value) ? value : 1;
  };
  const players = (node) => Number(node.stats?.players) || 0;

  return nodes.sort((a, b) => load(a) - load(b) || players(a) - players(b))[0];
}

/**
 * Düğüm yeniden bağlandıktan sonra, o düğümde durmuş kalmış oynatıcıları
 * kaldıkları yerden sürdürür.
 *
 * Lavalink oturumu devam ettiremediyse (düğüm yeniden başladı) oynatıcı
 * object'i durur ama node'da karşılığı yoktur; ses gelmez ve oynatıcı
 * kendiliğinden başlamaz. Oturum devam ettiyse `playing` zaten `true` olur
 * ve bu fonksiyon hiçbir şey yapmaz.
 */
export function resumePlayersOnNode(manager, node) {
  if (!node?.connected) return;

  for (const player of manager?.players?.values?.() ?? []) {
    if (player?.node?.id !== node.id) continue;
    if (player.paused || player.playing) continue;
    if (player.connected === false) continue;

    const current = player.queue?.current;
    if (!current?.encoded) continue;

    const duration = Number(current.info?.duration) || 0;
    const last = Math.max(0, Number(player.lastPosition) || 0);
    const position = duration > 0 ? Math.min(last, Math.max(0, duration - 1_000)) : last;

    player
      .play({ position, noReplace: false })
      .then(() => {
        recordEvent('node', `düğüm dönüşünde sürdürüldü: ${current.info?.title ?? '?'}`);
        log.warn(
          `[recover] ${player.guildId}: düğüm dönüşünde parça sürdürüldü (${node.id}).`,
        );
      })
      .catch((error) => {
        log.error(
          `[recover] ${player.guildId}: düğüm dönüşünde sürdürülemedi:`,
          error?.message ?? error,
        );
      });
  }
}
