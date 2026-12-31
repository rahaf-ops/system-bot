const { EmbedBuilder } = require('discord.js');

const LOG_TYPES = [
  // الرسائل
  'messageDelete',
  'messageBulkDelete',
  'messageEdit',
  // الأعضاء والأسماء
  'memberJoin',
  'memberLeave',
  'memberUpdate',
  'nickname',
  'roleAssign',
  // الرتب والقنوات
  'roleCreate',
  'roleDelete',
  'roleUpdate',
  'channelCreate',
  'channelDelete',
  'channelUpdate',
  // الصوت
  'voiceJoin',
  'voiceLeave',
  'voiceMove',
  'voiceMute',
  'voiceDeafen',
  // العقوبات والسجن
  'ban',
  'unban',
  'kick',
  'timeout',
  'prison',
  // الدعوات، الإيموجي، الستيكرات، الثريدات، الويبهوكات، السيرفر
  'invite',
  'emoji',
  'sticker',
  'thread',
  'webhook',
  'serverUpdate',
  // الإدارة والأنظمة
  'adminActions',
  'commandUsage',
  'ticket',
  'application',
  'giveaway',
  'economy',
  'securityAlert',
  'subscription'
];

const DEFAULT_TEMPLATES = {
  messageDelete: { title: 'حذف رسالة', color: 0xef4444, description: 'تم حذف رسالة لـ {user} في {channel}:\n```{content}```' },
  messageBulkDelete: { title: 'حذف جماعي للرسائل', color: 0xdc2626, description: 'تم حذف **{count}** رسالة في {channel}.' },
  messageEdit: { title: 'تعديل رسالة', color: 0xf59e0b, description: 'عدّل {user} رسالته في {channel}.\n**قبل:** {before}\n**بعد:** {after}' },
  memberJoin: { title: 'دخول عضو', color: 0x10b981, description: 'انضم {user} (`{userId}`) إلى السيرفر.' },
  memberLeave: { title: 'خروج عضو', color: 0x6b7280, description: 'غادر {user} (`{userId}`) السيرفر.' },
  memberUpdate: { title: 'تحديث بيانات عضو', color: 0x3b82f6, description: 'تم تحديث حساب/عضوية {user}: {details}' },
  nickname: { title: 'تغيير لقب عضو', color: 0x6366f1, description: '{user}: `{before}` ⬅️ `{after}`' },
  roleAssign: { title: 'تعديل رتب عضو', color: 0x8b5cf6, description: '{user} — {details}' },
  roleCreate: { title: 'إنشاء رتبة', color: 0x22c55e, description: 'تم إنشاء الرتبة {role} بواسطة {executor}.' },
  roleDelete: { title: 'حذف رتبة', color: 0xef4444, description: 'تم حذف الرتبة `{roleName}` بواسطة {executor}.' },
  roleUpdate: { title: 'تعديل رتبة', color: 0xf59e0b, description: 'تم تعديل الرتبة {role}: {details}' },
  channelCreate: { title: 'إنشاء روم', color: 0x22c55e, description: 'تم إنشاء {channel} بواسطة {executor}.' },
  channelDelete: { title: 'حذف روم', color: 0xef4444, description: 'تم حذف الروم `{channelName}` بواسطة {executor}.' },
  channelUpdate: { title: 'تعديل روم', color: 0x3b82f6, description: 'تم تعديل {channel}: {details}' },
  voiceJoin: { title: 'دخول روم صوتي', color: 0x10b981, description: 'دخل {user} إلى {channel}.' },
  voiceLeave: { title: 'خروج من روم صوتي', color: 0x6b7280, description: 'خرج {user} من {channel}.' },
  voiceMove: { title: 'انتقال صوتي', color: 0x06b6d4, description: 'انتقل {user} من {fromChannel} إلى {toChannel}.' },
  voiceMute: { title: 'ميوت صوتي', color: 0xf97316, description: '{user} — {details}' },
  voiceDeafen: { title: 'ديفن صوتي', color: 0xea580c, description: '{user} — {details}' },
  ban: { title: 'حظر عضو (Ban)', color: 0x991b1b, description: 'تم حظر {user} بواسطة {executor}.\n**السبب:** {reason}' },
  unban: { title: 'فك حظر (Unban)', color: 0x14b8a6, description: 'تم فك الحظر عن `{userId}` بواسطة {executor}.' },
  kick: { title: 'طرد عضو (Kick)', color: 0xf97316, description: 'تم طرد {user} بواسطة {executor}.\n**السبب:** {reason}' },
  timeout: { title: 'تايم أوت (Timeout)', color: 0xeab308, description: 'أُعطي {user} تايم أوت بواسطة {executor}.\n**المدة:** {duration}\n**السبب:** {reason}' },
  prison: { title: 'نظام السجن (Prison)', color: 0x334155, description: '{user} — {details}' },
  invite: { title: 'الدعوات (Invites)', color: 0x0ea5e9, description: '{details}' },
  emoji: { title: 'الإيموجي', color: 0xfbbf24, description: '{details}' },
  sticker: { title: 'الملصقات (Stickers)', color: 0xa855f7, description: '{details}' },
  thread: { title: 'الثريدات (Threads)', color: 0x3b82f6, description: '{details}' },
  webhook: { title: 'الويبهوكات (Webhooks)', color: 0xec4899, description: '{details}' },
  serverUpdate: { title: 'تحديث السيرفر', color: 0x64748b, description: '{details}' },
  adminActions: { title: 'إجراء إداري', color: 0x2563eb, description: '{executor}: {details}' },
  commandUsage: { title: 'استخدام أمر', color: 0x475569, description: '{user} استخدم الأمر `{command}` في {channel}.' },
  ticket: { title: 'سجل التذاكر', color: 0x06b6d4, description: '{details}' },
  application: { title: 'سجل التقديمات', color: 0x8b5cf6, description: '{details}' },
  giveaway: { title: 'سجل الجيف أواي', color: 0xf43f5e, description: '{details}' },
  economy: { title: 'سجل الاقتصاد', color: 0x10b981, description: '{details}' },
  securityAlert: { title: 'تنبيه أمني', color: 0xd9383a, description: '{details}' },
  subscription: { title: 'سجل الاشتراكات', color: 0x6366f1, description: '{details}' }
};

