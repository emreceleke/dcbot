import { PermissionsBitField } from 'discord.js';
import { config } from './config.js';

/**
 * Botun "yetkili" saydığı üyeler.
 *
 * Discord'un `Administrator` izni şart değil: sunucu sahibi, Yönetici izni
 * olanlar veya `ADMIN_ROLE_NAME` (varsayılan `ADMIN`) rolüne sahip olanlar.
 * Bu yüzden komutlar `setDefaultMemberPermissions` ile gizlenmiyor, kontrol
 * burada yapılıyor.
 */
const normalize = (name) => String(name ?? '').trim().toLocaleLowerCase('tr');

export function isStaff(member) {
  if (!member) return false;
  if (member.id === member.guild?.ownerId) return true;
  if (member.permissions?.has(PermissionsBitField.Flags.Administrator)) return true;

  const wanted = normalize(config.adminRoleName);
  return member.roles?.cache?.some((role) => normalize(role.name) === wanted) === true;
}

/** Yetkisiz kullanıcıya gösterilecek standart mesaj. */
export function staffDeniedMessage() {
  return (
    `Bu komut için sunucu sahibi, **Yönetici** izni veya ` +
    `**${config.adminRoleName}** rolü gerekiyor.`
  );
}
