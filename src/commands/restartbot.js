import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { COLORS } from '../music/embeds.js';
import { isStaff, staffDeniedMessage } from '../permissions.js';
import { log } from '../config.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };

/**
 * `/restartbot` — süreci kapatıp panelin yeniden başlatmasını sağlar.
 *
 * Wispbyte'ın (ve çoğu Pterodactyl tabanlı panelin) **dıştan** restart API'si
 * yok. Ama panel, süreç çıktığında sunucuyu "çöktü" sayıp otomatik yeniden
 * başlatıyor. Bu yüzden komut: kısa bir uyarı verir, Discord bağlantısını
 * temiz kapatır ve `process.exit(1)` ile çıkar. Panel ~10-20 sn içinde botu
 * geri getirir.
 *
 * Dikkat: yeniden başlatma çalan müziği ve kuyrukları durdurur (Lavalink
 * oturumu bot tarafında saklanmıyor).
 */

// Aynı anda birden fazla isteği engelle; çift exit tuzağını önler.
let pending = false;

export default {
  data: new SlashCommandBuilder()
    .setName('restartbot')
    .setDescription('Botu yeniden başlatır (yalnızca yetkililer)')
    .setDMPermission(false),

  async execute(interaction, client) {
    if (!isStaff(interaction.member)) {
      return interaction.reply({
        embeds: [{ color: COLORS.danger, description: staffDeniedMessage() }],
        ...EPHEMERAL,
      });
    }

    if (pending) {
      return interaction.reply({
        embeds: [
          {
            color: COLORS.warning,
            description: 'Zaten yeniden başlatılıyorum, birkaç saniye bekle.',
          },
        ],
        ...EPHEMERAL,
      });
    }

    pending = true;
    const seconds = 5;

    await interaction.reply({
      embeds: [
        {
          color: COLORS.warning,
          description:
            `♻️ **Bot ${seconds} saniye içinde yeniden başlıyor.**\n` +
            'Çalan müzik durur; yeni komutları bot döndükten sonra ver.\n' +
            '-# Panel otomatik yeniden başlatma açıksa ~15 sn içinde geri gelir. ' +
            'Gelmezse panelden bir kez **Start** bas.',
        },
      ],
      ...EPHEMERAL,
    });

    log.warn(
      `[restart] ${interaction.user.tag} (${interaction.user.id}) yeniden başlatma istedi; ` +
        `${seconds} sn sonra çıkılıyor.`,
    );

    const timer = setTimeout(async () => {
      try {
        client.user?.setPresence({
          activities: [{ name: 'yeniden başlıyor...', type: 3 }],
          status: 'idle',
        });
      } catch {
        /* yok say */
      }

      try {
        await client.destroy();
      } catch (error) {
        log.error('[restart] Discord bağlantısı kapatılamadı:', error?.message ?? error);
      }

      // Panelin "çökme" algısını garantiye almak için sıfırdan farklı kod.
      process.exit(1);
    }, seconds * 1000);

    timer.unref?.();
  },
};