function buildDefaultLoggingConfig() {
  const channels = {};
  const enabled = {};
  const formats = {};

  for (const type of LOG_TYPES) {
    channels[type] = null;
    enabled[type] = false;
    formats[type] = {
      mode: 'embed', // 'embed' | 'text'
      title: DEFAULT_TEMPLATES[type]?.title || type,
      color: DEFAULT_TEMPLATES[type]?.color || 0x3b82f6,
      description: DEFAULT_TEMPLATES[type]?.description || '{details}',
      footer: null,
      showThumbnail: true
    };
  }

  return {
    enabled: true,
    ignoreBotActions: true,
    ignoredChannelIds: [],
    ignoredRoleIds: [],
    channels,
    enabled,
    formats
  };
}

class LoggingSystem {
  constructor(managementSystem) {
    this.management = managementSystem;
    this.dedupeCache = new Map(); // لمنع تكرار اللوق في أقل من ثانية
  }

  // ==================== 1. الإعدادات والتخصيص ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const defaults = buildDefaultLoggingConfig();
    const saved = guildConfig.systems?.logging || {};

    const channels = { ...defaults.channels, ...(saved.channels || {}) };
    const enabled = { ...defaults.enabled, ...(saved.enabled || {}) };
    const formats = { ...defaults.formats };

    for (const type of LOG_TYPES) {
      if (saved.formats?.[type]) {
        formats[type] = { ...defaults.formats[type], ...saved.formats[type] };
      }
    }

