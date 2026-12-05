import { readFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';

/**
 * Süreç ve konteyner teşhisi.
 *
 * Amaç: "bot takıldı" dendiğinde suçun **Node sürecinde**, **Wispbyte
 * konteynerinde** (RAM/CPU limiti) veya **Lavalink düğümünde** olduğunu
 * birbirinden ayırabilmek. Hepsi sayısal, tahmin yok.
 *
 * - `monitorEventLoopDelay`: olay döngüsü kilitlenirse (CPU limiti, bloklayan
 *   iş) buradaki `max` sıçrar. Ses Lavalink'te çalınır ama Discord'a cevap
 *   veremeyen bot "donmuş" görünür.
 * - CPU örneklemesi: iki `/status` çağrısı arasındaki kullanım yüzdesi.
 * - cgroup okuması: konteynerin gerçek RAM limiti/usage değeri (Wispbyte 512 MB).
 * - Sayaçlar: kaç kez node koptu, parça takıldı, oynatıcı ilerlemedi.
 */
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

const counters = {
  startedAt: Date.now(),
  nodeDisconnects: 0,
  lastNodeDisconnectAt: null,
  nodeReconnects: 0,
  lastNodeReconnectAt: null,
  trackStucks: 0,
  lastTrackStuckAt: null,
  trackErrors: 0,
  lastTrackErrorAt: null,
  playerStalls: 0,
  lastPlayerStallAt: null,
  recoveries: 0,
  lastRecoveryAt: null,
  autoSkips: 0,
  lastAutoSkipAt: null,
};

let cpuBase = process.cpuUsage();
let cpuBaseAt = Date.now();

/**
 * Son olaylar halkası (en fazla 40 kayıt).
 *
 * `/status` bunu "son olaylar" olarak gösterir: parça başladı → Lavalink
 * koptu → yeniden bağlandı → pozisyon dondu gibi bir zaman çizgisi, takılma
 * anında ne olduğunu tek bakışta söyler.
 */
const events = [];
const MAX_EVENTS = 40;

export function recordEvent(type, message) {
  events.push({ at: Date.now(), type, message: String(message ?? '').slice(0, 160) });
  if (events.length > MAX_EVENTS) events.shift();
}

export function getRecentEvents(limit = 10) {
  return events.slice(-limit);
}

export function recordNodeDisconnect(detail = '') {
  counters.nodeDisconnects += 1;
  counters.lastNodeDisconnectAt = Date.now();
  recordEvent('node', detail || 'Lavalink bağlantısı koptu');
}

export function recordNodeReconnect(detail = '') {
  counters.nodeReconnects += 1;
  counters.lastNodeReconnectAt = Date.now();
  recordEvent('node', detail || 'Lavalink yeniden bağlandı');
}

export function recordTrackStuck(detail = '') {
  counters.trackStucks += 1;
  counters.lastTrackStuckAt = Date.now();
  recordEvent('stuck', detail || 'parça takıldı');
}

export function recordTrackError(detail = '') {
  counters.trackErrors += 1;
  counters.lastTrackErrorAt = Date.now();
  recordEvent('error', detail || 'parça hatası');
}

export function recordPlayerStall(detail = '') {
  counters.playerStalls += 1;
  counters.lastPlayerStallAt = Date.now();
  recordEvent('stall', detail || 'pozisyon ilerlemedi');
}

export function recordRecovery(detail = '') {
  counters.recoveries += 1;
  counters.lastRecoveryAt = Date.now();
  recordEvent('recover', detail || 'takılan parça baştan başlatıldı');
}

export function recordAutoSkip(detail = '') {
  counters.autoSkips += 1;
  counters.lastAutoSkipAt = Date.now();
  recordEvent('skip', detail || 'takılan parça atlandı');
}

export function getCounters() {
  return { ...counters };
}

/** Süreç CPU kullanımı (%1 çekirdek); son çağrıdan bu yana. */
export function sampleCpuPercent() {
  const diff = process.cpuUsage(cpuBase);
  const elapsedMs = Math.max(1, Date.now() - cpuBaseAt);

  cpuBase = process.cpuUsage();
  cpuBaseAt = Date.now();

  return ((diff.user + diff.system) / 1000 / elapsedMs) * 100;
}

/**
 * Olay döngüsü gecikmesi (ms).
 *
 * Okunduktan sonra histogram sıfırlanır: her `/status` "son ölçümden beri"
 * olan en kötü gecikmeyi gösterir. Böylece açılıştaki tek bir sıçrama sonsuza
 * kadar "kilitlendi" uyarısı üretmez.
 */
export function sampleEventLoop() {
  const sample = {
    meanMs: loop.mean / 1e6,
    p99Ms: loop.percentile(99) / 1e6,
    maxMs: loop.max / 1e6,
  };

  loop.reset();
  return sample;
}

/**
 * Konteyner RAM limiti/usage (cgroup v2 veya v1).
 * Docker/Pterodactyl dışında (ör. Windows'ta geliştirme) `null` döner.
 */
export async function readContainerMemory() {
  const candidates = [
    ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.current'],
    ['/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes'],
  ];

  for (const [limitFile, usageFile] of candidates) {
    try {
      const limitRaw = (await readFile(limitFile, 'utf8')).trim();
      const usageRaw = (await readFile(usageFile, 'utf8')).trim();

      const usage = Number(usageRaw);
      if (!Number.isFinite(usage) || usage <= 0) continue;

      const limit = limitRaw === 'max' ? null : Number(limitRaw);
      // cgroup v1 "sınırsız" için çok büyük bir sayı yazar.
      if (Number.isFinite(limit) && limit > 1e14) return { limit: null, usage, source: limitFile };

      return { limit: Number.isFinite(limit) ? limit : null, usage, source: limitFile };
    } catch {
      // sıradaki adayı dene
    }
  }

  return null;
}

/** Baytı okunur MB'a çevirir. */
export function mb(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

/** ms'yi "2 gün 4 saat" / "12 dk" gibi kısaltır. */
export function humanDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} sn`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} dk`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} sa ${minutes % 60} dk`;

  return `${Math.floor(hours / 24)} gün ${hours % 24} sa`;
}

/** "3 dk önce" / "şimdi" */
export function timeAgo(timestamp) {
  if (!timestamp) return 'hiç';
  const diff = Date.now() - timestamp;
  if (diff < 2000) return 'şimdi';
  return `${humanDuration(diff)} önce`;
}
