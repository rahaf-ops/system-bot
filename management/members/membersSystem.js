
‏const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  EmbedBuilder
} = require('discord.js');

const DEFAULT_MEMBERS_CONFIG = {
  toggles: {
    welcome: true,
    welcomeCard: true,
    leave: false,
    rejoin: false,
    autoRole: false,
    conditionalRoles: false,
    tempRoles: false,
    verification: false,
    verifyQuestions: false,
    captcha: false,
    reactionRoles: false,
    buttonRoles: false,
    selectMenuRoles: false,
    memberCount: false,
    voiceCounter: false,
    milestones: false,
    joinRegistry: false,
    memberInfo: true,
    roleAudit: true
  },
  welcome: {
    channelId: null,
    textTemplate: 'Welcome {user} | Member Count: {memberCount}',
    rulesChannelId: null,
    cardTemplate: 'badge', // 'badge' | 'banner' | 'minimal'
    cardBackgroundUrl: null
  },
  leave: { channelId: null, textTemplate: '{username} left the server.' },
  rejoin: { channelId: null, textTemplate: 'Welcome back {user}!' },
  autoRole: { roleIds: [] },
  conditionalRoles: [], // [{ minAccountAgeDays, minInvites, roleId }]
  verification: {
    mode: 'button', // 'button' | 'questions' | 'captcha'
    channelId: null,
    verifiedRoleId: null,
    questions: []
  },
  rolePanels: {
    reactionRoles: [], // [{ messageId, emoji, roleId }]
    buttonRoles: [],   // [{ customId, label, roleId }]
    selectMenuRoles: [] // [{ customId, placeholder, options: [{ label, value, roleId }] }]
  },
  counters: {
    voiceChannelId: null,
    voiceTemplate: 'Members: {memberCount}',
    milestones: [] // [{ count, channelId, message }]
  }
};

class MembersSystem {
  constructor(dbAdapter, managementSystem) {
    this.db = dbAdapter;
    this.management = managementSystem;
  }