    return {
      ...defaults,
      ...saved,
      channels,
      enabled,
      formats
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.logging = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  async setLogChannel(guildId, logType, channelId, actorId = 'system') {
    this._assertType(logType);
    const config = await this.getConfig(guildId);
    const before = config.channels[logType];
    config.channels[logType] = channelId || null;
    if (channelId) config.enabled[logType] = true;
    await this.saveConfig(guildId, config);
    await this.management.recordAudit({ guildId, actorId, action: 'LOG_CHANNEL_SET', target: logType, before, after: channelId });
    return config.channels[logType];
  }

  async setLogEnabled(guildId, logType, isEnabled, actorId = 'system') {
    this._assertType(logType);
    const config = await this.getConfig(guildId);
    const before = Boolean(config.enabled[logType]);
    config.enabled[logType] = Boolean(isEnabled);
    await this.saveConfig(guildId, config);
    await this.management.recordAudit({ guildId, actorId, action: 'LOG_TOGGLE', target: logType, before, after: Boolean(isEnabled) });
    return config.enabled[logType];
  }

  async setLogFormat(guildId, logType, patch, actorId = 'system') {
    this._assertType(logType);
    const config = await this.getConfig(guildId);
    const current = config.formats[logType] || buildDefaultLoggingConfig().formats[logType];
    config.formats[logType] = { ...current, ...patch };
    await this.saveConfig(guildId, config);
    await this.management.recordAudit({ guildId, actorId, action: 'LOG_FORMAT_SET', target: logType, before: current, after: config.formats[logType] });
    return config.formats[logType];
  }

  _assertType(logType) {
    if (!LOG_TYPES.includes(logType)) {
      throw new Error(`UNKNOWN_LOG_TYPE: ${logType}`);
    }
  }

  // ==================== 2. الإرسال وتنسيق القوالب ====================
  formatTemplate(template, vars = {}) {
    let out = template || '';
    for (const [key, val] of Object.entries(vars)) {
      out = out.replaceAll(`{${key}}`, val == null ? '' : String(val));
    }
    return out;
  }

  _isDuplicate(guildId, logType, signature) {
    const key = `${guildId}:${logType}:${signature}`;
    const now = Date.now();
    const prev = this.dedupeCache.get(key);
    if (prev && now - prev < 1200) return true;
    this.dedupeCache.set(key, now);
    return false;
  }

  async log(guild, logType, payload = {}) {
    this._assertType(logType);
    if (!guild) return false;

    const config = await this.getConfig(guild.id);
    if (!config.enabled || config.enabled[logType] !== true) return false;

    const channelId = config.channels[logType];
    if (!channelId) return false;

    if (config.ignoreBotActions && payload.isBot) return false;
    if (payload.channelId && config.ignoredChannelIds?.includes(payload.channelId)) return false;
    if (payload.roleIds?.some((id) => config.ignoredRoleIds?.includes(id))) return false;

    const sig = payload.signature || JSON.stringify({
      u: payload.userId,
      c: payload.channelId,
      d: payload.details,
      r: payload.reason
    });
    if (this._isDuplicate(guild.id, logType, sig)) return false;

    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) return false;

    const fmt = config.formats[logType] || buildDefaultLoggingConfig().formats[logType];
    const vars = {
      user: payload.userId ? `<@${payload.userId}>` : (payload.username || 'غير معروف'),
      userId: payload.userId || '',
      username: payload.username || '',
      executor: payload.executorId ? `<@${payload.executorId}>` : (payload.executorName || 'النظام'),
      channel: payload.channelId ? `<#${payload.channelId}>` : (payload.channelName || ''),
      channelName: payload.channelName || '',
      fromChannel: payload.fromChannelId ? `<#${payload.fromChannelId}>` : '',
      toChannel: payload.toChannelId ? `<#${payload.toChannelId}>` : '',
      role: payload.roleId ? `<@&${payload.roleId}>` : '',
      roleName: payload.roleName || '',
      content: payload.content || '',
      before: payload.before || '',
      after: payload.after || '',
      count: payload.count ?? 0,
      duration: payload.duration || '',
      reason: payload.reason || 'غير محدد',
      command: payload.command || '',
      details: payload.details || ''
    };

    const description = this.formatTemplate(fmt.description, vars);

    if (fmt.mode === 'text') {
      await channel.send({ content: `**${fmt.title}**\n${description}`.slice(0, 2000) }).catch(() => null);
      return true;
    }

    const embed = new EmbedBuilder()
      .setColor(fmt.color ?? 0x3b82f6)
      .setTitle(fmt.title)
      .setDescription(description.slice(0, 4096))
      .setTimestamp();

    if (fmt.showThumbnail && payload.avatarUrl) {
      embed.setThumbnail(payload.avatarUrl);
    }
    if (Array.isArray(payload.fields) && payload.fields.length) {
      embed.addFields(payload.fields.slice(0, 25));
    }
    if (fmt.footer) {
      embed.setFooter({ text: this.formatTemplate(fmt.footer, vars) });
    }

    await channel.send({ embeds: [embed] }).catch(() => null);
    return true;
  }

