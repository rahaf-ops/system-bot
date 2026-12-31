const { EmbedBuilder } = require('discord.js');

const DEFAULT_LEVELING_CONFIG = {
  enabled: true,
  announceChannelId: null,
  announceMode: 'channel', // 'channel' | 'current' | 'dm' | 'none'
  cooldownSec: 45,
  xpRates: {
    messageMin: 10,
    messageMax: 25,
    voicePerMinute: 15,
    eventParticipation: 100,
    engagementBonus: 35 // تفاعل/مشاركة مميزة
  },
  multipliers: {
    global: 1,
    roleMultipliers: {} // { [roleId]: 1.5 }
  },
  ignoredChannelIds: [],
  ignoredRoleIds: [],
  levelRewards: {
    // { [level]: { roleId, points, message } }
  },
  stackLevelRoles: true,
  prestige: {
    enabled: true,
    maxLevel: 50,
    maxPrestige: 10,
    resetXpOnPrestige: true,
    badgePrefix: 'P'
  },
  cardStyle: {
    theme: 'midnight', // 'midnight' | 'neon' | 'gold'
    accentColor: '#6366f1',
    backgroundUrl: null,
    showRank: true,
    showPrestige: true
  }
};

class LevelingSystem {
  constructor(dbAdapter, managementSystem, rolesSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.roles = rolesSystem;
    this.cooldowns = new Map(); // `${guildId}:${userId}` -> timestamp
    this.antiSpamHashes = new Map(); // `${guildId}:${userId}` -> { hash, count, ts }
  }

  // ==================== 1. الإعدادات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.leveling || {};
    return {
      ...structuredClone(DEFAULT_LEVELING_CONFIG),
      ...saved,
      xpRates: { ...DEFAULT_LEVELING_CONFIG.xpRates, ...(saved.xpRates || {}) },
      multipliers: {
        ...DEFAULT_LEVELING_CONFIG.multipliers,
        ...(saved.multipliers || {}),
        roleMultipliers: { ...(saved.multipliers?.roleMultipliers || {}) }
      },
      levelRewards: { ...(saved.levelRewards || {}) },
      prestige: { ...DEFAULT_LEVELING_CONFIG.prestige, ...(saved.prestige || {}) },
      cardStyle: { ...DEFAULT_LEVELING_CONFIG.cardStyle, ...(saved.cardStyle || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.leveling = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  xpForNextLevel(level) {
    return Math.floor(100 * Math.pow(level, 1.35) + 50);
  }

  _simpleHash(text = '') {
    return text.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
  }

  _computeMultiplier(config, member) {
    let mult = Number(config.multipliers?.global || 1);
    if (member?.roles?.cache) {
      for (const [roleId, rMult] of Object.entries(config.multipliers?.roleMultipliers || {})) {
        if (member.roles.cache.has(roleId) && Number(rMult) > mult) {
          mult = Number(rMult);
        }
      }
    }
    return mult;
  }

  // ==================== 2. اكتساب XP (رسائل، صوت، فعاليات، مشاركة) ====================
  async handleMessageXp(message) {
    if (!message.guild || message.author?.bot) return null;
    const config = await this.getConfig(message.guild.id);
    if (!config.enabled) return null;

    if (config.ignoredChannelIds?.includes(message.channel.id)) return null;
    if (message.member?.roles?.cache?.some((r) => config.ignoredRoleIds?.includes(r.id))) return null;

    // منع الاستغلال بالرسائل المتكررة أو القصيرة جداً
    const clean = (message.content || '').trim();
    if (clean.length < 2) return null;

    const key = `${message.guild.id}:${message.author.id}`;
    const now = Date.now();
    const lastCd = this.cooldowns.get(key) || 0;
    if (now - lastCd < config.cooldownSec * 1000) return null;

    const hash = this._simpleHash(clean);
    const prevHash = this.antiSpamHashes.get(key);
    if (prevHash && prevHash.hash === hash && now - prevHash.ts < 5 * 60 * 1000) {
      prevHash.count += 1;
      prevHash.ts = now;
      if (prevHash.count >= 2) return null; // تجاهل الرسائل المكررة
    } else {
      this.antiSpamHashes.set(key, { hash, count: 1, ts: now });
    }

    this.cooldowns.set(key, now);

    const baseXp = Math.floor(
      Math.random() * (config.xpRates.messageMax - config.xpRates.messageMin + 1)
    ) + config.xpRates.messageMin;

    const xp = Math.max(1, Math.round(baseXp * this._computeMultiplier(config, message.member)));
    return this.grantXp(message.guild, message.author.id, xp, {
      source: 'message',
      member: message.member,
      announceChannel: message.channel
    });
  }

  async grantVoiceXp(guild, member, minutes = 1) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return null;
    if (member?.voice?.channelId && config.ignoredChannelIds?.includes(member.voice.channelId)) return null;
    if (member?.roles?.cache?.some((r) => config.ignoredRoleIds?.includes(r.id))) return null;

    const xp = Math.max(1, Math.round(minutes * config.xpRates.voicePerMinute * this._computeMultiplier(config, member)));
    return this.grantXp(guild, member.id, xp, {
      source: 'voice',
      voiceMinutes: minutes,
      member
    });
  }

  async grantEventXp(guild, userId, customXp = null) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return null;
    const xp = customXp ?? config.xpRates.eventParticipation;
    return this.grantXp(guild, userId, xp, { source: 'event' });
  }

  async grantEngagementXp(guild, userId, customXp = null) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return null;
    const xp = customXp ?? config.xpRates.engagementBonus;
    return this.grantXp(guild, userId, xp, { source: 'engagement' });
  }

