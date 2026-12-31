const { ChannelType, PermissionFlagsBits, EmbedBuilder } = require('discord.js');

const SERVER_TEMPLATES = {
  gaming: {
    key: 'gaming',
    name: 'سيرفر ألعاب (Gaming)',
    prefix: '!',
    categories: ['الاستقبال', 'الدردشة', 'الرومات الصوتية', 'الفعاليات والمسابقات', 'الإدارة واللوقات'],
    channels: [
      { name: 'الترحيب', type: ChannelType.GuildText, category: 'الاستقبال' },
      { name: 'القوانين', type: ChannelType.GuildText, category: 'الاستقبال' },
      { name: 'الشات-العام', type: ChannelType.GuildText, category: 'الدردشة' },
      { name: 'البحث-عن-فريق', type: ChannelType.GuildText, category: 'الدردشة' },
      { name: 'Auto-Voice', type: ChannelType.GuildVoice, category: 'الرومات الصوتية' },
      { name: 'الفعاليات', type: ChannelType.GuildText, category: 'الفعاليات والمسابقات' },
      { name: 'سجل-الإدارة', type: ChannelType.GuildText, category: 'الإدارة واللوقات' }
    ],
    systems: {
      members: { enabled: true },
      moderation: { enabled: true },
      leveling: { enabled: true },
      voice: { enabled: true },
      events: { enabled: true },
      logging: { enabled: true }
    }
  },
  community: {
    key: 'community',
    name: 'سيرفر مجتمعي (Community)',
    prefix: '!',
    categories: ['الاستقبال', 'المجتمع', 'الاقتراحات والتصويت', 'الدعم', 'الإدارة'],
    channels: [
      { name: 'أهلاً-بك', type: ChannelType.GuildText, category: 'الاستقبال' },
      { name: 'السوالف', type: ChannelType.GuildText, category: 'المجتمع' },
      { name: 'الاقتراحات', type: ChannelType.GuildText, category: 'الاقتراحات والتصويت' },
      { name: 'التذاكر', type: ChannelType.GuildText, category: 'الدعم' },
      { name: 'لوق-السيرفر', type: ChannelType.GuildText, category: 'الإدارة' }
    ],
    systems: {
      members: { enabled: true },
      community: { enabled: true },
      socialProfiles: { enabled: true },
      tickets: { enabled: true },
      logging: { enabled: true }
    }
  },
  store: {
    key: 'store',
    name: 'سيرفر متجر (Store / Services)',
    prefix: '!',
    categories: ['المتجر', 'الطلبات والدعم', 'الآراء والشراكات', 'الإدارة'],
    channels: [
      { name: 'المنتجات-والأسعار', type: ChannelType.GuildText, category: 'المتجر' },
      { name: 'فتح-طلب', type: ChannelType.GuildText, category: 'الطلبات والدعم' },
      { name: 'آراء-العملاء', type: ChannelType.GuildText, category: 'الآراء والشراكات' },
      { name: 'الشراكات', type: ChannelType.GuildText, category: 'الآراء والشراكات' },
      { name: 'سجل-العمليات', type: ChannelType.GuildText, category: 'الإدارة' }
    ],
    systems: {
      tickets: { enabled: true },
      economy: { enabled: true },
      partnerships: { enabled: true },
      moderation: { enabled: true },
      logging: { enabled: true }
    }
  }
};

const DEFAULT_MARKETPLACE_MODULES = {
  ai_copilot: {
    id: 'ai_copilot',
    name: 'AI Copilot Add-on',
    description: 'تلخيص التذاكر، تصنيف البلاغات، وصياغة الإعلانات بالذكاء الاصطناعي.',
    priceMonthly: 6,
    systemKey: 'aiFeatures',
    extraLimits: {}
  },
  extra_backups: {
    id: 'extra_backups',
    name: 'Backup Vault +50',
    description: 'زيادة حد النسخ الاحتياطية ومساحة التخزين.',
    priceMonthly: 4,
    systemKey: 'backup',
    extraLimits: { maxBackups: 50, storageMb: 4096 }
  },
  developer_api_pack: {
    id: 'developer_api_pack',
    name: 'Developer API Pro',
    description: 'مفاتيح API وWebhooks لربط المتاجر والأنظمة الخارجية.',
    priceMonthly: 9,
    systemKey: 'developerApi',
    extraLimits: { apiRequestsPerMinute: 300 }
  }
};

