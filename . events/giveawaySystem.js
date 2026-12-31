const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_GIVEAWAY_CONFIG = {
  enabled: true,
  defaultChannelId: null,
  minAccountAgeDays: 3,
  blockBots: true,
  allowDuplicateWinners: false
};

class GiveawaySystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null, eventsRewards = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
    this.eventsRewards = eventsRewards;
  }

  // ==================== 1. الإعدادات والجدولة ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.giveaways || {};
    return {
      ...structuredClone(DEFAULT_GIVEAWAY_CONFIG),
      ...saved
    };
  }

  async createGiveaway(guildId, payload) {
    const endsAtMs = new Date(payload.endsAt).getTime();
    const startsAtMs = payload.scheduledStartAt ? new Date(payload.scheduledStartAt).getTime() : Date.now();

    const giveaway = {
      id: payload.id || `gw_${Date.now()}`,
      guildId,
      channelId: payload.channelId,
      messageId: null,
      hostId: payload.hostId,
      prize: payload.prize,
      winnersCount: Math.max(1, Number(payload.winnersCount || 1)),
      startsAt: new Date(startsAtMs).toISOString(),
      endsAt: new Date(endsAtMs).toISOString(),
      status: startsAtMs > Date.now() ? 'scheduled' : 'active', // scheduled | active | ended | cancelled
      requirements: {
        requiredRoleId: payload.requirements?.requiredRoleId || null,
        minLevel: Number(payload.requirements?.minLevel || 0),
        minInvites: Number(payload.requirements?.minInvites || 0),
        minAccountAgeDays: Number(payload.requirements?.minAccountAgeDays ?? 3),
        blockBots: payload.requirements?.blockBots ?? true
      },
      entries: [], // [userId]
      winners: [], // [userId]
      historyRerolls: [],
      createdAt: new Date().toISOString()
    };

    await this.db.saveGiveaway(guildId, giveaway);
    await this.management.recordAudit({
      guildId,
      actorId: payload.hostId,
      action: 'GIVEAWAY_CREATE',
      target: giveaway.id,
      before: null,
      after: { prize: giveaway.prize, winnersCount: giveaway.winnersCount, endsAt: giveaway.endsAt }
    });

    return giveaway;
  }

  async publishGiveaway(guild, giveaway) {
    const channel = guild.channels.cache.get(giveaway.channelId)
      || await guild.channels.fetch(giveaway.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return null;

    const reqLines = [];
    if (giveaway.requirements.requiredRoleId) reqLines.push(`• رتبة مطلوبة: <@&${giveaway.requirements.requiredRoleId}>`);
    if (giveaway.requirements.minLevel > 0) reqLines.push(`• مستوى مطلوب: ${giveaway.requirements.minLevel}`);
    if (giveaway.requirements.minInvites > 0) reqLines.push(`• دعوات مطلوبة: ${giveaway.requirements.minInvites}`);
    if (giveaway.requirements.minAccountAgeDays > 0) reqLines.push(`• عمر الحساب: ${giveaway.requirements.minAccountAgeDays} أيام على الأقل`);

    const embed = new EmbedBuilder()
      .setColor(0xf43f5e)
      .setTitle(`🎁 مسابقة: ${giveaway.prize}`)
      .setDescription(reqLines.length ? `**شروط المشاركة:**\n${reqLines.join('\n')}` : 'لا توجد شروط إضافية للمشاركة.')
      .addFields(
        { name: 'عدد الفائزين', value: String(giveaway.winnersCount), inline: true },
        { name: 'المشاركون', value: String(giveaway.entries.length), inline: true },
        { name: 'تنتهي', value: `<t:${Math.floor(new Date(giveaway.endsAt).getTime() / 1000)}:R>`, inline: true }
      )
      .setFooter({ text: `ID: ${giveaway.id}` });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`gw_enter:${giveaway.id}`)
        .setLabel('دخول السحب')
        .setStyle(ButtonStyle.Primary)
    );

    const msg = await channel.send({ embeds: [embed], components: [row] });
    giveaway.messageId = msg.id;
    giveaway.status = 'active';
    await this.db.saveGiveaway(guild.id, giveaway);
    return msg;
  }

  // ==================== 2. التحقق من الأهلية والمشاركة ====================
  async checkEligibility(guild, giveaway, member, { level = 0, invites = 0 } = {}) {
    const req = giveaway.requirements || {};
    const config = await this.getConfig(guild.id);

    if ((req.blockBots ?? config.blockBots) && member.user.bot) {
      return { eligible: false, reason: 'BOT_NOT_ALLOWED' };
    }

    const minAgeDays = req.minAccountAgeDays ?? config.minAccountAgeDays ?? 0;
    if (minAgeDays > 0) {
      const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
      if (ageDays < minAgeDays) {
        return { eligible: false, reason: 'ACCOUNT_TOO_NEW', minAgeDays };
      }
    }

    if (req.requiredRoleId && !member.roles.cache.has(req.requiredRoleId)) {
      return { eligible: false, reason: 'MISSING_REQUIRED_ROLE', roleId: req.requiredRoleId };
    }

    if (req.minLevel > 0 && level < req.minLevel) {
      return { eligible: false, reason: 'INSUFFICIENT_LEVEL', required: req.minLevel, current: level };
    }

    if (req.minInvites > 0 && invites < req.minInvites) {
      return { eligible: false, reason: 'INSUFFICIENT_INVITES', required: req.minInvites, current: invites };
    }

    return { eligible: true };
  }

  async enterGiveaway(guild, giveawayId, member, stats = {}) {
    const giveaway = await this.db.getGiveaway(guild.id, giveawayId);
    if (!giveaway || giveaway.status !== 'active') {
      return { ok: false, reason: 'GIVEAWAY_NOT_ACTIVE' };
    }

    if (giveaway.entries.includes(member.id)) {
      return { ok: false, reason: 'ALREADY_ENTERED' };
    }

    const eligibility = await this.checkEligibility(guild, giveaway, member, stats);
    if (!eligibility.eligible) {
      return { ok: false, ...eligibility };
    }

    giveaway.entries.push(member.id);
    await this.db.saveGiveaway(guild.id, giveaway);
    return { ok: true, entriesCount: giveaway.entries.length };
  }

  // ==================== 3. السحب، إعادة السحب، والإعلان ====================
  pickRandomWinners(entries, count, excludeIds = []) {
    const pool = [...new Set(entries)].filter((id) => !excludeIds.includes(id));
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, Math.min(count, pool.length));
  }

  async finishGiveaway(client, guildId, giveawayId, { eligibilityChecker = null } = {}) {
    const giveaway = await this.db.getGiveaway(guildId, giveawayId);
    if (!giveaway || giveaway.status === 'ended') return null;

    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return null;

    const qualified = [];
    for (const userId of giveaway.entries) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) continue;
      const stats = typeof eligibilityChecker === 'function' ? await eligibilityChecker(guild, userId) : {};
      const check = await this.checkEligibility(guild, giveaway, member, stats);
      if (check.eligible) qualified.push(userId);
    }

    const config = await this.getConfig(guildId);
    const winners = this.pickRandomWinners(
      qualified,
      giveaway.winnersCount,
      config.allowDuplicateWinners ? [] : []
    );

    giveaway.winners = winners;
    giveaway.status = 'ended';
    giveaway.endedAt = new Date().toISOString();
    await this.db.saveGiveaway(guildId, giveaway);

    await this.announceWinners(guild, giveaway);
    if (this.logging) {
      await this.logging.logGiveaway(guild, {
        details: `انتهت مسابقة **${giveaway.prize}** (${giveaway.id}) — الفائزون: ${winners.map((id) => `<@${id}>`).join(', ') || 'لا يوجد'}`
      }).catch(() => null);
    }

    return giveaway;
  }

  async rerollGiveaway(client, guildId, giveawayId, { count = null, excludeCurrentWinners = true } = {}) {
    const giveaway = await this.db.getGiveaway(guildId, giveawayId);
    if (!giveaway) throw new Error('GIVEAWAY_NOT_FOUND');

    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return null;

    const exclude = excludeCurrentWinners ? giveaway.winners : [];
    const newWinners = this.pickRandomWinners(giveaway.entries, count || giveaway.winnersCount, exclude);

    giveaway.historyRerolls.push({
      previousWinners: [...giveaway.winners],
      newWinners,
      at: new Date().toISOString()
    });
    giveaway.winners = newWinners;
    await this.db.saveGiveaway(guildId, giveaway);

    await this.announceWinners(guild, giveaway, true);
    return newWinners;
  }

  async announceWinners(guild, giveaway, isReroll = false) {
    const channel = guild.channels.cache.get(giveaway.channelId)
      || await guild.channels.fetch(giveaway.channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return;

    const mentions = giveaway.winners.length
      ? giveaway.winners.map((id) => `<@${id}>`).join(', ')
      : 'لم يتأهل أي مشارك.';

    const embed = new EmbedBuilder()
      .setColor(0x10b981)
      .setTitle(isReroll ? `🔁 إعادة سحب: ${giveaway.prize}` : `🎉 انتهت المسابقة: ${giveaway.prize}`)
      .setDescription(`الفائزون: ${mentions}`)
      .setTimestamp();

    await channel.send({ content: giveaway.winners.length ? mentions : null, embeds: [embed] }).catch(() => null);
  }

  // ==================== 4. Scheduler والسجل ====================
  async runScheduler(client, { eligibilityChecker = null } = {}) {
    const now = Date.now();

    const scheduled = await this.db.getScheduledGiveawaysDue?.(now) || [];
    for (const gw of scheduled) {
      const guild = client.guilds.cache.get(gw.guildId);
      if (guild) await this.publishGiveaway(guild, gw).catch(() => null);
    }

    const expired = await this.db.getActiveGiveawaysEndedBefore?.(now) || [];
    for (const gw of expired) {
      await this.finishGiveaway(client, gw.guildId, gw.id, { eligibilityChecker }).catch(() => null);
    }
  }

  async getHistory(guildId, limit = 30) {
    const list = await this.db.getGuildGiveaways?.(guildId) || [];
    return list
      .filter((g) => g.status === 'ended' || g.status === 'cancelled')
      .sort((a, b) => new Date(b.endedAt || b.createdAt) - new Date(a.endedAt || a.createdAt))
      .slice(0, limit);
  }
}

module.exports = { GiveawaySystem, DEFAULT_GIVEAWAY_CONFIG };
