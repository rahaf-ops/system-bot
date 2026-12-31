class InvitesSystem {
  constructor(dbAdapter, managementSystem, rolesSystem = null, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.roles = rolesSystem;
    this.logging = loggingSystem;
    this.cache = new Map(); // guildId -> Map(code -> { uses, inviterId, temporary, expiresAt })
  }

  // ==================== 1. الإعدادات والكاش ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.invites || {};
    return {
      enabled: true,
      fakeAccountMinAgeDays: 7,
      joinMessageEnabled: true,
      joinChannelId: null,
      joinTemplate: 'دخل {user} بدعوة من {inviter} (إجمالي دعواته الحقيقية: {real}).',
      rewardRoles: [], // [{ minInvites, roleId }]
      rewardPoints: [], // [{ minInvites, points }]
      ...saved
    };
  }

  async cacheGuildInvites(guild) {
    const invites = await guild.invites.fetch().catch(() => null);
    if (!invites) return new Map();

    const snapshot = new Map();
    for (const [code, inv] of invites) {
      snapshot.set(code, {
        code,
        uses: inv.uses || 0,
        inviterId: inv.inviter?.id || null,
        temporary: Boolean(inv.temporary),
        expiresAt: inv.expiresTimestamp || null
      });
    }
    this.cache.set(guild.id, snapshot);
    return snapshot;
  }

  // ==================== 2. تتبع الدخول والمغادرة ====================
  async handleMemberJoin(member) {
    const guild = member.guild;
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return null;

    const prevMap = this.cache.get(guild.id) || (await this.cacheGuildInvites(guild));
    const currentInvites = await guild.invites.fetch().catch(() => null);
    if (!currentInvites) return null;

    let usedInvite = null;
    for (const [code, inv] of currentInvites) {
      const prev = prevMap.get(code);
      if ((inv.uses || 0) > (prev?.uses || 0)) {
        usedInvite = inv;
        break;
      }
    }

    await this.cacheGuildInvites(guild);

    const inviterId = usedInvite?.inviter?.id || null;
    const isTemporary = Boolean(usedInvite?.temporary);
    const accountAgeDays = (Date.now() - member.user.createdTimestamp) / 86400000;
    const isFake = accountAgeDays < (config.fakeAccountMinAgeDays ?? 7);

    const record = {
      guildId: guild.id,
      invitedUserId: member.id,
      inviterId,
      code: usedInvite?.code || null,
      isFake,
      isTemporary,
      joinedAt: new Date().toISOString(),
      leftAt: null
    };

    await this.db.saveInviteRecord?.(guild.id, record);

    let inviterStats = null;
    if (inviterId) {
      inviterStats = await this.getInviterStats(guild.id, inviterId);
      inviterStats.total += 1;
      if (isFake) inviterStats.fake += 1;
      else inviterStats.real += 1;
      if (isTemporary) inviterStats.temporary += 1;

      await this.db.saveInviteStats?.(guild.id, inviterId, inviterStats);
      await this.applyInviteRewards(guild, inviterId, inviterStats.real, config);
    }

    if (config.joinMessageEnabled && config.joinChannelId) {
      const ch = guild.channels.cache.get(config.joinChannelId);
      if (ch?.isTextBased()) {
        const text = (config.joinTemplate || '')
          .replaceAll('{user}', `<@${member.id}>`)
          .replaceAll('{inviter}', inviterId ? `<@${inviterId}>` : 'غير معروف')
          .replaceAll('{real}', String(inviterStats?.real ?? 0))
          .replaceAll('{code}', usedInvite?.code || 'N/A');
        await ch.send(text).catch(() => null);
      }
    }

    if (this.logging) {
      await this.logging.logInvite(guild, {
        userId: member.id,
        details: `دخول ${member.user.tag} عبر كود \`${usedInvite?.code || 'N/A'}\` — الداعي: ${inviterId ? `<@${inviterId}>` : 'غير معروف'} ${isFake ? '(وهمية)' : '(حقيقية)'}`
      }).catch(() => null);
    }

    return { record, inviterStats };
  }

  async handleMemberLeave(member) {
    const guild = member.guild;
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return null;

    const record = await this.db.markInviteMemberLeft?.(guild.id, member.id, new Date().toISOString());
    const inviterId = record?.inviterId;
    if (!inviterId) return null;

    const stats = await this.getInviterStats(guild.id, inviterId);
    stats.left += 1;
    if (!record.isFake && stats.real > 0) stats.real -= 1;

    await this.db.saveInviteStats?.(guild.id, inviterId, stats);

    if (this.logging) {
      await this.logging.logInvite(guild, {
        userId: member.id,
        details: `مغادرة ${member.user.tag} — تأثرت دعوات <@${inviterId}>`
      }).catch(() => null);
    }

    return stats;
  }

  // ==================== 3. الإحصائيات، المكافآت، واللوحة ====================
  async getInviterStats(guildId, userId) {
    const saved = await this.db.getInviteStats?.(guildId, userId);
    return {
      userId,
      total: saved?.total ?? 0,
      real: saved?.real ?? 0,
      fake: saved?.fake ?? 0,
      left: saved?.left ?? 0,
      temporary: saved?.temporary ?? 0
    };
  }

  async getInvitedBy(guildId, userId) {
    return this.db.getInviteRecord?.(guildId, userId) || null;
  }

  async getInviteLogs(guildId, limit = 50) {
    return this.db.getInviteLogs?.(guildId, limit) || [];
  }

  async getLeaderboard(guildId, limit = 10) {
    const all = await this.db.getAllInviteStats?.(guildId) || [];
    return [...all]
      .sort((a, b) => (b.real || 0) - (a.real || 0))
      .slice(0, limit)
      .map((item, idx) => ({ rank: idx + 1, ...item }));
  }

  async getTrackingStatistics(guildId) {
    const all = await this.db.getAllInviteStats?.(guildId) || [];
    return all.reduce(
      (acc, cur) => {
        acc.total += cur.total || 0;
        acc.real += cur.real || 0;
        acc.fake += cur.fake || 0;
        acc.left += cur.left || 0;
        acc.temporary += cur.temporary || 0;
        return acc;
      },
      { total: 0, real: 0, fake: 0, left: 0, temporary: 0 }
    );
  }

  async applyInviteRewards(guild, inviterId, realInvites, config) {
    const member = await guild.members.fetch(inviterId).catch(() => null);
    if (!member) return;

    for (const rule of config.rewardRoles || []) {
      if (realInvites >= rule.minInvites && rule.roleId && this.roles) {
        await this.roles.grantRole(member, rule.roleId, {
          actorId: 'system',
          reason: `Invite reward (${rule.minInvites})`
        }).catch(() => null);
      }
    }

    for (const rule of config.rewardPoints || []) {
      if (realInvites >= rule.minInvites && rule.points && this.db.addEventPoints) {
        await this.db.addEventPoints(guild.id, inviterId, rule.points).catch(() => null);
      }
    }
  }
}

module.exports = { InvitesSystem };
