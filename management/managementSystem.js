

const { PermissionsBitField } = require('discord.js');

const DEFAULT_PREFIX = '!';

const DEFAULT_GUILD_CONFIG = {
  guildId: null,
  locale: 'ar',
  prefix: DEFAULT_PREFIX,
  systems: {},
  commandRules: {},
  presets: {},
  branding: {
    botName: null,
    avatarUrl: null,
    bannerUrl: null,
    systemMessages: {}
  },
  updatedAt: null
};

const PLAN_FEATURES = {
  free: { customMessages: false, customAvatar: false, customBanner: false },
  pro: { customMessages: true, customAvatar: true, customBanner: false },
  enterprise: { customMessages: true, customAvatar: true, customBanner: true }
};

const MESSAGES = {
  ar: {
    systemEnabled: 'تم تفعيل النظام بنجاح.',
    systemDisabled: 'تم إيقاف النظام.',
    noPermission: 'لا تملك صلاحية استخدام هذا الأمر.',
    presetSaved: 'تم حفظ الإعدادات بنجاح.'
  },
  en: {
    systemEnabled: 'System enabled successfully.',
    systemDisabled: 'System disabled.',
    noPermission: 'You do not have permission to use this command.',
    presetSaved: 'Settings preset saved successfully.'
  }
};

class ManagementSystem {
  constructor(dbAdapter, defaultSystems = {}) {
    this.db = dbAdapter;
    this.defaultSystems = defaultSystems;
  }