  async grantXp(guild, userId, amount, { source = 'manual', voiceMinutes = 0, member = null, announceChannel = null } = {}) {
    const config = await this.getConfig(guild.id);
    const stats = await this.getUserStats(guild.id, userId);

    stats.xp += amount;
    stats.totalXp += amount;
    stats.weeklyXp += amount;
    stats.monthlyXp += amount;

    if (source === 'message') stats.messages += 1;
    if (source === 'voice') stats.voiceMinutes += voiceMinutes;
    if (source === 'event') stats.eventsAttended += 1;

    const leveledUp = [];
    while (stats.xp >= this.xpForNextLevel(stats.level)) {
      stats.xp -= this.xpForNextLevel(stats.level);
      stats.level += 1;
      leveledUp.push(stats.level);

      const reward = config.levelRewards?.[String(stats.level)];
      if (reward) {
        if (reward.roleId && this.roles) {
          const targetMember = member || await guild.members.fetch(userId).catch(() => null);
          if (targetMember) {
            if (!config.stackLevelRoles) {
              for (const [lvlKey, rCfg] of Object.entries(config.levelRewards)) {
                if (Number(lvlKey) < stats.level && rCfg?.roleId) {
                  await this.roles.revokeRole(targetMember, rCfg.roleId, { actorId: 'system', reason: 'Level role replaced' }).catch(() => null);
                }
              }
            }
            await this.roles.grantRole(targetMember, reward.roleId, { actorId: 'system', reason: `Level ${stats.level} reward` }).catch(() => null);
          }
        }
        if (reward.points && this.db.addEventPoints) {
          await this.db.addEventPoints(guild.id, userId, reward.points).catch(() => null);
        }
      }
    }

    await this.db.saveLevelUser(guild.id, userId, stats);

    if (leveledUp.length) {
      await this._announceLevelUp(guild, config, userId, leveledUp[leveledUp.length - 1], announceChannel);
    }

    return { stats, leveledUp };
  }

  async _announceLevelUp(guild, config, userId, newLevel, currentChannel) {
    if (config.announceMode === 'none') return;
    const text = `🎉 مبروك <@${userId}>! وصلت إلى المستوى **${newLevel}**.`;

    if (config.announceMode === 'dm') {
      const user = await guild.client?.users?.fetch(userId).catch(() => null);
      if (user) await user.send(text).catch(() => null);
      return;
    }

    const channelId = config.announceMode === 'current' ? currentChannel?.id : (config.announceChannelId || currentChannel?.id);
    const channel = channelId ? guild.channels.cache.get(channelId) : null;
    if (channel?.isTextBased()) {
      await channel.send(text).catch(() => null);
    }
  }

