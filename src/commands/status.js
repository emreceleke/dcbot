import { MessageFlags, SlashCommandBuilder, version as discordVersion } from 'discord.js';
import { config } from '../config.js';
import {
  getCounters,
  getRecentEvents,
  humanDuration,
  mb,
  readContainerMemory,
  sampleCpuPercent,
  sampleEventLoop,
  timeAgo,
} from '../diagnostics.js';
import { isStaff, staffDeniedMessage } from '../permissions.js';
import { COLORS, displayPosition } from '../music/embeds.js';
import { getLastRefresh } from '../music/nowPlaying.js';
import { getPlayerHealth } from '../music/watchdog.js';

/**
 * `/status` — "bot takıldı" dendiğinde suçlu kim: Node süreci mi, Wispbyte
 * konteyneri mi, Lavalink düğümü mi?
 *
 * Tüm değerler canlı ölçüm; tahmin yok. Komut yalnızca **o an** bakmaz,
 * açılıştan beri biriken sayaçları da gösterir (kopma, takılma, hata).
 */
const EPHEMERAL = { flags: MessageFlags.Ephemeral };

const ms = (value, digits = 0) => `${Number(value).toFixed(digits)}`;

function uptimeText() {
  return humanDuration(process.uptime() * 1000);
}

function processField(container, cpuPercent, loopStats) {
  const mem = process.memoryUsage();
  const lines = [
    `Çalışma: **${uptimeText()}** · Node ${process.version} · discord.js ${discordVersion}`,
    `RAM: **${mb(mem.rss)}** (heap ${mb(mem.heapUsed)}/${mb(mem.heapTotal)})`,
  ];

  if (container?.limit) {
    const percent = Math.round((container.usage / container.limit) * 100);
    lines.push(`Konteyner: **${mb(container.usage)} / ${mb(container.limit)}** (%${percent})`);
  } else if (container) {
    lines.push(`Konteyner: **${mb(container.usage)}** (limit okunamadı)`);
  } else {
    lines.push('Konteyner: limit okunamadı (cgroup yok)');
  }

  lines.push(
    `CPU: **%${ms(cpuPercent, 1)}** (1 çekirdek)`,
    `Olay döngüsü: ort. **${ms(loopStats.meanMs, 1)} ms** · p99 **${ms(loopStats.p99Ms, 1)} ms** · maks **${ms(loopStats.maxMs, 1)} ms** (son ölçümden beri)`,
  );

  return lines.join('\n');
}

function nodeField(node, counters, allNodes = []) {
  if (!node) return 'Düğüm tanımlı değil.';

  const stats = node.stats ?? {};
  const ping = Number.isFinite(node.heartBeatPing) ? Math.round(node.heartBeatPing) : '—';
  const lines = [
    `Durum: **${node.connected ? 'bağlı' : 'KOPUK'}** · ping **${ping} ms**`,
    `Oyuncu: **${stats.players ?? '—'}** / çalan **${stats.playingPlayers ?? '—'}**`,
  ];

  if (stats.cpu) {
    lines.push(
      `CPU: sistem %${ms(stats.cpu.systemLoad * 100)} · lavalink %${ms(stats.cpu.lavalinkLoad * 100)} (${stats.cpu.cores} çekirdek)`,
    );
  }

  if (stats.memory) {
    lines.push(`RAM: ${mb(stats.memory.used)} / ${mb(stats.memory.allocated)}`);
  }

  const frames = stats.frameStats;
  if (frames) {
    lines.push(
      `Frame: ${frames.sent ?? 0} gönderildi · **${frames.deficit ?? 0} eksik** · ${frames.nulled ?? 0} boş`,
    );
  }

  const backups = allNodes.filter((entry) => entry.id !== node.id);
  if (backups.length) {
    lines.push(
      `Yedek: ${backups
        .map((entry) => {
          const load = Number(entry.stats?.cpu?.lavalinkLoad);
          const loadText = Number.isFinite(load) ? ` %${ms(load * 100)}` : '';
          return `**${entry.id}** ${entry.connected ? 'bağlı' : 'KOPUK'}${loadText}`;
        })
        .join(' · ')}`,
    );
  }

  lines.push(
    `Kopma: **${counters.nodeDisconnects}** (son ${timeAgo(counters.lastNodeDisconnectAt)}) · ` +
      `yeniden bağlanma: **${counters.nodeReconnects}**`,
  );

  return lines.join('\n');
}