const DEFAULT_PRO_CONFIG = {
  enabled: true,
  branding: {
    botName: null,
    avatarUrl: null,
    embedColor: '#6366f1',
    footerText: 'Powered by Fofo',
    watermarkEnabled: true
  },
  developerApi: {
    enabled: false,
    rateLimitPerMinute: 120,
    webhookUrl: null,
    keys: [] // [{ id, name, keyHash, scopes: ['read:guild','write:config','events:trigger'], active, createdAt }]
  },
  advancedAutomations: [], // [{ id, name, enabled, triggerEvent, conditions, chain: [{ system, action, params }] }]
  scheduledTasks: []       // [{ id, name, enabled, runAt, repeatIntervalMs, taskType, payload, lastRunAt }]
};

class ProFeaturesSystem {
  constructor(dbAdapter, managementSystem, deps = {}) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.deps = deps; // { subscriptions, extras, analytics, backup, customSystems, dashboard }
  }

  // ==================== 1. الإعدادات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.proFeatures || {};
    return {
      ...structuredClone(DEFAULT_PRO_CONFIG),
      ...saved,
      branding: { ...DEFAULT_PRO_CONFIG.branding, ...(saved.branding || {}) },
      developerApi: {
        ...DEFAULT_PRO_CONFIG.developerApi,
        ...(saved.developerApi || {}),
        keys: saved.developerApi?.keys || []
      },
      advancedAutomations: saved.advancedAutomations || [],
      scheduledTasks: saved.scheduledTasks || []
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.proFeatures = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  // ==================== 2. One-Click Setup & Server Templates ====================
  getTemplates() {
    return Object.values(SERVER_TEMPLATES);
  }

  async applyOneClickSetup(guild, templateKey = 'community', { createChannels = false, actorId = 'owner' } = {}) {
    const template = SERVER_TEMPLATES[templateKey] || SERVER_TEMPLATES.community;
    const guildConfig = await this.management.getConfig(guild.id);

    guildConfig.prefix = template.prefix || guildConfig.prefix || '!';
    guildConfig.systems = guildConfig.systems || {};
    for (const [sysKey, sysCfg] of Object.entries(template.systems || {})) {
      guildConfig.systems[sysKey] = { ...(guildConfig.systems[sysKey] || {}), ...sysCfg };
    }

    const created = { categories: [], channels: [] };
    if (createChannels && guild.channels?.create) {
      const categoryMap = new Map();
      for (const catName of template.categories || []) {
        const cat = await guild.channels.create({ name: catName, type: ChannelType.GuildCategory }).catch(() => null);
        if (cat) {
          categoryMap.set(catName, cat.id);
          created.categories.push(cat.id);
        }
      }

      for (const chDef of template.channels || []) {
        const ch = await guild.channels
          .create({
            name: chDef.name,
            type: chDef.type,
            parent: chDef.category ? categoryMap.get(chDef.category) || null : null
          })
          .catch(() => null);
        if (ch) created.channels.push(ch.id);
      }

      const logChannelId = created.channels[created.channels.length - 1] || null;
      if (logChannelId) {
        guildConfig.logging = guildConfig.logging || { channels: {} };
        guildConfig.logging.channels.modActions = logChannelId;
        guildConfig.logging.channels.adminActions = logChannelId;
      }
    }

    await this.management.saveConfig(guild.id, guildConfig);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'ONE_CLICK_SETUP',
      target: template.key,
      before: null,
      after: { createChannels, createdCount: created.channels.length }
    });

    return { ok: true, template: template.key, created };
  }

  // ==================== 3. Smart Permissions & Server Health ====================
  async smartPermissionsCheck(guild) {
    const me = guild.members?.me;
    const required = [
      { key: 'ManageRoles', bit: PermissionFlagsBits.ManageRoles, reason: 'إدارة الرتب والترقيات' },
      { key: 'ManageChannels', bit: PermissionFlagsBits.ManageChannels, reason: 'الرومات المؤقتة والتذاكر' },
      { key: 'ModerateMembers', bit: PermissionFlagsBits.ModerateMembers, reason: 'التايم أوت والعقوبات' },
      { key: 'KickMembers', bit: PermissionFlagsBits.KickMembers, reason: 'الطرد الإشرافي' },
      { key: 'BanMembers', bit: PermissionFlagsBits.BanMembers, reason: 'الحظر والحماية' },
      { key: 'ViewAuditLog', bit: PermissionFlagsBits.ViewAuditLog, reason: 'مراقبة اللوقات والأمن' }
    ];

    const missing = [];
    const recommendations = [];

    if (me) {
      for (const req of required) {
        if (!me.permissions.has(req.bit)) {
          missing.push(req.key);
          recommendations.push(`منح البوت صلاحية ${req.key} (${req.reason}).`);
        }
      }

      const botTop = me.roles?.highest?.position ?? 0;
      const blockedRoles = [...guild.roles.cache.values()]
        .filter((r) => !r.managed && r.id !== guild.id && r.position >= botTop)
        .map((r) => ({ id: r.id, name: r.name }));

      if (blockedRoles.length) {
        recommendations.push('ارفع رتبة البوت أعلى من رتب المشرفين والأعضاء المستهدفين في قائمة الرتب.');
      }

      return { ok: missing.length === 0 && blockedRoles.length === 0, missing, blockedRoles, recommendations };
    }

    return { ok: false, missing: required.map((r) => r.key), blockedRoles: [], recommendations: ['تعذر قراءة عضو البوت.'] };
  }

  async getServerHealthReport(guild) {
    const perms = await this.smartPermissionsCheck(guild);
    const guildConfig = await this.management.getConfig(guild.id);
    const ent = this.deps.subscriptions
      ? await this.deps.subscriptions.getEffectiveEntitlements(guild.id).catch(() => null)
      : null;

    const issues = [...perms.recommendations];
    const hasLogs = Boolean(guildConfig.logging?.channels?.modActions || guildConfig.logging?.channels?.adminActions);
    if (!hasLogs) issues.push('لم يتم تحديد قناة لوقات أساسية (modActions / adminActions).');

    let score = 100;
    score -= perms.missing.length * 12;
    score -= Math.min(25, perms.blockedRoles.length * 5);
    if (!hasLogs) score -= 15;
    score = Math.max(0, score);

    const embed = new EmbedBuilder()
      .setColor(score >= 80 ? 0x10b981 : score >= 50 ? 0xf59e0b : 0xef4444)
      .setTitle(`🩺 تقرير صحة السيرفر — ${guild.name}`)
      .addFields(
        { name: 'النتيجة', value: `${score} / 100`, inline: true },
        { name: 'الخطة الحالية', value: ent?.planId || 'free', inline: true },
        { name: 'الصلاحيات الناقصة', value: perms.missing.length ? perms.missing.join(', ') : 'لا يوجد', inline: true },
        { name: 'التوصيات', value: issues.length ? issues.join('\n') : 'إعدادات السيرفر ممتازة.', inline: false }
      );

    return { score, perms, hasLogs, entitlements: ent, issues, embed };
  }

  // ==================== 4. Multi-Server Management & Activity Insights ====================
  async getMultiServerOverview(client, customerId) {
    if (!this.deps.dashboard) return [];
    const guilds = await this.deps.dashboard.getCustomerGuilds(client, customerId);
    const items = [];

    for (const g of guilds) {
      const guildObj = client.guilds.cache.get(g.id);
      const health = guildObj ? await this.getServerHealthReport(guildObj).catch(() => null) : null;
      items.push({
        ...g,
        healthScore: health?.score ?? null
      });
    }
    return items;
  }

  async getActivityInsights(guildId, days = 14) {
    const buckets = (await this.db.getAnalyticsBuckets?.(guildId, days)) || [];
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, messages: 0, voiceMinutes: 0 }));

    for (const b of buckets) {
      if (Array.isArray(b.hourly)) {
        for (const h of b.hourly) {
          const idx = Number(h.hour);
          if (idx >= 0 && idx < 24) {
            hourly[idx].messages += h.messages || 0;
            hourly[idx].voiceMinutes += h.voiceMinutes || 0;
          }
        }
      }
    }

    const peakHours = [...hourly]
      .sort((a, b) => b.messages + b.voiceMinutes - (a.messages + a.voiceMinutes))
      .slice(0, 3);

    return { guildId, days, hourly, peakHours };
  }

  // ==================== 5. Custom Branding & Custom Bot Profile ====================
  async updateBranding(guildId, patch = {}, actorId = 'owner') {
    const cfg = await this.getConfig(guildId);
    cfg.branding = { ...cfg.branding, ...patch };
    await this.saveConfig(guildId, cfg);
    await this.management.recordAudit({ guildId, actorId, action: 'BRANDING_UPDATE', target: guildId, before: null, after: cfg.branding });
    return cfg.branding;
  }

  async applyCustomBotProfile(client, guildId, { username = null, avatarUrl = null } = {}, actorId = 'owner') {
    const ent = this.deps.subscriptions
      ? await this.deps.subscriptions.getEffectiveEntitlements(guildId).catch(() => null)
      : null;
    const allowedPlan = !ent || ['pro', 'premium', 'ultimate'].includes(ent.planId);
    if (!allowedPlan) return { ok: false, reason: 'PLAN_UPGRADE_REQUIRED' };

    if (client?.user) {
      if (username) await client.user.setUsername(username).catch(() => null);
      if (avatarUrl) await client.user.setAvatar(avatarUrl).catch(() => null);
    }

    return this.updateBranding(guildId, { botName: username ?? undefined, avatarUrl: avatarUrl ?? undefined }, actorId);
  }

  // ==================== 6. Module Marketplace ====================
  async listMarketplace(guildId) {
    const sub = this.deps.subscriptions
      ? await this.deps.subscriptions.getGuildSubscription(guildId).catch(() => null)
      : null;
    const installed = new Set(sub?.addonIds || []);

    return Object.values(DEFAULT_MARKETPLACE_MODULES).map((m) => ({
      ...m,
      installed: installed.has(m.id)
    }));
  }

  async installMarketplaceAddon(guildId, userId, addonId, durationDays = 30) {
    const mod = DEFAULT_MARKETPLACE_MODULES[addonId];
    if (!mod) throw new Error('ADDON_NOT_FOUND');
    if (!this.deps.subscriptions) throw new Error('SUBSCRIPTION_SYSTEM_NOT_CONNECTED');

    const sub = await this.deps.subscriptions.getGuildSubscription(guildId);
    const nextAddons = [...new Set([...(sub.addonIds || []), addonId])];
    return this.deps.subscriptions.activateOrRenewSubscription(guildId, userId, sub.planId, {
      durationDays,
      addonIds: nextAddons,
      paymentMethod: 'marketplace',
      activatedBy: userId
    });
  }

  // ==================== 7. Advanced Automations & Scheduled Tasks ====================
  async upsertAdvancedAutomation(guildId, rule, actorId = 'owner') {
    const cfg = await this.getConfig(guildId);
    const id = rule.id || `adv_${Date.now()}`;
    const entry = {
      id,
      name: rule.name || id,
      enabled: rule.enabled ?? true,
      triggerEvent: rule.triggerEvent, // 'ticket_opened' | 'member_warned' | 'level_up' | 'partnership_accepted'
      conditions: rule.conditions || {},
      chain: rule.chain || [] // [{ system: 'economy'|'roles'|'logging'|'custom', action, params }]
    };

    const idx = cfg.advancedAutomations.findIndex((r) => r.id === id);
    if (idx >= 0) cfg.advancedAutomations[idx] = entry;
    else cfg.advancedAutomations.push(entry);

    await this.saveConfig(guildId, cfg);
    await this.management.recordAudit({ guildId, actorId, action: 'ADV_AUTOMATION_UPSERT', target: id, before: null, after: entry });
    return entry;
  }

  async runAdvancedAutomations(guild, triggerEvent, context = {}) {
    const cfg = await this.getConfig(guild.id);
    if (!cfg.enabled) return [];

    const results = [];
    for (const rule of cfg.advancedAutomations || []) {
      if (!rule.enabled || rule.triggerEvent !== triggerEvent) continue;

      for (const step of rule.chain || []) {
        if (step.system === 'backup' && this.deps.backup) {
          await this.deps.backup.createBackup(guild, { type: 'auto', createdBy: 'automation', label: rule.name }).catch(() => null);
        } else if (step.system === 'custom' && this.deps.customSystems) {
          await this.deps.customSystems.runAutomations(guild, triggerEvent, context).catch(() => null);
        }
        results.push({ ruleId: rule.id, step: step.system, action: step.action });
      }
    }
    return results;
  }

  async scheduleTask(guildId, task, actorId = 'owner') {
    const cfg = await this.getConfig(guildId);
    const entry = {
      id: `task_${Date.now()}`,
      name: task.name || 'Scheduled Task',
      enabled: task.enabled ?? true,
      runAt: new Date(task.runAt).toISOString(),
      repeatIntervalMs: task.repeatIntervalMs ? Number(task.repeatIntervalMs) : null,
      taskType: task.taskType, // 'backup' | 'health_report' | 'analytics_report'
      payload: task.payload || {},
      lastRunAt: null
    };
    cfg.scheduledTasks.push(entry);
    await this.saveConfig(guildId, cfg);
    await this.management.recordAudit({ guildId, actorId, action: 'TASK_SCHEDULE', target: entry.id, before: null, after: entry });
    return entry;
  }

  async runScheduledTasks(client, now = Date.now()) {
    for (const guild of client.guilds.cache.values()) {
      const cfg = await this.getConfig(guild.id).catch(() => null);
      if (!cfg?.enabled) continue;

      let changed = false;
      for (const task of cfg.scheduledTasks || []) {
        if (!task.enabled) continue;
        if (new Date(task.runAt).getTime() > now) continue;

        if (task.taskType === 'backup' && this.deps.backup) {
          await this.deps.backup.createBackup(guild, { type: 'scheduled', createdBy: 'task_runner', label: task.name }).catch(() => null);
        } else if (task.taskType === 'health_report' && cfg.developerApi?.webhookUrl) {
          const health = await this.getServerHealthReport(guild).catch(() => null);
          if (health && typeof fetch === 'function') {
            await fetch(cfg.developerApi.webhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ guildId: guild.id, score: health.score, issues: health.issues })
            }).catch(() => null);
          }
        } else if (task.taskType === 'analytics_report' && this.deps.analytics) {
          await this.deps.analytics.sendAutomatedReport(guild, task.payload?.period || 'weekly').catch(() => null);
        }

        task.lastRunAt = new Date(now).toISOString();
        if (task.repeatIntervalMs) {
          task.runAt = new Date(now + Number(task.repeatIntervalMs)).toISOString();
        } else {
          task.enabled = false;
        }
        changed = true;
      }

      if (changed) await this.saveConfig(guild.id, cfg);
    }
  }

  // ==================== 8. Developer API (Keys & Dispatch) ====================
  async createApiKey(guildId, { name, scopes = ['read:guild'] }, actorId = 'owner') {
    const cfg = await this.getConfig(guildId);
    const plainKey = `fofo_live_${guildId.slice(-6)}_${Math.random().toString(36).slice(2, 14)}`;
    const keyRecord = {
      id: `key_${Date.now()}`,
      name,
      token: plainKey, // في الإنتاج يُفضّل تخزين hash فقط وإرجاع plainKey مرة واحدة
      scopes,
      active: true,
      createdAt: new Date().toISOString()
    };

    cfg.developerApi.enabled = true;
    cfg.developerApi.keys.push(keyRecord);
    await this.saveConfig(guildId, cfg);
    await this.management.recordAudit({ guildId, actorId, action: 'API_KEY_CREATE', target: keyRecord.id, before: null, after: { name, scopes } });
    return keyRecord;
  }

  async verifyApiKey(guildId, token, requiredScope = 'read:guild') {
    const cfg = await this.getConfig(guildId);
    if (!cfg.developerApi?.enabled) return { ok: false, reason: 'API_DISABLED' };
    const found = (cfg.developerApi.keys || []).find((k) => k.active && k.token === token);
    if (!found) return { ok: false, reason: 'INVALID_API_KEY' };
    if (requiredScope && !found.scopes.includes('*') && !found.scopes.includes(requiredScope)) {
      return { ok: false, reason: 'INSUFFICIENT_SCOPE' };
    }
    return { ok: true, key: found };
  }

  async dispatchWebhookEvent(guildId, eventName, data = {}) {
    const cfg = await this.getConfig(guildId);
    const url = cfg.developerApi?.webhookUrl;
    if (!url || typeof fetch !== 'function') return { ok: false, reason: 'WEBHOOK_NOT_CONFIGURED' };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Fofo-Event': eventName },
      body: JSON.stringify({ guildId, event: eventName, data, sentAt: new Date().toISOString() })
    }).catch(() => null);

    return { ok: Boolean(res?.ok), status: res?.status ?? null };
  }
}

module.exports = {
  ProFeaturesSystem,
  SERVER_TEMPLATES,
  DEFAULT_MARKETPLACE_MODULES,
  DEFAULT_PRO_CONFIG
};