  // ==================== 3. Prestige والترتيب (Leaderboard) ====================
  async prestigeUser(guild, userId) {
    const config = await this.getConfig(guild.id);
    if (!config.prestige.enabled) return { ok: false, reason: 'PRESTIGE_DISABLED' };

    const stats = await this.getUserStats(guild.id, userId);
    if (stats.level < config.prestige.maxLevel) {
      return { ok: false, reason: 'LEVEL_TOO_LOW', required: config.prestige.maxLevel };
    }
    if (stats.prestige >= config.prestige.maxPrestige) {
      return { ok: false, reason: 'MAX_PRESTIGE_REACHED' };
    }

    stats.prestige += 1;
    stats.level = 1;
    if (config.prestige.resetXpOnPrestige) stats.xp = 0;

    await this.db.saveLevelUser(guild.id, userId, stats);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId: userId,
      action: 'LEVEL_PRESTIGE',
      target: userId,
      before: null,
      after: { prestige: stats.prestige }
    });
    return { ok: true, prestige: stats.prestige };
  }

  async getLeaderboard(guildId, period = 'all', limit = 10) {
    const users = await this.db.getGuildLevelUsers(guildId);
    const fieldMap = {
      weekly: 'weeklyXp',
      monthly: 'monthlyXp',
      all: 'totalXp'
    };
    const field = fieldMap[period] || 'totalXp';

    return [...users]
      .sort((a, b) => (b[field] || 0) - (a[field] || 0))
      .slice(0, limit)
      .map((u, idx) => ({
        rank: idx + 1,
        userId: u.userId,
        level: u.level,
        prestige: u.prestige || 0,
        score: u[field] || 0,
        messages: u.messages || 0,
        voiceMinutes: u.voiceMinutes || 0
      }));
  }

  async resetPeriodicLeaderboard(guildId, period = 'weekly') {
    const field = period === 'monthly' ? 'monthlyXp' : 'weeklyXp';
    await this.db.resetLevelField(guildId, field, 0);
  }

  // ==================== 4. البروفايل والبطاقة والإحصائيات ====================
  async getUserStats(guildId, userId) {
    const saved = await this.db.getLevelUser(guildId, userId).catch(() => null);
    return {
      userId,
      level: saved?.level ?? 1,
      xp: saved?.xp ?? 0,
      totalXp: saved?.totalXp ?? 0,
      weeklyXp: saved?.weeklyXp ?? 0,
      monthlyXp: saved?.monthlyXp ?? 0,
      prestige: saved?.prestige ?? 0,
      messages: saved?.messages ?? 0,
      voiceMinutes: saved?.voiceMinutes ?? 0,
      eventsAttended: saved?.eventsAttended ?? 0
    };
  }

  async buildProfileEmbed(guild, userId, rank = 1, cardRenderer = null) {
    const config = await this.getConfig(guild.id);
    const stats = await this.getUserStats(guild.id, userId);
    const needed = this.xpForNextLevel(stats.level);

    const embed = new EmbedBuilder()
      .setColor(config.cardStyle.accentColor || '#6366f1')
      .setTitle(`ملف التفاعل — ${config.cardStyle.showPrestige && stats.prestige ? `[${config.prestige.badgePrefix}${stats.prestige}] ` : ''}<@${userId}>`.replace(/<@\d+>/, userId))
      .addFields(
        { name: 'المستوى', value: String(stats.level), inline: true },
        { name: 'البرستيج', value: String(stats.prestige), inline: true },
        { name: 'الترتيب', value: `#${rank}`, inline: true },
        { name: 'الخبرة (XP)', value: `${stats.xp} / ${needed} (الإجمالي: ${stats.totalXp})`, inline: false },
        { name: 'الرسائل', value: String(stats.messages), inline: true },
        { name: 'الدقائق الصوتية', value: String(stats.voiceMinutes), inline: true },
        { name: 'الفعاليات', value: String(stats.eventsAttended), inline: true }
      );

    const files = [];
    if (typeof cardRenderer === 'function') {
      const buf = await cardRenderer({ guild, userId, stats, needed, rank, style: config.cardStyle });
      if (buf) files.push({ attachment: buf, name: 'rank-card.png' });
    }

    return { embed, files };
  }
}

module.exports = { LevelingSystem, DEFAULT_LEVELING_CONFIG };
