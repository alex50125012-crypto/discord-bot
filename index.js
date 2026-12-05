require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client, GatewayIntentBits, Events, SlashCommandBuilder, PermissionFlagsBits,
  ChannelType, OverwriteType, InteractionContextType, MessageFlags,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} = require('discord.js');

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers], // GuildMembers = 자동역할용 (포털에서 켜야 함)
});
const EPH = MessageFlags.Ephemeral;
const T = ChannelType;

/* ───────────── 데이터 저장 (data.json 하나로 통합) ───────────── */
const DB_PATH = path.join(__dirname, 'data.json');
let db = { autorole: {}, backups: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_PATH, 'utf8')) }; } catch {}
const save = () => fs.writeFileSync(DB_PATH, JSON.stringify(db));

/* ───────────── 명령어 정의 ───────────── */
const G = InteractionContextType.Guild;
const commands = [
  new SlashCommandBuilder().setName('밴').setDescription('유저를 서버에서 차단합니다')
    .addUserOption(o => o.setName('유저').setDescription('차단할 유저').setRequired(true))
    .addStringOption(o => o.setName('사유').setDescription('차단 사유'))
    .addIntegerOption(o => o.setName('메시지삭제').setDescription('삭제할 최근 메시지 일수 (0~7)').setMinValue(0).setMaxValue(7))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers).setContexts(G),

  new SlashCommandBuilder().setName('타임아웃').setDescription('유저를 일정 시간 동안 채팅/음성 제한합니다')
    .addUserOption(o => o.setName('유저').setDescription('대상 유저').setRequired(true))
    .addIntegerOption(o => o.setName('분').setDescription('제한 시간(분, 최대 40320). 0 입력 시 해제').setRequired(true).setMinValue(0).setMaxValue(40320))
    .addStringOption(o => o.setName('사유').setDescription('사유'))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers).setContexts(G),

  new SlashCommandBuilder().setName('자동역할').setDescription('서버 입장 시 자동으로 지급할 역할 설정')
    .addSubcommand(s => s.setName('설정').setDescription('자동 지급할 역할 설정')
      .addRoleOption(o => o.setName('역할').setDescription('지급할 역할').setRequired(true)))
    .addSubcommand(s => s.setName('해제').setDescription('자동 역할 해제'))
    .addSubcommand(s => s.setName('확인').setDescription('현재 설정 확인'))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild).setContexts(G),

  new SlashCommandBuilder().setName('서버초기화').setDescription('모든 채널과 역할을 삭제합니다 (서버 주인 전용)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator).setContexts(G),

  new SlashCommandBuilder().setName('서버복사').setDescription('이 서버의 역할/채널/권한 구조를 저장합니다')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator).setContexts(G),

  new SlashCommandBuilder().setName('서버붙여넣기').setDescription('복사해 둔 서버 구조를 이 서버에 적용합니다 (서버 주인 전용)')
    .addStringOption(o => o.setName('코드').setDescription('서버복사로 받은 코드').setRequired(true).setAutocomplete(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator).setContexts(G),
];

/* ───────────── 공통 유틸 ───────────── */
function hierarchyError(i, member) {
  if (!member) return null;
  if (member.id === i.user.id) return '자기 자신에게는 사용할 수 없어요.';
  if (member.id === i.guild.ownerId) return '서버 주인에게는 사용할 수 없어요.';
  if (i.user.id !== i.guild.ownerId && member.roles.highest.position >= i.member.roles.highest.position)
    return '나와 같거나 높은 역할을 가진 유저예요.';
  return null;
}

// 확인 버튼 (진행/취소). 진행 누르면 true
async function confirm(i, text) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('yes').setLabel('진행').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('no').setLabel('취소').setStyle(ButtonStyle.Secondary),
  );
  await i.reply({ content: text, components: [row], flags: EPH });
  const msg = await i.fetchReply();
  try {
    const c = await msg.awaitMessageComponent({ filter: x => x.user.id === i.user.id, time: 30000 });
    if (c.customId === 'yes') { await c.update({ content: '⏳ 준비 중...', components: [] }); return true; }
    await c.update({ content: '취소했어요.', components: [] });
  } catch {
    await i.editReply({ content: '시간이 지나 취소됐어요.', components: [] }).catch(() => {});
  }
  return false;
}

// 모든 채널 + 삭제 가능한 역할 제거 (keepId 채널은 유지)
async function wipe(guild, keepId) {
  let failed = 0;
  const chans = await guild.channels.fetch();
  for (const c of chans.values()) {
    if (!c || c.id === keepId) continue;
    try { await c.delete('서버 초기화'); } catch { failed++; } // 커뮤니티 필수 채널 등은 삭제 불가
  }
  await guild.roles.fetch();
  for (const r of [...guild.roles.cache.values()]) {
    if (r.id === guild.id || r.managed || !r.editable) continue;
    try { await r.delete('서버 초기화'); } catch { failed++; }
  }
  return failed;
}