  // ==================== 1. الإعدادات والتشغيل ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.members || {};
    return {
      ...structuredClone(DEFAULT_MEMBERS_CONFIG),
      ...saved,
      toggles: { ...DEFAULT_MEMBERS_CONFIG.toggles, ...(saved.toggles || {}) },
      welcome: { ...DEFAULT_MEMBERS_CONFIG.welcome, ...(saved.welcome || {}) },
      counters: { ...DEFAULT_MEMBERS_CONFIG.counters, ...(saved.counters || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.members = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  isEnabled(config, featureKey) {
    return this.management.isSystemEnabled(await this.management.getConfig(config.guildId || ''), 'members')
      ? Boolean(config.toggles?.[featureKey])
      : false;
  }

  formatTemplate(template, member, extra = {}) {
    const guild = member.guild;
    const rulesMention = extra.rulesChannelId ? `<#${extra.rulesChannelId}>` : '';
    return (template || '')
      .replaceAll('{user}', `<@${member.id}>`)
      .replaceAll('{username}', member.user.username)
      .replaceAll('{server}', guild.name)
      .replaceAll('{memberCount}', String(guild.memberCount))
      .replaceAll('{rules}', rulesMention);
  }

  // ==================== 2. الترحيب، المغادرة، والعودة ====================
  async handleMemberJoin(member, { inviteCount = 0, cardRenderer = null } = {}) {
    const config = await this.getConfig(member.guild.id);
    const guildConfig = await this.management.getConfig(member.guild.id);
    if (!guildConfig.systems?.members) return;

    const history = await this.db.getMemberHistory(member.guild.id, member.id).catch(() => null);
    const isRejoin = Boolean(history?.leftAt);

    if (config.toggles.joinRegistry) {
      await this.db.upsertMemberJoin(member.guild.id, member.id, {
        joinedAt: member.joinedAt?.toISOString() || new Date().toISOString(),
        invites: inviteCount,
        rejoins: (history?.rejoins || 0) + (isRejoin ? 1 : 0)
      });
    }

    if (isRejoin && config.toggles.rejoin && config.rejoin.channelId) {
      const ch = member.guild.channels.cache.get(config.rejoin.channelId);
      if (ch) await ch.send(this.formatTemplate(config.rejoin.textTemplate, member));
    }

    if (config.toggles.welcome && config.welcome.channelId) {
      const ch = member.guild.channels.cache.get(config.welcome.channelId);
      if (ch) {
        const content = this.formatTemplate(config.welcome.textTemplate, member, {
          rulesChannelId: config.welcome.rulesChannelId
        });
        const files = [];
        if (config.toggles.welcomeCard && typeof cardRenderer === 'function') {
          const cardBuffer = await cardRenderer(member, config.welcome);
          if (cardBuffer) files.push({ attachment: cardBuffer, name: 'welcome.png' });
        }
        await ch.send({ content, files });
      }
    }

    if (config.toggles.autoRole && config.autoRole.roleIds?.length) {
      await member.roles.add(config.autoRole.roleIds, 'Auto Role').catch(() => null);
    }

    if (config.toggles.conditionalRoles && config.conditionalRoles.length) {
      const accountAgeDays = (Date.now() - member.user.createdTimestamp) / 86400000;
      for (const rule of config.conditionalRoles) {
        const ageOk = !rule.minAccountAgeDays || accountAgeDays >= rule.minAccountAgeDays;
        const invOk = !rule.minInvites || inviteCount >= rule.minInvites;
        if (ageOk && invOk && rule.roleId) {
          await member.roles.add(rule.roleId, 'Conditional Auto Role').catch(() => null);
        }
      }
    }

    await this.syncCountersAndMilestones(member.guild, config);
  }

  async handleMemberLeave(member) {
    const config = await this.getConfig(member.guild.id);
    const guildConfig = await this.management.getConfig(member.guild.id);
    if (!guildConfig.systems?.members) return;

    if (config.toggles.joinRegistry) {
      await this.db.markMemberLeft(member.guild.id, member.id, new Date().toISOString()).catch(() => null);
    }

    if (config.toggles.leave && config.leave.channelId) {
      const ch = member.guild.channels.cache.get(config.leave.channelId);
      if (ch) await ch.send(this.formatTemplate(config.leave.textTemplate, member));
    }

    await this.syncCountersAndMilestones(member.guild, config);
  }

  // ==================== 3. الرتب المؤقتة واختيار الرتب ====================
  async grantTempRole(guild, memberId, roleId, durationMs, actorId = 'system') {
    const expiresAt = Date.now() + durationMs;
    const member = await guild.members.fetch(memberId).catch(() => null);
    if (member) await member.roles.add(roleId, 'Temporary Role').catch(() => null);

    await this.db.saveTempRole({ guildId: guild.id, userId: memberId, roleId, expiresAt });
    await this.recordRoleAudit(guild.id, memberId, actorId, 'TEMP_ROLE_ADD', [roleId]);
  }

  async processExpiredTempRoles(client) {
    const expired = await this.db.getExpiredTempRoles(Date.now());
    for (const item of expired) {
      const guild = client.guilds.cache.get(item.guildId);
      const member = guild ? await guild.members.fetch(item.userId).catch(() => null) : null;
      if (member) await member.roles.remove(item.roleId, 'Temp Role Expired').catch(() => null);
      await this.db.deleteTempRole(item.id);
      await this.recordRoleAudit(item.guildId, item.userId, 'system', 'TEMP_ROLE_REMOVE', [item.roleId]);
    }
  }

  buildButtonRolesRow(buttons = []) {
    const row = new ActionRowBuilder();
    for (const btn of buttons.slice(0, 5)) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(btn.customId)
          .setLabel(btn.label)
          .setStyle(ButtonStyle.Secondary)
      );
    }
    return row;
  }

  buildSelectRolesRow(menuConfig) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(menuConfig.customId)
      .setPlaceholder(menuConfig.placeholder || 'اختر رتبك')
      .addOptions((menuConfig.options || []).slice(0, 25));
    return new ActionRowBuilder().addComponents(menu);
  }

