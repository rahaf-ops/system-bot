const { ChannelType, EmbedBuilder, PermissionFlagsBits } = require('discord.js');

const DEFAULT_EXTRAS_CONFIG = {
  enabled: true,
  communication: {
    confessionsChannelId: null,
    anonymousChannelId: null,
    feedbackChannelId: null,
    questionsChannelId: null,
    qaChannelId: null,
    reportsChannelId: null,
    adminMailChannelId: null
  },
  content: {
    autoResponders: [], // [{ id, trigger, matchType: 'exact'|'includes'|'regex', response, channelIds: [] }]
    customCommands: [], // [{ name, response, aliases: [], roleIds: [], channelIds: [] }]
    stickyMessages: {}, // { [channelId]: { id, content, messageId, updatedAt } }
    autoPublishChannelIds: [],
    autoThreadChannelIds: [],
    autoDeleteRules: [], // [{ channelId, maxAgeSec, containsText, deleteBots }]
    keywordAlerts: [], // [{ id, keyword, userIds: [], channelId }]
    rotatingWelcomeMessages: []
  },
  media: {
    galleryChannelId: null,
    archiveChannelId: null,
    messageTemplates: {} // { [key]: { title, content, color } }
  },
  smartAdmin: {
    presets: {
      community: { prefix: '!', welcomeEnabled: true, antiRaidEnabled: true },
      gaming: { prefix: '!', levelingEnabled: true, voiceAutoRooms: true },
      strict: { prefix: '!', lockdownReady: true, modLogsRequired: true }
    },
    requiredSystems: ['logging', 'moderation', 'security', 'members']
  }
};

class ExtrasSystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
    this.startedAt = Date.now();
  }

  // ==================== 1. الإعدادات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.extras || {};
    return {
      ...structuredClone(DEFAULT_EXTRAS_CONFIG),
      ...saved,
      communication: { ...DEFAULT_EXTRAS_CONFIG.communication, ...(saved.communication || {}) },
      content: {
        ...DEFAULT_EXTRAS_CONFIG.content,
        ...(saved.content || {}),
        stickyMessages: { ...(saved.content?.stickyMessages || {}) }
      },
      media: {
        ...DEFAULT_EXTRAS_CONFIG.media,
        ...(saved.media || {}),
        messageTemplates: { ...(saved.media?.messageTemplates || {}) }
      },
      smartAdmin: {
        ...DEFAULT_EXTRAS_CONFIG.smartAdmin,
        ...(saved.smartAdmin || {}),
        presets: { ...DEFAULT_EXTRAS_CONFIG.smartAdmin.presets, ...(saved.smartAdmin?.presets || {}) }
      }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.extras = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  // ==================== 2. أنظمة المعلومات ====================
  buildServerInfoEmbed(guild) {
    return new EmbedBuilder()
      .setColor(0x6366f1)
      .setTitle(`معلومات السيرفر — ${guild.name}`)
      .setThumbnail(guild.iconURL({ size: 512 }) || null)
      .addFields(
        { name: 'الأعضاء', value: String(guild.memberCount ?? 0), inline: true },
        { name: 'الرتب', value: String(guild.roles?.cache?.size ?? 0), inline: true },
        { name: 'القنوات', value: String(guild.channels?.cache?.size ?? 0), inline: true },
        { name: 'المالك', value: guild.ownerId ? `<@${guild.ownerId}>` : 'غير متوفر', inline: true },
        { name: 'أيقونة السيرفر', value: guild.iconURL({ size: 1024 }) || 'لا توجد', inline: false }
      );
  }

  buildUserInfoEmbed(member) {
    const user = member.user || member;
    return new EmbedBuilder()
      .setColor(0x0ea5e9)
      .setTitle(`معلومات العضو — ${user.username}`)
      .setThumbnail(user.displayAvatarURL({ size: 512 }))
      .setImage(user.bannerURL?.({ size: 1024 }) || null)
      .addFields(
        { name: 'المعرف', value: user.id, inline: true },
        { name: 'تاريخ الحساب', value: `<t:${Math.floor(user.createdTimestamp / 1000)}:D>`, inline: true },
        {
          name: 'تاريخ الدخول',
          value: member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : 'غير متوفر',
          inline: true
        }
      );
  }

  getAvatarUrl(user, size = 1024) {
    return user.displayAvatarURL({ size, extension: 'png' });
  }

  async getBannerUrl(client, userId, size = 1024) {
    const user = await client.users.fetch(userId, { force: true }).catch(() => null);
    return user?.bannerURL({ size, extension: 'png' }) || null;
  }

  buildRoleInfoEmbed(role) {
    return new EmbedBuilder()
      .setColor(role.color || 0x94a3b8)
      .setTitle(`معلومات الرتبة — ${role.name}`)
      .addFields(
        { name: 'المعرف', value: role.id, inline: true },
        { name: 'عدد الأعضاء', value: String(role.members?.size ?? 0), inline: true },
        { name: 'الترتيب', value: String(role.position), inline: true }
      );
  }

  buildChannelInfoEmbed(channel) {
    return new EmbedBuilder()
      .setColor(0x10b981)
      .setTitle(`معلومات القناة — #${channel.name}`)
      .addFields(
        { name: 'المعرف', value: channel.id, inline: true },
        { name: 'النوع', value: String(channel.type), inline: true },
        { name: 'التباطؤ (Slowmode)', value: `${channel.rateLimitPerUser ?? 0}s`, inline: true }
      );
  }

  buildBotInfoEmbed(client) {
    const uptimeSec = Math.floor((Date.now() - this.startedAt) / 1000);
    return new EmbedBuilder()
      .setColor(0x8b5cf6)
      .setTitle(`معلومات البوت — ${client.user?.username || 'Fofo'}`)
      .addFields(
        { name: 'Ping', value: `${Math.round(client.ws?.ping ?? 0)}ms`, inline: true },
        { name: 'Uptime', value: `${uptimeSec}s`, inline: true },
        { name: 'السيرفرات', value: String(client.guilds?.cache?.size ?? 0), inline: true }
      );
  }

  // ==================== 3. أنظمة التواصل ====================
  async sendCommunication(guild, kind, { authorId = null, title = null, content, anonymous = true }) {
    const config = await this.getConfig(guild.id);
    const map = {
      confession: config.communication.confessionsChannelId,
      anonymous: config.communication.anonymousChannelId,
      secret_suggestion: config.communication.anonymousChannelId || config.communication.feedbackChannelId,
      feedback: config.communication.feedbackChannelId,
      question: config.communication.questionsChannelId,
      qa: config.communication.qaChannelId,
      report: config.communication.reportsChannelId,
      admin_mail: config.communication.adminMailChannelId
    };
    const channelId = map[kind];
    const ch = channelId ? guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null) : null;
    if (!ch?.isTextBased()) return { ok: false, reason: 'CHANNEL_NOT_CONFIGURED' };

    const record = {
      id: `comm_${Date.now()}`,
      kind,
      authorId: anonymous ? null : authorId,
      realAuthorId: authorId, // محفوظ داخلياً للمراجعة عند الحاجة
      anonymous,
      title,
      content,
      createdAt: new Date().toISOString()
    };
    await this.db.saveCommunicationEntry?.(guild.id, record);

    const embed = new EmbedBuilder()
      .setColor(kind === 'report' || kind === 'admin_mail' ? 0xef4444 : 0x3b82f6)
      .setTitle(title || `رسالة (${kind})`)
      .setDescription(content)
      .setFooter({ text: anonymous ? 'إرسال مجهول' : `من: ${authorId}` })
      .setTimestamp();

    const msg = await ch.send({ embeds: [embed] }).catch(() => null);
    return { ok: Boolean(msg), record, messageId: msg?.id || null };
  }

  // ==================== 4. أنظمة المحتوى ====================
  resolveCustomCommand(config, inputName) {
    const clean = String(inputName || '').trim().toLowerCase();
    return (config.content.customCommands || []).find(
      (cmd) => cmd.name.toLowerCase() === clean || (cmd.aliases || []).some((a) => a.toLowerCase() === clean)
    ) || null;
  }

  findAutoResponder(config, channelId, content) {
    const text = String(content || '');
    return (config.content.autoResponders || []).find((rule) => {
      if (rule.channelIds?.length && !rule.channelIds.includes(channelId)) return false;
      if (rule.matchType === 'exact') return text.trim().toLowerCase() === rule.trigger.toLowerCase();
      if (rule.matchType === 'regex') {
        try {
          return new RegExp(rule.trigger, 'i').test(text);
        } catch {
          return false;
        }
      }
      return text.toLowerCase().includes(rule.trigger.toLowerCase());
    }) || null;
  }

  async refreshStickyMessage(guild, channelId, content) {
    const config = await this.getConfig(guild.id);
    const ch = guild.channels.cache.get(channelId);
    if (!ch?.isTextBased()) return null;

    const prev = config.content.stickyMessages?.[channelId];
    if (prev?.messageId) {
      const oldMsg = await ch.messages.fetch(prev.messageId).catch(() => null);
      if (oldMsg) await oldMsg.delete().catch(() => null);
    }

    const sent = await ch.send(content).catch(() => null);
    if (!sent) return null;

    config.content.stickyMessages[channelId] = {
      id: prev?.id || `stk_${Date.now()}`,
      content,
      messageId: sent.id,
      updatedAt: new Date().toISOString()
    };
    await this.saveConfig(guild.id, config);
    return sent;
  }

  async handleMessageContentRules(message) {
    if (!message.guild || message.author?.bot) return;
    const config = await this.getConfig(message.guild.id);
    if (!config.enabled) return;

    // Auto Publish (News Channels)
    if (config.content.autoPublishChannelIds?.includes(message.channel.id) && message.crosspostable) {
      await message.crosspost().catch(() => null);
    }

    // Auto Thread
    if (config.content.autoThreadChannelIds?.includes(message.channel.id) && message.startThread) {
      await message.startThread({
        name: (message.content || 'نقاش').slice(0, 80),
        autoArchiveDuration: 1440
      }).catch(() => null);
    }

    // Keyword Notifications
    const lower = (message.content || '').toLowerCase();
    for (const rule of config.content.keywordAlerts || []) {
      if (rule.keyword && lower.includes(String(rule.keyword).toLowerCase())) {
        const ch = rule.channelId ? message.guild.channels.cache.get(rule.channelId) : null;
        const mentions = (rule.userIds || []).map((id) => `<@${id}>`).join(' ');
        if (ch?.isTextBased() && mentions) {
          await ch.send(`🔔 تنبيه كلمة مفتاحية \`${rule.keyword}\` في <#${message.channel.id}>: ${mentions}`).catch(() => null);
        }
      }
    }

    // Sticky Refresh
    const sticky = config.content.stickyMessages?.[message.channel.id];
    if (sticky && message.id !== sticky.messageId) {
      await this.refreshStickyMessage(message.guild, message.channel.id, sticky.content).catch(() => null);
    }
  }

  async scheduleMessage(guildId, { channelId, content, runAt, repeatIntervalMs = null, createdBy }) {
    const job = {
      id: `smsg_${Date.now()}`,
      guildId,
      channelId,
      content,
      runAt: new Date(runAt).toISOString(),
      repeatIntervalMs,
      createdBy,
      status: 'scheduled'
    };
    await this.db.saveScheduledMessage?.(guildId, job);
    return job;
  }

  async runAutoDeleteSweep(guild, now = Date.now()) {
    const config = await this.getConfig(guild.id);
    for (const rule of config.content.autoDeleteRules || []) {
      const ch = guild.channels.cache.get(rule.channelId);
      if (!ch?.isTextBased()) continue;
      const messages = await ch.messages.fetch({ limit: 50 }).catch(() => null);
      if (!messages) continue;

      const maxAgeMs = Math.max(1, Number(rule.maxAgeSec || 3600)) * 1000;
      for (const msg of messages.values()) {
        if (rule.deleteBots && !msg.author?.bot) continue;
        if (rule.containsText && !(msg.content || '').includes(rule.containsText)) continue;
        if (now - msg.createdTimestamp >= maxAgeMs) {
          await msg.delete().catch(() => null);
        }
      }
    }
  }

  getRotatingWelcomeMessage(config, member) {
    const list = config.content.rotatingWelcomeMessages || [];
    if (!list.length) return `أهلاً بك <@${member.id}> في ${member.guild.name}!`;
    const tpl = list[Math.floor(Math.random() * list.length)];
    return String(tpl).replaceAll('{user}', `<@${member.id}>`).replaceAll('{guild}', member.guild.name);
  }

  // ==================== 5. أنظمة الملفات والوسائط ====================
  async saveMediaItem(guildId, { kind = 'link', title, url = null, fileName = null, tags = [], uploadedBy }) {
    // kind: 'link' | 'image' | 'file' | 'announcement_archive'
    const item = {
      id: `med_${Date.now()}`,
      guildId,
      kind,
      title,
      url,
      fileName,
      tags,
      uploadedBy,
      createdAt: new Date().toISOString()
    };
    await this.db.saveMediaItem?.(guildId, item);
    return item;
  }

  async setMessageTemplate(guildId, key, template, actorId) {
    const config = await this.getConfig(guildId);
    config.media.messageTemplates[key] = template;
    await this.saveConfig(guildId, config);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'TEMPLATE_SET',
      target: key,
      before: null,
      after: template
    });
    return template;
  }

  // ==================== 6. أنظمة الإدارة الذكية ====================
  async runBatchActions(guild, actions = [], actorId = 'system') {
    const results = [];
    for (const act of actions) {
      if (act.type === 'set_prefix') {
        await this.management.setPrefix(guild.id, act.prefix, actorId);
        results.push({ type: act.type, ok: true });
      } else if (act.type === 'toggle_system') {
        const cfg = await this.management.getConfig(guild.id);
        cfg.systems[act.system] = { ...(cfg.systems[act.system] || {}), enabled: Boolean(act.enabled) };
        await this.management.saveConfig(guild.id, cfg);
        results.push({ type: act.type, system: act.system, ok: true });
      } else if (act.type === 'refresh_sticky') {
        await this.refreshStickyMessage(guild, act.channelId, act.content);
        results.push({ type: act.type, ok: true });
      } else {
        results.push({ type: act.type, ok: false, reason: 'UNSUPPORTED_BATCH_ACTION' });
      }
    }
    return results;
  }

  async applyPreset(guildId, presetName, actorId) {
    const config = await this.getConfig(guildId);
    const preset = config.smartAdmin.presets?.[presetName];
    if (!preset) throw new Error('PRESET_NOT_FOUND');

    const guildConfig = await this.management.getConfig(guildId);
    if (preset.prefix) guildConfig.prefix = preset.prefix;
    for (const [k, v] of Object.entries(preset)) {
      if (k === 'prefix') continue;
      guildConfig.systems[k] = { ...(guildConfig.systems[k] || {}), ...(typeof v === 'object' ? v : { enabled: Boolean(v) }) };
    }
    await this.management.saveConfig(guildId, guildConfig);
    await this.management.recordAudit({ guildId, actorId, action: 'PRESET_APPLY', target: presetName, before: null, after: preset });
    return guildConfig;
  }

  async auditGuildSetup(guild) {
    const guildConfig = await this.management.getConfig(guild.id);
    const extras = await this.getConfig(guild.id);
    const missing = [];
    const permissionConflicts = [];

    const me = guild.members?.me;
    if (me) {
      const neededPerms = [
        PermissionFlagsBits.ManageRoles,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ModerateMembers,
        PermissionFlagsBits.ViewAuditLog
      ];
      for (const perm of neededPerms) {
        if (!me.permissions.has(perm)) {
          permissionConflicts.push({ type: 'MISSING_BOT_PERMISSION', permission: String(perm) });
        }
      }

      const highestBotPos = me.roles?.highest?.position ?? 0;
      for (const role of guild.roles.cache.values()) {
        if (!role.managed && role.id !== guild.id && role.position >= highestBotPos) {
          permissionConflicts.push({ type: 'ROLE_HIERARCHY_CONFLICT', roleId: role.id, roleName: role.name });
        }
      }
    }

    for (const sys of extras.smartAdmin.requiredSystems || []) {
      if (!guildConfig.systems?.[sys]?.enabled) {
        missing.push(`SYSTEM_DISABLED:${sys}`);
      }
    }
    if (!guildConfig.logging?.channels?.modActions && !guildConfig.logging?.channels?.adminActions) {
      missing.push('MISSING_LOG_CHANNEL');
    }

    return {
      guildId: guild.id,
      healthy: missing.length === 0 && permissionConflicts.length === 0,
      missingSettings: missing,
      permissionConflicts
    };
  }

  async runSetupWizard(guild, { presetName = 'community', logChannelId = null, welcomeChannelId = null, actorId = 'system' }) {
    const guildConfig = await this.management.getConfig(guild.id);
    if (logChannelId) {
      guildConfig.logging = guildConfig.logging || { channels: {} };
      guildConfig.logging.channels.modActions = logChannelId;
      guildConfig.logging.channels.adminActions = logChannelId;
    }
    if (welcomeChannelId) {
      guildConfig.systems.members = { ...(guildConfig.systems.members || {}), enabled: true, welcomeChannelId };
    }
    await this.management.saveConfig(guild.id, guildConfig);

    if (presetName) {
      await this.applyPreset(guild.id, presetName, actorId).catch(() => null);
    }

    return this.auditGuildSetup(guild);
  }
}

module.exports = { ExtrasSystem, DEFAULT_EXTRAS_CONFIG };