function playerField(client, guildId) {
  const player = client.lavalink?.getPlayer(guildId);
  if (!player?.queue?.current) return 'Bu sunucuda çalan parça yok.';

  const health = getPlayerHealth(guildId);
  const current = player.queue.current;
  const durationMs = current.info?.duration ?? 0;
  const position = humanDuration(displayPosition(player, durationMs));
  const duration = humanDuration(durationMs);

  const lines = [
    `Durum: **${player.paused ? 'duraklatıldı' : player.playing ? 'çalıyor' : 'durdu'}** · ${position} / ${duration}`,
    `Parça: **${String(current.info?.title ?? '?').slice(0, 60)}**`,
    `Ses bağlantısı: **${player.connected === false ? 'KOPUK' : 'bağlı'}** · ` +
      `son ilerleme: **${health ? timeAgo(health.lastChangeAt) : 'ilk ölçüm bekleniyor (≤10 sn)'}** · ` +
      `kart güncellemesi: **${timeAgo(getLastRefresh(guildId))}**`,
  ];

  if (health && health.stalledForMs > 20_000) {
    lines.push(`⚠️ Lavalink pozisyonu **${Math.round(health.stalledForMs / 1000)} sn**dir ilerlemiyor.`);
  }

  return lines.join('\n');
}

const EVENT_ICONS = {
  track: '🎵',
  node: '🔗',
  stuck: '⛔',
  error: '⚠️',
  voice: '🔇',
  stall: '🐢',
  recover: '🔄',
  skip: '⏭️',
};