  async handleReactionRole(guild, userId, messageId, emoji, add = true) {
    const config = await this.getConfig(guild.id);
    if (!config.toggles.reactionRoles) return;
    const rule = config.rolePanels.reactionRoles.find((r) => r.messageId === messageId && r.emoji === emoji);
    if (!rule) return;
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return;
    if (add) await member.roles.add(rule.roleId).catch(() => null);
    else await member.roles.remove(rule.roleId).catch(() => null);
  }

  // ==================== 4. التحقق (Verification / Questions / Captcha) ====================
  generateCaptchaCode(length = 6) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  }

  async completeVerification(member, { answers = [], captchaInput = null, expectedCaptcha = null } = {}) {
    const config = await this.getConfig(member.guild.id);
    if (!config.toggles.verification) return { ok: false, reason: 'DISABLED' };

    if (config.toggles.captcha && expectedCaptcha && captchaInput !== expectedCaptcha) {
      return { ok: false, reason: 'INVALID_CAPTCHA' };
    }

    if (config.toggles.verifyQuestions && config.verification.questions?.length) {
      const valid = config.verification.questions.every((q, i) => !q.expected || answers[i]?.trim() === q.expected.trim());
      if (!valid) return { ok: false, reason: 'INVALID_ANSWERS' };
    }

    if (config.verification.verifiedRoleId) {
      await member.roles.add(config.verification.verifiedRoleId, 'Verification Passed').catch(() => null);
    }
    return { ok: true };
  }

  // ==================== 5. العدادات، المعالم، معلومات وسجل الرتب ====================
  async syncCountersAndMilestones(guild, config) {
    if (config.toggles.voiceCounter && config.counters.voiceChannelId) {
      const ch = guild.channels.cache.get(config.counters.voiceChannelId);
      if (ch) {
        const name = (config.counters.voiceTemplate || 'Members: {memberCount}')
          .replaceAll('{memberCount}', String(guild.memberCount));
        await ch.setName(name).catch(() => null);
      }
    }

    if (config.toggles.milestones && config.counters.milestones?.length) {
      const milestone = config.counters.milestones.find((m) => m.count === guild.memberCount);
      if (milestone?.channelId) {
        const ch = guild.channels.cache.get(milestone.channelId);
        if (ch) await ch.send(milestone.message || `وصل السيرفر إلى ${guild.memberCount} عضو!`).catch(() => null);
      }
    }
  }

  async buildMemberInfoEmbed(member, invites = 0) {
    const roles = member.roles.cache
      .filter((r) => r.id !== member.guild.id)
      .map((r) => `<@&${r.id}>`)
      .join(', ') || 'لا يوجد';

    return new EmbedBuilder()
      .setTitle(member.user.username)
      .setThumbnail(member.user.displayAvatarURL())
      .addFields(
        { name: 'تاريخ الدخول', value: member.joinedAt ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : 'غير متوفر', inline: true },
        { name: 'تاريخ إنشاء الحساب', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
        { name: 'عدد الدعوات', value: String(invites), inline: true },
        { name: 'الرتب', value: roles }
      );
  }

  async handleRoleUpdateAudit(oldMember, newMember, actorId = 'unknown') {
    const config = await this.getConfig(newMember.guild.id);
    if (!config.toggles.roleAudit) return;

    const added = newMember.roles.cache.filter((r) => !oldMember.roles.cache.has(r.id)).map((r) => r.id);
    const removed = oldMember.roles.cache.filter((r) => !newMember.roles.cache.has(r.id)).map((r) => r.id);

    if (added.length) await this.recordRoleAudit(newMember.guild.id, newMember.id, actorId, 'ROLE_ADD', added);
    if (removed.length) await this.recordRoleAudit(newMember.guild.id, newMember.id, actorId, 'ROLE_REMOVE', removed);
  }

  async recordRoleAudit(guildId, userId, actorId, action, roleIds) {
    return this.management.recordAudit({
      guildId,
      actorId,
      action,
      target: userId,
      before: null,
      after: { roleIds }
    });
  }
}

module.exports = { MembersSystem, DEFAULT_MEMBERS_CONFIG };