  // ==================== 1. الإعدادات والوصول ====================
  async getConfig(guildId) {
    const saved = await this.db.findGuildConfig(guildId);
    return {
      ...structuredClone(DEFAULT_GUILD_CONFIG),
      ...saved,
      guildId,
      systems: { ...DEFAULT_GUILD_CONFIG.systems, ...(saved?.systems || {}) },
      commandRules: { ...DEFAULT_GUILD_CONFIG.commandRules, ...(saved?.commandRules || {}) },
      presets: { ...(saved?.presets || {}) },
      branding: {
        ...DEFAULT_GUILD_CONFIG.branding,
        ...(saved?.branding || {}),
        systemMessages: { ...(saved?.branding?.systemMessages || {}) }
      }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const payload = { ...nextConfig, guildId, updatedAt: new Date().toISOString() };
    await this.db.upsertGuildConfig(guildId, payload);
    return payload;
  }

  canAccessDashboard(guild, userId) {
    if (!guild || !userId) return false;
    if (guild.ownerId === userId) return true;
    const member = guild.members.cache.get(userId);
    return Boolean(member?.permissions.has(PermissionsBitField.Flags.Administrator));
  }

  // ==================== 2. تشغيل وإيقاف الأنظمة ====================
  isSystemEnabled(config, systemKey) {
    return config?.systems?.[systemKey] === true;
  }

  async setSystemEnabled({ guildId, actorId, systemKey, enabled }) {
    const config = await this.getConfig(guildId);
    const before = Boolean(config.systems[systemKey]);
    config.systems[systemKey] = Boolean(enabled);
    await this.saveConfig(guildId, config);
    await this.recordAudit({ guildId, actorId, action: 'SYSTEM_TOGGLE', target: systemKey, before, after: config.systems[systemKey] });
    return config.systems[systemKey];
  }

  async resetSystem({ guildId, actorId, systemKey }) {
    const config = await this.getConfig(guildId);
    const before = config.systems[systemKey];
    config.systems[systemKey] = structuredClone(this.defaultSystems[systemKey] ?? { enabled: false });
    delete config.branding.systemMessages[systemKey];
    await this.saveConfig(guildId, config);
    await this.recordAudit({ guildId, actorId, action: 'SYSTEM_RESET', target: systemKey, before, after: config.systems[systemKey] });
    return config.systems[systemKey];
  }

  // ==================== 3. البرفكس والصلاحيات ====================
  validatePrefix(prefix) {
    return typeof prefix === 'string' && prefix.trim().length >= 1 && prefix.trim().length <= 5 && !/\s/.test(prefix.trim());
  }

  async setPrefix({ guildId, actorId, prefix }) {
    if (!this.validatePrefix(prefix)) throw new Error('INVALID_PREFIX');
    const config = await this.getConfig(guildId);
    const before = config.prefix || DEFAULT_PREFIX;
    config.prefix = prefix.trim();
    await this.saveConfig(guildId, config);
    await this.recordAudit({ guildId, actorId, action: 'PREFIX_UPDATE', target: 'prefix', before, after: config.prefix });
    return config.prefix;
  }

  async setCommandRule({ guildId, actorId, commandName, rule }) {
    const config = await this.getConfig(guildId);
    const before = config.commandRules[commandName] || null;
    config.commandRules[commandName] = {
      enabled: rule.enabled ?? true,
      requiredPermissions: rule.requiredPermissions ?? [],
      allowedRoleIds: rule.allowedRoleIds ?? [],
      allowedChannelIds: rule.allowedChannelIds ?? []
    };
    await this.saveConfig(guildId, config);
    await this.recordAudit({ guildId, actorId, action: 'COMMAND_RULE_UPDATE', target: commandName, before, after: config.commandRules[commandName] });
    return config.commandRules[commandName];
  }

  canExecuteCommand(config, member, channelId, commandName) {
    const rule = config.commandRules?.[commandName];
    if (!rule) return true;
    if (rule.enabled === false) return false;
    if (rule.allowedChannelIds?.length && !rule.allowedChannelIds.includes(channelId)) return false;
    if (rule.allowedRoleIds?.length && !rule.allowedRoleIds.some((id) => member.roles.cache.has(id))) return false;
    if (rule.requiredPermissions?.length && !member.permissions.has(rule.requiredPermissions)) return false;
    return true;
  }

  // ==================== 4. الحفظ، التصدير، النسخ ====================
  async savePreset({ guildId, actorId, name }) {
    const config = await this.getConfig(guildId);
    config.presets[name] = {
      savedAt: new Date().toISOString(),
      data: this.extractPortableConfig(config)
    };
    await this.saveConfig(guildId, config);
    await this.recordAudit({ guildId, actorId, action: 'PRESET_SAVE', target: name, before: null, after: { name } });
    return config.presets[name];
  }

  extractPortableConfig(config) {
    return {
      locale: config.locale,
      prefix: config.prefix,
      systems: config.systems,
      commandRules: config.commandRules,
      branding: config.branding
    };
  }

  async exportConfig(guildId) {
    const config = await this.getConfig(guildId);
    return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), data: this.extractPortableConfig(config) }, null, 2);
  }

  async importConfig({ guildId, actorId, jsonPayload }) {
    const parsed = typeof jsonPayload === 'string' ? JSON.parse(jsonPayload) : jsonPayload;
    if (!parsed?.data) throw new Error('INVALID_CONFIG_PAYLOAD');

    const current = await this.getConfig(guildId);
    const next = { ...current, ...parsed.data };
    await this.saveConfig(guildId, next);
    await this.recordAudit({ guildId, actorId, action: 'CONFIG_IMPORT', target: guildId, before: null, after: { version: parsed.version || 1 } });
    return next;
  }

  async copyConfig({ sourceGuildId, targetGuildId, actorId }) {
    const exported = await this.exportConfig(sourceGuildId);
    return this.importConfig({ guildId: targetGuildId, actorId, jsonPayload: exported });
  }

  // ==================== 5. اللغة، الهوية، وسجل التغييرات ====================
  t(locale, key, config = null) {
    const override = config?.branding?.systemMessages?.[locale]?.[key];
    if (override) return override;
    const lang = MESSAGES[locale] ? locale : 'ar';
    return MESSAGES[lang][key] || key;
  }

  async applyBrandingByPlan(client, config, planTier) {
    const features = PLAN_FEATURES[planTier] || PLAN_FEATURES.free;
    const { botName, avatarUrl, bannerUrl } = config.branding || {};

    if (features.customAvatar && botName && client.user.username !== botName) {
      await client.user.setUsername(botName).catch(() => null);
    }
    if (features.customAvatar && avatarUrl) {
      await client.user.setAvatar(avatarUrl).catch(() => null);
    }
    if (features.customBanner && bannerUrl && typeof client.user.setBanner === 'function') {
      await client.user.setBanner(bannerUrl).catch(() => null);
    }
    return features;
  }

  async recordAudit(entry) {
    return this.db.insertAuditLog({ ...entry, createdAt: new Date().toISOString() });
  }

  async getAuditLogs(guildId, limit = 50) {
    return this.db.getAuditLogs(guildId, limit);
  }
}

module.exports = { ManagementSystem, DEFAULT_PREFIX, DEFAULT_GUILD_CONFIG, PLAN_FEATURES, MESSAGES };