const clock = (at) =>
  new Date(at).toLocaleTimeString('tr-TR', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/** Son olaylar: "parça başladı → node koptu → pozisyon dondu" zaman çizgisi. */
function eventsField(limit = 8) {
  const list = getRecentEvents(limit);
  if (!list.length) return 'Henüz kayda değer olay yok.';

  return list
    .map((event) => {
      const icon = EVENT_ICONS[event.type] ?? '•';
      return `\`${clock(event.at)}\` ${icon} ${event.message.slice(0, 70)}`;
    })
    .join('\n')
    .slice(0, 1024);
}

function verdict(client, { container, cpuPercent, loopStats, node, counters, guildId }) {
  const flags = [];
  const stats = node?.stats ?? {};
  const ping = node?.heartBeatPing;

  if (container?.limit) {
    const ratio = container.usage / container.limit;
    const percent = Math.round(ratio * 100);

    if (ratio >= 0.9) {
      flags.push(
        `⛔ **Konteyner belleği %${percent}** (${mb(container.usage)}/${mb(container.limit)}). ` +
          'OOM sınırındasın — bu Wispbyte kaynaklı.',
      );
    } else if (ratio >= 0.75) {
      flags.push(`⚠️ Konteyner belleği %${percent} — RAM daralıyor olabilir (Wispbyte).`);
    }
  }

  if (loopStats.maxMs >= 1000) {
    flags.push(
      `⛔ **Olay döngüsü ${ms(loopStats.maxMs / 1000, 1)} sn kilitlendi.** Süreç CPU'ya takılmış: ` +
        'Wispbyte CPU limiti veya Node içinde bloklayan bir iş.',
    );
  } else if (loopStats.maxMs >= 300) {
    flags.push(`⚠️ Olay döngüsü en fazla **${ms(loopStats.maxMs)} ms** gecikti (anlık CPU sıkışması).`);
  }

  if (cpuPercent >= 90) {
    flags.push(`⚠️ Süreç CPU'su %${ms(cpuPercent)} — host CPU limitine dayanmış olabilir.`);
  }

  if (!node) {
    flags.push('⛔ Lavalink düğümü tanımlı değil.');
  } else if (!node.connected) {
    flags.push('⛔ **Lavalink bağlantısı kopuk.** Sorun botta değil, node/host tarafında.');
  } else if (Number.isFinite(ping) && ping > 300) {
    flags.push(`⚠️ Lavalink ping **${ping} ms** — public node yoğun.`);
  }

  if (Number.isFinite(stats.players) && stats.players > 500) {
    flags.push(
      `ℹ️ Paylaşılan Lavalink düğümünde **${stats.players}** oyuncu var ` +
        `(${stats.playingPlayers ?? '?'} tanesi çalıyor). Bu yoğunlukta parça ortasında takılma ` +
        '**node kaynaklı** olabilir — bot/Wispbyte değil.',
    );
  }

  if (Number.isFinite(stats.frameStats?.deficit) && stats.frameStats.deficit > 0) {
    flags.push(
      `⚠️ Lavalink frame eksiği: **${stats.frameStats.deficit}** — node tarafında ses kesintisi yaşanmış.`,
    );
  }

  if (counters.trackStucks) {
    flags.push(
      `ℹ️ **${counters.trackStucks}** parça "stuck" bildirdi (son ${timeAgo(counters.lastTrackStuckAt)}).`,
    );
  }

  if (counters.playerStalls) {
    flags.push(
      `ℹ️ Oynatıcı **${counters.playerStalls}** kez takıldı (son ${timeAgo(counters.lastPlayerStallAt)}).` +
        (node?.connected ? ' Node bağlıyken ses akmadı: voice/node tarafı.' : ' Node kopukken.'),
    );
  }

  if (counters.recoveries) {
    flags.push(
      `🔄 Takılan parça **${counters.recoveries}** kez baştan başlatıldı ` +
        `(son ${timeAgo(counters.lastRecoveryAt)}).`,
    );
  }

  if (counters.autoSkips) {
    flags.push(
      `⏭️ Kurtarılamayan **${counters.autoSkips}** parça otomatik atlandı ` +
        `(son ${timeAgo(counters.lastAutoSkipAt)}).`,
    );
  }

  const player = client.lavalink?.getPlayer(guildId);
  if (player && !player.paused && player.playing) {
    const health = getPlayerHealth(guildId);
    if (health && health.stalledForMs > 60_000 && node?.connected) {
      flags.push('⚠️ Parça çalıyor görünüyor ama pozisyon 1 dakikadır ilerlemiyor.');
    }
  }

  if (!flags.length) {
    flags.push('✅ Şu an belirgin bir sorun görünmüyor. Takılma anında tekrar çalıştır.');
  }

  return flags.join('\n');
}

export default {
  data: new SlashCommandBuilder()
    .setName('status')
    .setDescription('Bot, konteyner ve Lavalink teşhisi')
    .setDMPermission(false),

  async execute(interaction, client) {
    if (!isStaff(interaction.member)) {
      return interaction.reply({
        embeds: [{ color: COLORS.danger, description: staffDeniedMessage() }],
        ...EPHEMERAL,
      });
    }

    const latency = Date.now() - interaction.createdTimestamp;
    await interaction.deferReply(EPHEMERAL);

    const counters = getCounters();
    const cpuPercent = sampleCpuPercent();
    const loopStats = sampleEventLoop();
    const container = await readContainerMemory();

    const nodes = client.lavalink?.nodeManager?.nodes;
    const allNodes = [...(nodes?.values?.() ?? [])];
    const guildId = interaction.guild.id;

    // Teşhiste önce bu sunucunun çaldığı düğüme bak; yoksa birincil düğüm.
    const node =
      client.lavalink?.getPlayer(guildId)?.node ??
      nodes?.get?.(config.lavalink.name) ??
      allNodes[0] ??
      null;

    const embed = {
      color: COLORS.primary,
      title: '🩺  Teşhis',
      description: verdict(client, { container, cpuPercent, loopStats, node, counters, guildId }),
      fields: [
        { name: '🖥️ Bot süreci', value: processField(container, cpuPercent, loopStats) },
        {
          name: `🔗 Lavalink (${node?.id ?? config.lavalink.name})`,
          value: nodeField(node, counters, allNodes),
        },
        { name: '🎵 Bu sunucu', value: playerField(client, guildId) },
        { name: '📜 Son olaylar', value: eventsField() },
        {
          name: '⏱️ Gecikmeler',
          value:
            `Komut: **${latency} ms** · Gateway: **${client.ws.ping} ms** · ` +
            `açılıştan beri: **${uptimeText()}**`,
          inline: false,
        },
      ],
      footer: {
        text:
          'Bot cevap veriyorsa süreç ayakta; ses yoksa Lavalink/voice tarafı. ' +
          'Bot hiç cevap vermiyorsa süreç donmuş/OOM olmuştur.',
      },
    };

    return interaction.editReply({ embeds: [embed] });
  },
};
