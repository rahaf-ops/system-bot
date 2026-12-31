const DASHBOARD_SECTIONS = [
  { key: 'overview', label: 'ملخص السيرفر', title: 'Overview', systemKey: null },
  { key: 'members', label: 'إدارة الأعضاء', title: 'Members', systemKey: 'members' },
  { key: 'moderation', label: 'الإشراف والعقوبات', title: 'Moderation', systemKey: 'moderation' },
  { key: 'security', label: 'الحماية', title: 'Security', systemKey: 'security' },
  { key: 'tickets', label: 'إعداد التكتات', title: 'Tickets', systemKey: 'tickets' },
  { key: 'roles', label: 'إدارة الرتب', title: 'Roles', systemKey: 'roles' },
  { key: 'welcome', label: 'الترحيب', title: 'Welcome', systemKey: 'members' },
  { key: 'logs', label: 'اللوقات', title: 'Logs', systemKey: 'logging' },
  { key: 'leveling', label: 'المستويات', title: 'Leveling', systemKey: 'leveling' },
  { key: 'events', label: 'الفعاليات', title: 'Events', systemKey: 'events' },
  { key: 'giveaways', label: 'المسابقات', title: 'Giveaways', systemKey: 'giveaways' },
  { key: 'economy', label: 'الاقتصاد', title: 'Economy', systemKey: 'economy' },
  { key: 'games', label: 'الألعاب', title: 'Games', systemKey: 'games' },
  { key: 'applications', label: 'التقديمات', title: 'Applications', systemKey: 'applications' },
  { key: 'staff', label: 'إدارة الطاقم', title: 'Staff', systemKey: 'staffManagement' },
  { key: 'analytics', label: 'الإحصائيات', title: 'Analytics', systemKey: 'analytics' },
  { key: 'backups', label: ' النسخ الاحتياطية', title: 'Backups', systemKey: 'backup' },
  { key: 'automations', label: 'الأتمتة', title: 'Automations', systemKey: 'customSystems' },
  { key: 'customization', label: 'التخصيص', title: 'Customization', systemKey: 'extras' },
  { key: 'subscription', label: 'الاشتراك', title: 'Subscription', systemKey: null }
];