/* ───────────── 서버 복사 (스냅샷) ─────────────
   저장 순서: 서버설정 → 역할(높은 순) → 카테고리 → 채널
   채널 권한은 역할 ID 대신 "역할 번호(r0,r1..)"로 저장해서
   다른 서버에 붙여넣어도 새로 만든 역할과 정확히 연결돼요. */
const TEXTLIKE = [T.GuildText, T.GuildAnnouncement, T.GuildForum, T.GuildMedia];
const VOICELIKE = [T.GuildVoice, T.GuildStageVoice];

async function takeSnapshot(guild) {
  await guild.roles.fetch();
  await guild.channels.fetch();

  const roles = [...guild.roles.cache.values()]
    .filter(r => r.id !== guild.id && !r.managed)   // @everyone, 봇 전용 역할 제외
    .sort((a, b) => b.position - a.position);       // 높은 역할부터
  const key = new Map([[guild.id, 'everyone']]);
  roles.forEach((r, n) => key.set(r.id, 'r' + n));

  const chans = [...guild.channels.cache.values()]
    .filter(c => c && !c.isThread())
    .sort((a, b) => a.rawPosition - b.rawPosition);

  const rec = c => {
    const opts = {};
    if (TEXTLIKE.includes(c.type)) {
      if (c.topic) opts.topic = c.topic;
      opts.nsfw = !!c.nsfw;
      if (c.rateLimitPerUser) opts.rateLimitPerUser = c.rateLimitPerUser;
    }
    if (VOICELIKE.includes(c.type) && c.userLimit) opts.userLimit = c.userLimit;
    return {
      id: c.id, name: c.name, type: c.type, parentId: c.parentId ?? null, opts,
      overwrites: [...c.permissionOverwrites.cache.values()]
        .filter(o => o.type === OverwriteType.Role && key.has(o.id)) // 유저 개별 권한은 제외
        .map(o => ({ role: key.get(o.id), allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() })),
    };
  };

  let icon = null;
  try {
    const url = guild.iconURL({ extension: 'png', size: 512 });
    if (url) {
      const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
      icon = 'data:image/png;base64,' + buf.toString('base64');
    }
  } catch {}

  return {
    name: guild.name, icon,
    verificationLevel: guild.verificationLevel,
    notifications: guild.defaultMessageNotifications,
    contentFilter: guild.explicitContentFilter,
    everyone: guild.roles.everyone.permissions.bitfield.toString(),
    roles: roles.map((r, n) => ({
      key: 'r' + n, name: r.name, color: r.color, hoist: r.hoist,
      mentionable: r.mentionable, permissions: r.permissions.bitfield.toString(),
    })),
    channels: chans.map(rec),
  };
}

/* ───────────── 서버 붙여넣기 (빌드) ─────────────
   순서: 서버설정 → @everyone 권한 → 역할(높은 순) → 카테고리 → 채널(부모+권한 포함)
   ※ 역할이 먼저 있어야 채널 권한에 연결 가능, 카테고리가 먼저 있어야 채널의 부모로 지정 가능 */
const FALLBACK = {
  [T.GuildAnnouncement]: T.GuildText, [T.GuildForum]: T.GuildText,
  [T.GuildMedia]: T.GuildText, [T.GuildStageVoice]: T.GuildVoice,
};

async function build(guild, d) {
  const fails = [];
  let nr = 0, nc = 0;
  const roleMap = new Map([['everyone', guild.id]]);
  const catMap = new Map();

  try {
    await guild.edit({
      name: d.name, ...(d.icon && { icon: d.icon }),
      verificationLevel: d.verificationLevel,
      defaultMessageNotifications: d.notifications,
      explicitContentFilter: d.contentFilter,
      reason: '서버 붙여넣기',
    });
  } catch { fails.push('서버 설정'); }

  try { await guild.roles.everyone.setPermissions(BigInt(d.everyone)); } catch { fails.push('@everyone 권한'); }

  // 높은 역할부터 생성 → 새 역할은 항상 맨 아래에 쌓이므로 원래 순서가 그대로 재현됨
  for (const r of d.roles) {
    try {
      const nrole = await guild.roles.create({
        name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable,
        permissions: BigInt(r.permissions), reason: '서버 붙여넣기',
      });
      roleMap.set(r.key, nrole.id); nr++;
    } catch { fails.push(`역할 ${r.name}`); }
  }

  const perms = c => c.overwrites.filter(o => roleMap.has(o.role)).map(o => ({
    id: roleMap.get(o.role), type: OverwriteType.Role, allow: BigInt(o.allow), deny: BigInt(o.deny),
  }));

  const make = async (c, parent) => {
    const base = { name: c.name, parent, permissionOverwrites: perms(c), ...c.opts, reason: '서버 붙여넣기' };
    let err;
    for (const type of [c.type, FALLBACK[c.type]].filter(x => x !== undefined)) {
      try { return await guild.channels.create({ ...base, type }); } catch (e) { err = e; }
    }
    throw err;
  };

  for (const c of d.channels.filter(x => x.type === T.GuildCategory)) {
    try { catMap.set(c.id, (await make(c)).id); nc++; } catch { fails.push(`카테고리 ${c.name}`); }
  }
  for (const c of d.channels.filter(x => x.type !== T.GuildCategory)) {
    try { await make(c, c.parentId ? catMap.get(c.parentId) : undefined); nc++; } catch { fails.push(`채널 ${c.name}`); }
  }
  return { nr, nc, fails };
}

