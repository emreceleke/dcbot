import { LavalinkManager } from 'lavalink-client';
import { config, log } from '../config.js';
import {
  recordEvent,
  recordNodeDisconnect,
  recordNodeReconnect,
  recordTrackError,
  recordTrackStuck,
} from '../diagnostics.js';

/**
 * Lavalink istemcisini kurar.
 *
 * Bot sesi kendisi işlemez: sesin tamamı Lavalink düğümünde çözülür/kodlanır,
 * bot yalnızca komut gönderir. Bu yüzden bot container'ında ffmpeg/opus gerekmez
 * ve RAM kullanımı ~150 MB civarında kalır.
 */
export function createLavalink(client) {
  const manager = new LavalinkManager({
    nodes: [
      {
        id: config.lavalink.name,
        host: config.lavalink.host,
        port: config.lavalink.port,
        authorization: config.lavalink.password,
        secure: config.lavalink.secure,
      },
    ],

    // Discord'un ses gateway payload'larını Lavalink'e iletir.
    sendToShard: (guildId, payload) => {
      client.guilds.cache.get(guildId)?.shard?.send(payload);
    },

    // Hatalı/çalınmayan parçayı otomatik geç.
    autoSkip: true,

    client: {
      id: config.clientId,
      username: 'MusicBot',
    },

    playerOptions: {
      defaultSearchPlatform: config.searchPlatform,
      volumeDecrementer: 1,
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

  // İlk bağlantı "yeniden bağlanma" sayılmaz; sonrakiler sayılır.
  let firstConnect = true;

  manager.nodeManager.on('connect', (node) => {
    if (firstConnect) {
      firstConnect = false;
      recordEvent('node', `Lavalink bağlandı (${node.id})`);
    } else {
      recordNodeReconnect(`Lavalink yeniden bağlandı (${node.id})`);
    }

    const target = `${config.lavalink.host}:${config.lavalink.port}${config.lavalink.secure ? ' (SSL)' : ''}`;
    log.info(`Lavalink düğümüne bağlandı: ${node.id} → ${target}`);
    // Oturum devamlılığı: bot yeniden başlarsa çalan şarkı kaldığı yerden sürer.
    node.updateSession(true, 360_000);
  });

  manager.nodeManager.on('disconnect', (node, reason) => {
    const code = reason?.code ?? reason?.status ?? '?';
    recordNodeDisconnect(`Lavalink koptu (${node.id}, kod ${code})`);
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

  return manager;
}