class DashboardSystem {
  constructor(dbAdapter, managementSystem, deps = {}) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.deps = deps; // { subscriptions, analytics, backup, staff, customSystems, extras, support, ai }
  }

  // ==================== 1. قائمة السيرفرات الخاصة بالعميل ====================
  async getCustomerGuilds(client, customerId) {
    const customer = this.deps.subscriptions
      ? await this.deps.subscriptions.getOrCreateCustomer(customerId).catch(() => null)
      : null;

    const linkedIds = new Set(customer?.linkedGuildIds || []);
    const guilds = [];

    for (const guild of client.guilds.cache.values()) {
      const member = guild.members.cache.get(customerId) || await guild.members.fetch(customerId).catch(() => null);
      const isAdmin = Boolean(member?.permissions?.has('Administrator') || guild.ownerId === customerId);
      if (!isAdmin && !linkedIds.has(guild.id)) continue;

      const sub = this.deps.subscriptions
        ? await this.deps.subscriptions.getGuildSubscription(guild.id).catch(() => null)
        : null;

      guilds.push({
        id: guild.id,
        name: guild.name,
        iconUrl: guild.iconURL({ size: 256 }) || null,
        memberCount: guild.memberCount ?? 0,
        isOwner: guild.ownerId === customerId,
        subscription: {
          planId: sub?.planId || 'free',
          status: sub?.status || 'active',
          expiresAt: sub?.expiresAt || null
        }
      });
    }

    return guilds;
  }

  // ==================== 2. التحقق من صلاحية إدارة سيرفر محدد ====================
  async assertGuildAccess(client, customerId, guildId) {
    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return { ok: false, reason: 'GUILD_NOT_FOUND' };

    const member = guild.members.cache.get(customerId) || await guild.members.fetch(customerId).catch(() => null);
    const customer = this.deps.subscriptions
      ? await this.deps.subscriptions.getOrCreateCustomer(customerId).catch(() => null)
      : null;

    const hasAccess =
      guild.ownerId === customerId ||
      Boolean(member?.permissions?.has('Administrator')) ||
      Boolean(customer?.linkedGuildIds?.includes(guildId));

    if (!hasAccess) return { ok: false, reason: 'FORBIDDEN_GUILD' };
    return { ok: true, guild };
  }

  // ==================== 3. قراءة قسم محدد لسيرفر معين ====================
  async getSectionPayload(client, customerId, guildId, sectionKey) {
    const access = await this.assertGuildAccess(client, customerId, guildId);
    if (!access.ok) return access;

    const section = DASHBOARD_SECTIONS.find((s) => s.key === sectionKey);
    if (!section) return { ok: false, reason: 'SECTION_NOT_FOUND' };

    const guildConfig = await this.management.getConfig(guildId);
    const entitlements = this.deps.subscriptions
      ? await this.deps.subscriptions.getEffectiveEntitlements(guildId).catch(() => null)
      : null;

    const locked =
      section.systemKey && entitlements
        ? !entitlements.allowedSystems.includes('*') && !entitlements.allowedSystems.includes(section.systemKey)
        : false;

    const data = await this._loadSectionData(access.guild, guildConfig, section.key, entitlements);

    return {
      ok: true,
      guildId,
      section,
      locked,
      entitlements,
      data
    };
  }

  async _loadSectionData(guild, guildConfig, sectionKey, entitlements) {
    const systems = guildConfig.systems || {};
    const guildId = guild.id;

    switch (sectionKey) {
      case 'overview': {
        const snapshot = this.deps.analytics
          ? await this.deps.analytics.getSnapshot(guild, { period: 'weekly' }).catch(() => null)
          : null;
        return {
          guild: { id: guild.id, name: guild.name, memberCount: guild.memberCount },
          prefix: guildConfig.prefix || '!',
          subscription: entitlements,
          snapshot
        };
      }
      case 'members':
        return { config: systems.members || {} };
      case 'moderation':
        return { config: systems.moderation || {} };
      case 'security':
        return { config: systems.security || {} };
      case 'tickets':
        return { config: systems.tickets || {} };
      case 'roles':
        return {
          config: systems.roles || {},
          guildRoles: [...guild.roles.cache.values()].map((r) => ({ id: r.id, name: r.name, color: r.color }))
        };
      case 'welcome':
        return {
          members: systems.members || {},
          rotatingWelcomeMessages: systems.extras?.content?.rotatingWelcomeMessages || []
        };
      case 'logs':
        return { logging: guildConfig.logging || { channels: {} } };
      case 'leveling':
        return { config: systems.leveling || {} };
      case 'events':
        return { config: systems.events || {} };
      case 'giveaways':
        return { config: systems.giveaways || {} };
      case 'economy':
        return { config: systems.economy || {} };
      case 'games':
        return { config: systems.games || {} };
      case 'applications':
        return { config: systems.applications || {} };
      case 'staff':
        return {
          config: systems.staffManagement || {},
          staffList: this.deps.staff ? await this.deps.staff.getStaffList(guildId).catch(() => []) : []
        };
      case 'analytics':
        return {
          config: systems.analytics || {},
          snapshot: this.deps.analytics
            ? await this.deps.analytics.getSnapshot(guild, { period: 'weekly' }).catch(() => null)
            : null
        };
      case 'backups':
        return {
          config: systems.backup || {},
          backups: this.deps.backup ? await this.deps.backup.listBackups(guildId, 20).catch(() => []) : [],
          restoreHistory: this.deps.backup ? await this.deps.backup.getRestoreHistory(guildId, 20).catch(() => []) : []
        };
      case 'automations':
        return { config: systems.customSystems || {} };
      case 'customization':
        return {
          prefix: guildConfig.prefix || '!',
          extras: systems.extras || {}
        };
      case 'subscription': {
        const sub = this.deps.subscriptions
          ? await this.deps.subscriptions.getGuildSubscription(guildId).catch(() => null)
          : null;
        const billingCfg = this.deps.subscriptions
          ? await this.deps.subscriptions.getGlobalConfig().catch(() => null)
          : null;
        return {
          subscription: sub,
          entitlements,
          plans: billingCfg?.plans || {},
          addons: billingCfg?.addons || {}
        };
      }
      default:
        return {};
    }
  }

  // ==================== 4. حفظ إعدادات قسم لسيرفر محدد ====================
  async updateSectionConfig(client, customerId, guildId, sectionKey, patch = {}) {
    const access = await this.assertGuildAccess(client, customerId, guildId);
    if (!access.ok) return access;

    const section = DASHBOARD_SECTIONS.find((s) => s.key === sectionKey);
    if (!section) return { ok: false, reason: 'SECTION_NOT_FOUND' };

    if (section.systemKey && this.deps.subscriptions) {
      const allowed = await this.deps.subscriptions.canUseSystem(guildId, section.systemKey).catch(() => true);
      if (!allowed) return { ok: false, reason: 'PLAN_UPGRADE_REQUIRED', systemKey: section.systemKey };
    }

    const guildConfig = await this.management.getConfig(guildId);
    const before = structuredClone(guildConfig);
    guildConfig.systems = guildConfig.systems || {};

    if (sectionKey === 'overview' || sectionKey === 'customization') {
      if (typeof patch.prefix === 'string' && patch.prefix.trim()) {
        guildConfig.prefix = patch.prefix.trim();
      }
      if (patch.extras && typeof patch.extras === 'object') {
        guildConfig.systems.extras = { ...(guildConfig.systems.extras || {}), ...patch.extras };
      }
    } else if (sectionKey === 'welcome') {
      guildConfig.systems.members = { ...(guildConfig.systems.members || {}), ...(patch.members || patch) };
      if (Array.isArray(patch.rotatingWelcomeMessages)) {
        guildConfig.systems.extras = guildConfig.systems.extras || {};
        guildConfig.systems.extras.content = {
          ...(guildConfig.systems.extras.content || {}),
          rotatingWelcomeMessages: patch.rotatingWelcomeMessages
        };
      }
    } else if (sectionKey === 'logs') {
      guildConfig.logging = {
        ...(guildConfig.logging || {}),
        ...(patch.logging || patch)
      };
    } else if (section.systemKey) {
      guildConfig.systems[section.systemKey] = {
        ...(guildConfig.systems[section.systemKey] || {}),
        ...patch
      };
    }

    const saved = await this.management.saveConfig(guildId, guildConfig);
    await this.management.recordAudit({
      guildId,
      actorId: customerId,
      action: `DASHBOARD_UPDATE_${sectionKey.toUpperCase()}`,
      target: guildId,
      before: before.systems?.[section.systemKey] || null,
      after: patch
    });

    return { ok: true, guildId, sectionKey, config: saved };
  }
}

module.exports = { DashboardSystem, DASHBOARD_SECTIONS };
