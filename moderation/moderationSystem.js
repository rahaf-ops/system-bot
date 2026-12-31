const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');

const DEFAULT_MODERATION_CONFIG = {
  commands: {
    ban: true,
    unban: true,
    kick: true,
    timeout: true,
    untimeout: true,
    timeoutLast: true,
    warn: true,
    unwarn: true,
    warnLast: true,
    clear: true,
    slowmode: true,
    lock: true,
    unlock: true,
    hide: true,
    unhide: true,
    nick: true,
    role: true,
    vmute: true,
    vdeafen: true,
    vdisconnect: true,
    move: true,
    purge: true,
    appeal: true,
    notes: true,
    staffStats: true,
    jail: true,
    unjail: true
  },
  autoEscalation: {
    enabled: true,
    repeatWarnThreshold: 3,
    ladder: [
      { warns: 1, action: 'timeout', durationMs: 10 * 60 * 1000 },
      { warns: 3, action: 'timeout', durationMs: 60 * 60 * 1000 },
      { warns: 5, action: 'kick', durationMs: 0 },
      { warns: 7, action: 'ban', durationMs: 7 * 24 * 60 * 60 * 1000 }
    ],
    reasonDurationsMs: {
      spam: 15 * 60 * 1000,
      links: 30 * 60 * 1000,
      abuse: 60 * 60 * 1000
    }
  },
  rolePermissions: {},   // { [roleId]: { allow: [], denyCommands: [] } }
  jail: {
    roleId: null,
    channelId: null,
    appealChannelId: null
  },
  lastActions: {} // { [guildId]: { lastMemberId, lastMessageId, lastWarn } }
};

class ModerationSystem {
  constructor(dbAdapter, managementSystem) {
    this.db = dbAdapter;
    this.management = managementSystem;
  }