/* ───────────── 명령어 처리 ───────────── */
const handlers = {
  async 밴(i) {
    const user = i.options.getUser('유저');
    const reason = i.options.getString('사유') ?? '사유 없음';
    const days = i.options.getInteger('메시지삭제') ?? 0;
    const member = await i.guild.members.fetch(user.id).catch(() => null);
    const err = hierarchyError(i, member) || (member && !member.bannable ? '봇보다 높은 역할이라 밴할 수 없어요.' : null)
      || (user.id === client.user.id ? '저는 밴할 수 없어요.' : null);
    if (err) return i.reply({ content: '❌ ' + err, flags: EPH });
    await i.guild.members.ban(user, { reason: `${i.user.username}: ${reason}`, deleteMessageSeconds: days * 86400 });
    return i.reply(`🔨 **${user.username}** 님을 밴했어요.\n사유: ${reason}`);
  },

  async 타임아웃(i) {
    const user = i.options.getUser('유저');
    const min = i.options.getInteger('분');
    const reason = i.options.getString('사유') ?? '사유 없음';
    const member = await i.guild.members.fetch(user.id).catch(() => null);
    if (!member) return i.reply({ content: '❌ 서버에 없는 유저예요.', flags: EPH });
    const err = hierarchyError(i, member) || (!member.moderatable ? '봇보다 높은 역할이라 처리할 수 없어요.' : null);
    if (err) return i.reply({ content: '❌ ' + err, flags: EPH });
    await member.timeout(min > 0 ? min * 60000 : null, `${i.user.username}: ${reason}`);
    return i.reply(min > 0
      ? `⏱️ **${user.username}** 님을 ${min}분 동안 타임아웃했어요.\n사유: ${reason}`
      : `✅ **${user.username}** 님의 타임아웃을 해제했어요.`);
  },

  async 자동역할(i) {
    const sub = i.options.getSubcommand();
    if (sub === '설정') {
      const role = i.options.getRole('역할');
      if (role.id === i.guild.id || role.managed) return i.reply({ content: '❌ 지급할 수 없는 역할이에요.', flags: EPH });
      if (!role.editable) return i.reply({ content: '❌ 봇 역할이 해당 역할보다 위에 있어야 해요. (서버 설정 → 역할)', flags: EPH });
      db.autorole[i.guild.id] = role.id; save();
      return i.reply({ content: `✅ 이제 새로 들어오는 유저에게 ${role} 역할을 자동으로 지급해요.`, flags: EPH });
    }
    if (sub === '해제') {
      delete db.autorole[i.guild.id]; save();
      return i.reply({ content: '✅ 자동 역할을 해제했어요.', flags: EPH });
    }
    const id = db.autorole[i.guild.id];
    return i.reply({ content: id ? `현재 자동 역할: <@&${id}>` : '설정된 자동 역할이 없어요.', flags: EPH });
  },

  async 서버초기화(i) {
    const guild = i.guild;
    if (i.user.id !== guild.ownerId) return i.reply({ content: '❌ 서버 주인만 사용할 수 있어요.', flags: EPH });
    const ok = await confirm(i, '⚠️ **모든 채널과 역할이 삭제됩니다. 되돌릴 수 없어요!**\n정말 초기화할까요?');
    if (!ok) return;
    const work = await guild.channels.create({ name: '초기화-진행중' }); // 작업용 채널 (마지막에 "일반"으로 이름 변경)
    await i.editReply({ content: `⏳ 초기화 중... ${work}` }).catch(() => {});
    const failed = await wipe(guild, work.id);
    await work.setName('일반').catch(() => {});
    await work.send(`✅ 서버 초기화 완료!${failed ? `\n삭제하지 못한 항목 ${failed}개 (봇보다 높은 역할 / 커뮤니티 필수 채널)` : ''}`).catch(() => {});
  },

  async 서버복사(i) {
    await i.deferReply({ flags: EPH });
    const data = await takeSnapshot(i.guild);
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    db.backups[code] = { owner: i.user.id, name: i.guild.name, createdAt: Date.now(), data };
    // 한 사람당 최근 10개만 보관
    const mine = Object.entries(db.backups).filter(([, b]) => b.owner === i.user.id).sort((a, b) => b[1].createdAt - a[1].createdAt);
    mine.slice(10).forEach(([c]) => delete db.backups[c]);
    save();
    const cats = data.channels.filter(c => c.type === T.GuildCategory).length;
    return i.editReply(
      `✅ 복사 완료!\n코드: **${code}**\n역할 ${data.roles.length}개 · 카테고리 ${cats}개 · 채널 ${data.channels.length - cats}개\n\n` +
      `다른 서버에서 \`/서버붙여넣기\` 를 쓰면 이 코드가 자동완성돼요. (복사한 본인만 사용 가능)`);
  },

  async 서버붙여넣기(i) {
    const guild = i.guild;
    if (i.user.id !== guild.ownerId) return i.reply({ content: '❌ 서버 주인만 사용할 수 있어요.', flags: EPH });
    const code = i.options.getString('코드').trim().toUpperCase();
    const b = db.backups[code];
    if (!b || b.owner !== i.user.id) return i.reply({ content: '❌ 코드를 찾을 수 없어요. (본인이 복사한 코드만 사용 가능)', flags: EPH });

    const ok = await confirm(i,
      `⚠️ **이 서버의 모든 채널/역할이 삭제되고 "${b.name}" 구조로 교체됩니다.**\n되돌릴 수 없어요. 진행할까요?`);
    if (!ok) return;

    const work = await guild.channels.create({ name: '복구-진행중' });
    await i.editReply({ content: `⏳ 붙여넣는 중... ${work}` }).catch(() => {});
    await work.send('⏳ 기존 구조를 정리하고 새로 만드는 중이에요. 잠시만 기다려 주세요.').catch(() => {});

    await wipe(guild, work.id);
    const { nr, nc, fails } = await build(guild, b.data);

    const report = `✅ 붙여넣기 완료!\n역할 ${nr}개 · 채널/카테고리 ${nc}개 생성` +
      (fails.length ? `\n\n⚠️ 실패 ${fails.length}개:\n- ${fails.slice(0, 15).join('\n- ')}` : '');
    const dm = await i.user.send(report).then(() => true).catch(() => false);
    if (dm) await work.delete().catch(() => {});
    else { await work.setName('복구-결과').catch(() => {}); await work.send(report).catch(() => {}); }
  },
};