  // ==================== 3. اختصارات جاهزة لربط الأحداث ====================
  logMessageDelete(guild, data) { return this.log(guild, 'messageDelete', data); }
  logMessageBulkDelete(guild, data) { return this.log(guild, 'messageBulkDelete', data); }
  logMessageEdit(guild, data) { return this.log(guild, 'messageEdit', data); }
  logMemberJoin(guild, data) { return this.log(guild, 'memberJoin', data); }
  logMemberLeave(guild, data) { return this.log(guild, 'memberLeave', data); }
  logMemberUpdate(guild, data) { return this.log(guild, 'memberUpdate', data); }
  logNickname(guild, data) { return this.log(guild, 'nickname', data); }
  logRoleAssign(guild, data) { return this.log(guild, 'roleAssign', data); }
  logRoleCreate(guild, data) { return this.log(guild, 'roleCreate', data); }
  logRoleDelete(guild, data) { return this.log(guild, 'roleDelete', data); }
  logRoleUpdate(guild, data) { return this.log(guild, 'roleUpdate', data); }
  logChannelCreate(guild, data) { return this.log(guild, 'channelCreate', data); }
  logChannelDelete(guild, data) { return this.log(guild, 'channelDelete', data); }
  logChannelUpdate(guild, data) { return this.log(guild, 'channelUpdate', data); }
  logVoiceJoin(guild, data) { return this.log(guild, 'voiceJoin', data); }
  logVoiceLeave(guild, data) { return this.log(guild, 'voiceLeave', data); }
  logVoiceMove(guild, data) { return this.log(guild, 'voiceMove', data); }
  logVoiceMute(guild, data) { return this.log(guild, 'voiceMute', data); }
  logVoiceDeafen(guild, data) { return this.log(guild, 'voiceDeafen', data); }
  logBan(guild, data) { return this.log(guild, 'ban', data); }
  logUnban(guild, data) { return this.log(guild, 'unban', data); }
  logKick(guild, data) { return this.log(guild, 'kick', data); }
  logTimeout(guild, data) { return this.log(guild, 'timeout', data); }
  logPrison(guild, data) { return this.log(guild, 'prison', data); }
  logInvite(guild, data) { return this.log(guild, 'invite', data); }
  logEmoji(guild, data) { return this.log(guild, 'emoji', data); }
  logSticker(guild, data) { return this.log(guild, 'sticker', data); }
  logThread(guild, data) { return this.log(guild, 'thread', data); }
  logWebhook(guild, data) { return this.log(guild, 'webhook', data); }
  logServerUpdate(guild, data) { return this.log(guild, 'serverUpdate', data); }
  logAdminAction(guild, data) { return this.log(guild, 'adminActions', data); }
  logCommandUsage(guild, data) { return this.log(guild, 'commandUsage', data); }
  logTicket(guild, data) { return this.log(guild, 'ticket', data); }
  logApplication(guild, data) { return this.log(guild, 'application', data); }
  logGiveaway(guild, data) { return this.log(guild, 'giveaway', data); }
  logEconomy(guild, data) { return this.log(guild, 'economy', data); }
  logSecurityAlert(guild, data) { return this.log(guild, 'securityAlert', data); }
  logSubscription(guild, data) { return this.log(guild, 'subscription', data); }
}

module.exports = { LoggingSystem, LOG_TYPES, DEFAULT_TEMPLATES, buildDefaultLoggingConfig };