  // ==================== 1. الإعدادات والصلاحيات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.moderation || {};
    return {
      ...structuredClone(DEFAULT_MODERATION_CONFIG),
      ...saved,
      commands: { ...DEFAULT_MODERATION_CONFIG.commands, ...(saved.commands || {}) },
      autoEscalation: {
        ...DEFAULT_MODERATION_CONFIG.autoEscalation,
        ...(saved.autoEscalation || {}),
        reasonDurationsMs: {
          ...DEFAULT_MODERATION_CONFIG.autoEscalation.reasonDurationsMs,
          ...(saved.autoEscalation?.reasonDurationsMs || {})
        }
      },
      rolePermissions: { ...(saved.rolePermissions || {}) },
      jail: { ...DEFAULT_MODERATION_CONFIG.jail, ...(saved.jail || {}) },
      lastActions: { ...(saved.lastActions || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.moderation = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  canStaffUseCommand(config, member, commandKey) {
    if (config.commands?.[commandKey] === false) {
      return { ok: false, reason: 'COMMAND_DISABLED' };
    }

    for (const [roleId, rule] of Object.entries(config.rolePermissions || {})) {
      if (member.roles.cache.has(roleId)) {
        if (rule.denyCommands?.includes(commandKey)) {
          return { ok: false, reason: 'ROLE_DENIED' };
        }
      }
    }

    return { ok: true };
  }

  resolveDurationMs(config, reasonKey, explicitMs) {
    if (typeof explicitMs === 'number' && explicitMs > 0) return explicitMs;
    const key = (reasonKey || '').toLowerCase();
    return config.autoEscalation.reasonDurationsMs?.[key] || 10 * 60 * 1000;
  }

  async recordLastAction(guildId, patch) {
    const config = await this.getConfig(guildId);
    config.lastActions[guildId] = { ...(config.lastActions[guildId] || {}), ...patch };
    await this.saveConfig(guildId, config);
  }

  // ==================== 2. العقوبات الأساسية ====================
  async ban(guild, targetId, moderatorId, reason = 'No reason', durationMs = 0) {
    await guild.members.ban(targetId, { reason });
    const entry = await this.recordPunishment(guild.id, targetId, moderatorId, 'BAN', reason, durationMs);
    await this.recordLastAction(guild.id, { lastMemberId: targetId });
    return entry;
  }

  async unban(guild, userId, moderatorId, reason = 'Unbanned') {
    await guild.members.unban(userId, reason);
    return this.recordPunishment(guild.id, userId, moderatorId, 'UNBAN', reason, 0);
  }

  async kick(member, moderatorId, reason = 'No reason') {
    await member.kick(reason);
    const entry = await this.recordPunishment(member.guild.id, member.id, moderatorId, 'KICK', reason, 0);
    await this.recordLastAction(member.guild.id, { lastMemberId: member.id });
    return entry;
  }

  async timeout(member, moderatorId, durationMs, reason = 'Timeout') {
    await member.timeout(durationMs, reason);
    const entry = await this.recordPunishment(member.guild.id, member.id, moderatorId, 'TIMEOUT', reason, durationMs);
    await this.recordLastAction(member.guild.id, { lastMemberId: member.id });
    return entry;
  }

  async removeTimeout(member, moderatorId, reason = 'Timeout removed') {
    await member.timeout(null, reason);
    return this.recordPunishment(member.guild.id, member.id, moderatorId, 'UNTIMEOUT', reason, 0);
  }

  async timeoutLast(guild, moderatorId, durationMs = null, reason = 'Timeout last member') {
    const config = await this.getConfig(guild.id);
    const lastId = config.lastActions[guild.id]?.lastMemberId;
    if (!lastId) return { ok: false, reason: 'NO_LAST_MEMBER' };
    const member = await guild.members.fetch(lastId).catch(() => null);
    if (!member) return { ok: false, reason: 'MEMBER_NOT_FOUND' };
    const ms = this.resolveDurationMs(config, reason, durationMs);
    const entry = await this.timeout(member, moderatorId, ms, reason);
    return { ok: true, entry };
  }

  // ==================== 3. التحذيرات (Warn / Unwarn / warn last) ====================
  async warn(guild, targetId, moderatorId, reason = 'Warning', reasonKey = null) {
    const warnDoc = await this.db.addWarning({
      guildId: guild.id,
      userId: targetId,
      moderatorId,
      reason,
      createdAt: new Date().toISOString()
    });

    await this.recordPunishment(guild.id, targetId, moderatorId, 'WARN', reason, 0);
    await this.recordLastAction(guild.id, { lastMemberId: targetId, lastWarn: warnDoc });

    const config = await this.getConfig(guild.id);
    const warnings = await this.db.getWarnings(guild.id, targetId);

    if (config.autoEscalation.enabled) {
      const rule = config.autoEscalation.ladder.find((r) => warnings.length === r.warns);
      if (rule) {
        const member = await guild.members.fetch(targetId).catch(() => null);
        const ms = this.resolveDurationMs(config, reasonKey, rule.durationMs);
        if (rule.action === 'timeout' && member) await this.timeout(member, 'system', ms, 'Auto escalation');
        if (rule.action === 'kick' && member) await this.kick(member, 'system', 'Auto escalation');
        if (rule.action === 'ban') await this.ban(guild, targetId, 'system', 'Auto escalation', ms);
      }
    }

    return { warnDoc, totalWarns: warnings.length };
  }

  async unwarn(guildId, targetId, moderatorId, warnId = null) {
    const removed = await this.db.removeWarning(guildId, targetId, warnId);
    await this.recordPunishment(guildId, targetId, moderatorId, 'UNWARN', warnId ? `Removed ${warnId}` : 'Removed latest warn', 0);
    return removed;
  }

  // إذا تم تمرير targetUserId يرجع تحذيرات العضو، وإذا كان null يرجع قائمة تحذيرات السيرفر كاملة
  async warnListOrLast(guildId, targetUserId = null) {
    if (targetUserId) {
      return {
        scope: 'member',
        userId: targetUserId,
        warnings: await this.db.getWarnings(guildId, targetUserId)
      };
    }
    return {
      scope: 'guild',
      warnings: await this.db.getAllGuildWarnings(guildId)
    };
  }

  async warnLast(guild, moderatorId, reason = 'Warn last member') {
    const config = await this.getConfig(guild.id);
    const lastId = config.lastActions[guild.id]?.lastMemberId;
    if (!lastId) return { ok: false, reason: 'NO_LAST_MEMBER' };
    return { ok: true, ...(await this.warn(guild, lastId, moderatorId, reason)) };
  }

  // ==================== 4. الرومات، الرسائل، والصوت ====================
  async clearMessages(channel, amount) {
    const deleted = await channel.bulkDelete(Math.min(Math.max(amount, 1), 100), true);
    return deleted.size;
  }

  async purgeByType(channel, { type = 'all', limit = 100 }) {
    const messages = await channel.messages.fetch({ limit: Math.min(limit, 100) });
    const filtered = messages.filter((msg) => {
      if (type === 'bots') return msg.author.bot;
      if (type === 'humans') return !msg.author.bot;
      if (type === 'attachments') return msg.attachments.size > 0;
      if (type === 'links') return /https?:\/\//i.test(msg.content);
      return true;
    });
    const deleted = await channel.bulkDelete(filtered, true);
    return deleted.size;
  }

  async setSlowmode(channel, seconds) {
    await channel.setRateLimitPerUser(seconds);
  }

  async setChannelLock(channel, locked, everyoneRoleId) {
    await channel.permissionOverwrites.edit(everyoneRoleId, {
      SendMessages: locked ? false : null
    });
  }

  async setChannelVisibility(channel, hidden, everyoneRoleId) {
    await channel.permissionOverwrites.edit(everyoneRoleId, {
      ViewChannel: hidden ? false : null
    });
  }

  async setNickname(member, nickname) {
    await member.setNickname(nickname || null);
  }

  async setMemberRoles(member, { add = [], remove = [] }) {
    if (add.length) await member.roles.add(add);
    if (remove.length) await member.roles.remove(remove);
  }

  async voiceModerate(member, { mute, deaf, disconnect, moveToChannelId }) {
    if (disconnect) return member.voice.disconnect().catch(() => null);
    if (moveToChannelId) return member.voice.setChannel(moveToChannelId).catch(() => null);
    if (typeof mute === 'boolean') await member.voice.setMute(mute).catch(() => null);
    if (typeof deaf === 'boolean') await member.voice.setDeaf(deaf).catch(() => null);
  }

  // ==================== 5. نظام السجن (Jail / Unjail) ====================
  async jailMember(member, moderatorId, reason = 'Jailed') {
    const config = await this.getConfig(member.guild.id);
    const { roleId: jailRoleId, channelId: jailChannelId } = config.jail;
    if (!jailRoleId) throw new Error('JAIL_ROLE_NOT_CONFIGURED');

    const previousRoleIds = member.roles.cache
      .filter((r) => r.id !== member.guild.id && r.id !== jailRoleId)
      .map((r) => r.id);

    await this.db.saveJailRecord({
      guildId: member.guild.id,
      userId: member.id,
      roleIds: previousRoleIds,
      reason,
      jailedAt: new Date().toISOString()
    });

    if (previousRoleIds.length) {
      await member.roles.remove(previousRoleIds, `Jail: ${reason}`).catch(() => null);
    }
    await member.roles.add(jailRoleId, `Jail: ${reason}`).catch(() => null);

    if (jailChannelId) {
      const ch = member.guild.channels.cache.get(jailChannelId);
      if (ch) {
        await ch.permissionOverwrites.edit(member.id, {
          ViewChannel: true,
          SendMessages: true,
          ReadMessageHistory: true
        }).catch(() => null);
      }
    }

    return this.recordPunishment(member.guild.id, member.id, moderatorId, 'JAIL', reason, 0);
  }

  async unjailMember(member, moderatorId, reason = 'Released from jail') {
    const config = await this.getConfig(member.guild.id);
    const { roleId: jailRoleId, channelId: jailChannelId } = config.jail;

    const record = await this.db.getJailRecord(member.guild.id, member.id).catch(() => null);
    if (jailRoleId) await member.roles.remove(jailRoleId, reason).catch(() => null);

    if (record?.roleIds?.length) {
      await member.roles.add(record.roleIds, reason).catch(() => null);
    }
    if (jailChannelId) {
      const ch = member.guild.channels.cache.get(jailChannelId);
      if (ch) await ch.permissionOverwrites.delete(member.id).catch(() => null);
    }

    await this.db.deleteJailRecord(member.guild.id, member.id).catch(() => null);
    return this.recordPunishment(member.guild.id, member.id, moderatorId, 'UNJAIL', reason, 0);
  }

  // ==================== 6. الملاحظات، الاعتراضات، والسجلات ====================
  async addModeratorNote(guildId, targetUserId, moderatorId, note) {
    // لا تُرسل للعضو نهائياً؛ تُحفظ في قاعدة البيانات للإدارة فقط
    return this.db.addModeratorNote({
      guildId,
      userId: targetUserId,
      moderatorId,
      note,
      createdAt: new Date().toISOString()
    });
  }

  async submitAppeal(guildId, userId, punishmentId, reason) {
    return this.db.createAppeal({
      guildId,
      userId,
      punishmentId,
      reason,
      status: 'PENDING',
      createdAt: new Date().toISOString()
    });
  }

  async getPunishmentHistory(guildId, userId = null) {
    return userId
      ? this.db.getUserPunishments(guildId, userId)
      : this.db.getAllPunishments(guildId);
  }

  async getStaffStats(guildId, moderatorId = null) {
    return this.db.getStaffActionsStats(guildId, moderatorId);
  }

  async recordPunishment(guildId, userId, moderatorId, type, reason, durationMs) {
    const record = {
      guildId,
      userId,
      moderatorId,
      type,
      reason,
      durationMs,
      createdAt: new Date().toISOString()
    };
    await this.db.insertPunishment(record);
    await this.management.recordAudit({
      guildId,
      actorId: moderatorId,
      action: `MOD_${type}`,
      target: userId,
      before: null,
      after: { reason, durationMs }
    });
    return record;
  }

  buildCaseEmbed(record) {
    return new EmbedBuilder()
      .setTitle(`عقوبة: ${record.type}`)
      .addFields(
        { name: 'العضو', value: `<@${record.userId}>`, inline: true },
        { name: 'المشرف', value: `<@${record.moderatorId}>`, inline: true },
        { name: 'السبب', value: record.reason || 'غير محدد' }
      );
  }
}

module.exports = { ModerationSystem, DEFAULT_MODERATION_CONFIG };