client.on(Events.InteractionCreate, async i => {
  try {
    if (i.isAutocomplete() && i.commandName === '서버붙여넣기') {
      const q = i.options.getFocused().toUpperCase();
      const list = Object.entries(db.backups)
        .filter(([code, b]) => b.owner === i.user.id && (code.includes(q) || b.name.toUpperCase().includes(q)))
        .sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, 25)
        .map(([code, b]) => ({
          name: `${code} · ${b.name} · ${new Date(b.createdAt).toLocaleDateString('ko-KR')}`.slice(0, 100), value: code,
        }));
      return i.respond(list);
    }
    if (!i.isChatInputCommand() || !i.guild) return;
    await handlers[i.commandName]?.(i);
  } catch (e) {
    console.error(e);
    const msg = { content: `❌ 오류: ${e.message}\n(봇에 관리자 권한이 있고 봇 역할이 맨 위인지 확인해 주세요)`, flags: EPH };
    if (i.replied || i.deferred) await i.editReply({ content: msg.content, components: [] }).catch(() => {});
    else await i.reply(msg).catch(() => {});
  }
});

/* ───────────── 입장 시 자동 역할 ───────────── */
client.on(Events.GuildMemberAdd, async m => {
  const id = db.autorole[m.guild.id];
  if (!id) return;
  const role = m.guild.roles.cache.get(id);
  if (!role) { delete db.autorole[m.guild.id]; save(); return; } // 삭제된 역할이면 설정 정리
  m.roles.add(role, '자동 역할').catch(e => console.error('자동역할 실패:', e.message));
});

client.once(Events.ClientReady, async c => {
  await c.application.commands.set(commands.map(x => x.toJSON())); // 전역 등록 → 모든 서버에서 사용 가능
  console.log(`${c.user.tag} 준비 완료`);
});

process.on('unhandledRejection', e => console.error(e));
client.login(process.env.TOKEN);
