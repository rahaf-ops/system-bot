const DEFAULT_PLANS = {
  free: {
    id: 'free',
    name: 'Free Plan',
    priceMonthly: 0,
    priceYearly: 0,
    currency: 'USD',
    allowedSystems: ['members', 'logging', 'extras'],
    limits: {
      maxGuilds: 1,
      maxTickets: 25,
      maxCustomCommands: 5,
      maxBackups: 2,
      storageMb: 50,
      maxAutoRules: 3
    }
  },
  basic: {
    id: 'basic',
    name: 'Basic Plan',
    priceMonthly: 5,
    priceYearly: 50,
    currency: 'USD',
    allowedSystems: ['members', 'logging', 'moderation', 'roles', 'tickets', 'extras'],
    limits: {
      maxGuilds: 1,
      maxTickets: 200,
      maxCustomCommands: 20,
      maxBackups: 5,
      storageMb: 250,
      maxAutoRules: 10
    }
  },
  pro: {
    id: 'pro',
    name: 'Pro Plan',
    priceMonthly: 12,
    priceYearly: 120,
    currency: 'USD',
    allowedSystems: [
      'members', 'logging', 'moderation', 'roles', 'tickets',
      'events', 'economy', 'community', 'voice', 'socialProfiles', 'extras'
    ],
    limits: {
      maxGuilds: 2,
      maxTickets: 1000,
      maxCustomCommands: 75,
      maxBackups: 15,
      storageMb: 1024,
      maxAutoRules: 30
    }
  },
  premium: {
    id: 'premium',
    name: 'Premium Plan',
    priceMonthly: 25,
    priceYearly: 250,
    currency: 'USD',
    allowedSystems: [
      'members', 'logging', 'moderation', 'roles', 'tickets',
      'events', 'economy', 'community', 'voice', 'socialProfiles',
      'partnerships', 'staffManagement', 'analytics', 'customSystems', 'extras'
    ],
    limits: {
      maxGuilds: 5,
      maxTickets: 5000,
      maxCustomCommands: 250,
      maxBackups: 40,
      storageMb: 5120,
      maxAutoRules: 100
    }
  },
  ultimate: {
    id: 'ultimate',
    name: 'Ultimate Plan',
    priceMonthly: 49,
    priceYearly: 490,
    currency: 'USD',
    allowedSystems: ['*'], // جميع الأنظمة
    limits: {
      maxGuilds: 20,
      maxTickets: -1, // -1 = غير محدود
      maxCustomCommands: -1,
      maxBackups: 100,
      storageMb: 20480,
      maxAutoRules: -1
    }
  }
};

const DEFAULT_SUBSCRIPTION_CONFIG = {
  enabled: true,
  defaultTrialDays: 7,
  expiryReminderDays: [7, 3, 1],
  autoDowngradeToFree: true,
  ownerIds: [],
  botInviteBaseUrl: 'https://discord.com/oauth2/authorize',
  plans: DEFAULT_PLANS,
  addons: {
    // { [addonId]: { id, name, priceMonthly, extraLimits: {}, unlockSystems: [] } }
  },
  coupons: {
    // { [CODE]: { code, percentOff, amountOff, maxUses, usedCount, expiresAt, active, applicablePlans: [] } }
  },
  seasonalOffers: [
    // { id, name, percentOff, startsAt, endsAt, active, planIds: [] }
  ]
};

class SubscriptionSystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
  }

  // ==================== 1. الإعدادات والخطط ====================
  async getGlobalConfig() {
    const saved = (await this.db.getGlobalBillingConfig?.()) || {};
    return {
      ...structuredClone(DEFAULT_SUBSCRIPTION_CONFIG),
      ...saved,
      plans: { ...structuredClone(DEFAULT_PLANS), ...(saved.plans || {}) },
      addons: { ...(saved.addons || {}) },
      coupons: { ...(saved.coupons || {}) },
      seasonalOffers: saved.seasonalOffers || []
    };
  }

  async saveGlobalConfig(nextConfig) {
    return this.db.saveGlobalBillingConfig?.(nextConfig);
  }

  async upsertPlan(planDef, ownerId) {
    const cfg = await this.getGlobalConfig();
    cfg.plans[planDef.id] = {
      ...(cfg.plans[planDef.id] || {}),
      ...planDef,
      limits: { ...(cfg.plans[planDef.id]?.limits || {}), ...(planDef.limits || {}) }
    };
    await this.saveGlobalConfig(cfg);
    await this._recordAdminAction(ownerId, 'PLAN_UPSERT', planDef.id, planDef);
    return cfg.plans[planDef.id];
  }

  async upsertCoupon(couponDef, ownerId) {
    const cfg = await this.getGlobalConfig();
    const code = String(couponDef.code).trim().toUpperCase();
    cfg.coupons[code] = {
      code,
      percentOff: Number(couponDef.percentOff || 0),
      amountOff: Number(couponDef.amountOff || 0),
      maxUses: couponDef.maxUses ?? null,
      usedCount: couponDef.usedCount ?? 0,
      expiresAt: couponDef.expiresAt || null,
      active: couponDef.active ?? true,
      applicablePlans: couponDef.applicablePlans || []
    };
    await this.saveGlobalConfig(cfg);
    await this._recordAdminAction(ownerId, 'COUPON_UPSERT', code, cfg.coupons[code]);
    return cfg.coupons[code];
  }

  async upsertAddon(addonDef, ownerId) {
    const cfg = await this.getGlobalConfig();
    cfg.addons[addonDef.id] = {
      id: addonDef.id,
      name: addonDef.name,
      priceMonthly: Number(addonDef.priceMonthly || 0),
      extraLimits: addonDef.extraLimits || {},
      unlockSystems: addonDef.unlockSystems || []
    };
    await this.saveGlobalConfig(cfg);
    await this._recordAdminAction(ownerId, 'ADDON_UPSERT', addonDef.id, cfg.addons[addonDef.id]);
    return cfg.addons[addonDef.id];
  }

  // ==================== 2. إدارة العملاء وربط Discord ====================
  async getOrCreateCustomer(userId, profile = {}) {
    const existing = await this.db.getCustomer?.(userId);
    if (existing) return existing;

    const customer = {
      userId,
      username: profile.username || null,
      email: profile.email || null,
      avatarUrl: profile.avatarUrl || null,
      discordLinked: true,
      linkedGuildIds: [],
      trialUsed: false,
      createdAt: new Date().toISOString(),
      lastLoginAt: new Date().toISOString()
    };
    await this.db.saveCustomer?.(userId, customer);
    return customer;
  }

  async recordCustomerLogin(userId, profile = {}) {
    const customer = await this.getOrCreateCustomer(userId, profile);
    customer.username = profile.username || customer.username;
    customer.avatarUrl = profile.avatarUrl || customer.avatarUrl;
    customer.email = profile.email || customer.email;
    customer.discordLinked = true;
    customer.lastLoginAt = new Date().toISOString();
    await this.db.saveCustomer?.(userId, customer);
    return customer;
  }

  async getBotInviteUrl(clientId, guildId = null, permissions = '8') {
    const cfg = await this.getGlobalConfig();
    const params = new URLSearchParams({
      client_id: String(clientId),
      permissions: String(permissions),
      scope: 'bot applications.commands'
    });
    if (guildId) {
      params.set('guild_id', String(guildId));
      params.set('disable_guild_select', 'true');
    }
    return `${cfg.botInviteBaseUrl}?${params.toString()}`;
  }

  async selectGuildForSubscription(userId, guildId) {
    const customer = await this.getOrCreateCustomer(userId);
    if (!customer.linkedGuildIds.includes(guildId)) {
      customer.linkedGuildIds.push(guildId);
      await this.db.saveCustomer?.(userId, customer);
    }
    return customer;
  }

  // ==================== 3. الاشتراكات، التسعير، الكوبونات، والعروض ====================
  async calculatePrice(planId, { billingCycle = 'monthly', couponCode = null, addonIds = [] } = {}) {
    const cfg = await this.getGlobalConfig();
    const plan = cfg.plans[planId];
    if (!plan) throw new Error('PLAN_NOT_FOUND');

    let subtotal = billingCycle === 'yearly' ? plan.priceYearly : plan.priceMonthly;
    for (const addonId of addonIds) {
      const addon = cfg.addons[addonId];
      if (!addon) continue;
      subtotal += billingCycle === 'yearly' ? addon.priceMonthly * 10 : addon.priceMonthly;
    }

    let discount = 0;
    const now = Date.now();

    // عروض موسمية
    const activeOffer = (cfg.seasonalOffers || []).find((o) => {
      if (!o.active) return false;
      const inWindow = now >= new Date(o.startsAt).getTime() && now <= new Date(o.endsAt).getTime();
      const applies = !o.planIds?.length || o.planIds.includes(planId);
      return inWindow && applies;
    });
    if (activeOffer) {
      discount += (subtotal * Number(activeOffer.percentOff || 0)) / 100;
    }

    // كوبون خصم
    let appliedCoupon = null;
    if (couponCode) {
      const code = String(couponCode).trim().toUpperCase();
      const c = cfg.coupons[code];
      const notExpired = !c?.expiresAt || new Date(c.expiresAt).getTime() > now;
      const hasUses = c?.maxUses == null || (c.usedCount || 0) < c.maxUses;
      const applies = !c?.applicablePlans?.length || c.applicablePlans.includes(planId);
      if (c && c.active && notExpired && hasUses && applies) {
        discount += c.percentOff ? (subtotal * c.percentOff) / 100 : 0;
        discount += c.amountOff || 0;
        appliedCoupon = code;
      }
    }

    const total = Math.max(0, Number((subtotal - discount).toFixed(2)));
    return { planId, billingCycle, subtotal, discount: Number(discount.toFixed(2)), total, appliedCoupon, activeOffer: activeOffer?.id || null };
  }

  async getGuildSubscription(guildId) {
    const saved = await this.db.getSubscriptionByGuild?.(guildId);
    if (saved) return saved;
    return {
      id: `sub_free_${guildId}`,
      guildId,
      ownerUserId: null,
      planId: 'free',
      status: 'active', // active | trial | expired | cancelled | suspended
      billingCycle: 'monthly',
      addonIds: [],
      startedAt: new Date().toISOString(),
      expiresAt: null,
      autoRenew: false,
      remindersSent: []
    };
  }

  async startTrial(guildId, userId, planId = 'pro', days = null) {
    const cfg = await this.getGlobalConfig();
    const customer = await this.getOrCreateCustomer(userId);
    if (customer.trialUsed) return { ok: false, reason: 'TRIAL_ALREADY_USED' };

    const trialDays = Number(days ?? cfg.defaultTrialDays ?? 7);
    const now = Date.now();
    const sub = {
      id: `sub_${Date.now()}`,
      guildId,
      ownerUserId: userId,
      planId,
      status: 'trial',
      billingCycle: 'trial',
      addonIds: [],
      startedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + trialDays * 86400000).toISOString(),
      autoRenew: false,
      remindersSent: []
    };

    customer.trialUsed = true;
    await this.db.saveCustomer?.(userId, customer);
    await this.db.saveSubscription?.(guildId, sub);
    return { ok: true, subscription: sub };
  }

  async activateOrRenewSubscription(guildId, userId, planId, {
    durationDays = 30,
    billingCycle = 'monthly',
    addonIds = [],
    couponCode = null,
    paymentMethod = 'manual',
    amountPaid = null,
    activatedBy = 'system'
  } = {}) {
    const cfg = await this.getGlobalConfig();
    const price = await this.calculatePrice(planId, { billingCycle, couponCode, addonIds });
    const existing = await this.getGuildSubscription(guildId);

    const now = Date.now();
    const baseMs = existing?.expiresAt && new Date(existing.expiresAt).getTime() > now
      ? new Date(existing.expiresAt).getTime()
      : now;

    const sub = {
      id: existing?.id?.startsWith('sub_free_') ? `sub_${Date.now()}` : existing.id,
      guildId,
      ownerUserId: userId,
      planId,
      status: 'active',
      billingCycle,
      addonIds: [...new Set([...(existing.addonIds || []), ...addonIds])],
      startedAt: existing?.startedAt || new Date(now).toISOString(),
      expiresAt: new Date(baseMs + Number(durationDays) * 86400000).toISOString(),
      autoRenew: false,
      remindersSent: []
    };

    await this.db.saveSubscription?.(guildId, sub);
    await this.selectGuildForSubscription(userId, guildId);

    if (price.appliedCoupon && cfg.coupons[price.appliedCoupon]) {
      cfg.coupons[price.appliedCoupon].usedCount = (cfg.coupons[price.appliedCoupon].usedCount || 0) + 1;
      await this.saveGlobalConfig(cfg);
    }

    const payment = {
      id: `pay_${Date.now()}`,
      guildId,
      userId,
      planId,
      amount: amountPaid ?? price.total,
      currency: cfg.plans[planId]?.currency || 'USD',
      paymentMethod,
      couponCode: price.appliedCoupon,
      status: 'paid',
      activatedBy,
      createdAt: new Date().toISOString()
    };
    await this.db.recordPayment?.(payment);
    await this.db.recordOrder?.({
      id: `ord_${Date.now()}`,
      guildId,
      userId,
      planId,
      addonIds,
      price,
      status: 'completed',
      createdAt: new Date().toISOString()
    });

    await this._recordAdminAction(activatedBy, 'SUBSCRIPTION_ACTIVATE', guildId, { planId, durationDays, paymentId: payment.id });
    return { subscription: sub, payment };
  }

  async changePlan(guildId, newPlanId, actorId = 'system') {
    const sub = await this.getGuildSubscription(guildId);
    const before = sub.planId;
    sub.planId = newPlanId;
    await this.db.saveSubscription?.(guildId, sub);
    await this._recordAdminAction(actorId, 'SUBSCRIPTION_CHANGE_PLAN', guildId, { before, after: newPlanId });
    return sub;
  }

  async extendSubscription(guildId, extraDays, actorId = 'owner', reason = 'Extension / Bonus days') {
    const sub = await this.getGuildSubscription(guildId);
    const baseMs = sub.expiresAt ? Math.max(Date.now(), new Date(sub.expiresAt).getTime()) : Date.now();
    sub.expiresAt = new Date(baseMs + Number(extraDays) * 86400000).toISOString();
    sub.status = 'active';
    sub.remindersSent = [];
    await this.db.saveSubscription?.(guildId, sub);
    await this._recordAdminAction(actorId, 'SUBSCRIPTION_EXTEND', guildId, { extraDays, reason, expiresAt: sub.expiresAt });
    return sub;
  }

  async cancelOrSuspendSubscription(guildId, status = 'cancelled', actorId = 'owner', reason = '') {
    const sub = await this.getGuildSubscription(guildId);
    sub.status = status; // 'cancelled' | 'suspended'
    await this.db.saveSubscription?.(guildId, sub);
    await this._recordAdminAction(actorId, `SUBSCRIPTION_${status.toUpperCase()}`, guildId, { reason });
    return sub;
  }

  // ==================== 4. التحكم بالمزايا والحدود ====================
  async getEffectiveEntitlements(guildId) {
    const cfg = await this.getGlobalConfig();
    const sub = await this.getGuildSubscription(guildId);
    const isActive = (sub.status === 'active' || sub.status === 'trial') &&
      (!sub.expiresAt || new Date(sub.expiresAt).getTime() > Date.now());

    const activePlanId = isActive ? sub.planId : 'free';
    const plan = cfg.plans[activePlanId] || DEFAULT_PLANS.free;

    const allowedSystems = new Set(plan.allowedSystems || []);
    const limits = { ...(plan.limits || {}) };

    if (isActive) {
      for (const addonId of sub.addonIds || []) {
        const addon = cfg.addons[addonId];
        if (!addon) continue;
        for (const sys of addon.unlockSystems || []) allowedSystems.add(sys);
        for (const [k, v] of Object.entries(addon.extraLimits || {})) {
          if (limits[k] === -1) continue;
          limits[k] = (limits[k] || 0) + Number(v || 0);
        }
      }
    }

    return {
      planId: activePlanId,
      status: isActive ? sub.status : 'expired',
      expiresAt: sub.expiresAt,
      allowedSystems: [...allowedSystems],
      limits
    };
  }

  async canUseSystem(guildId, systemKey) {
    const ent = await this.getEffectiveEntitlements(guildId);
    return ent.allowedSystems.includes('*') || ent.allowedSystems.includes(systemKey);
  }

  async checkLimit(guildId, limitKey, currentUsage) {
    const ent = await this.getEffectiveEntitlements(guildId);
    const max = ent.limits[limitKey];
    if (max === -1 || max === undefined) return { ok: true, max: -1, current: currentUsage };
    return { ok: currentUsage < max, max, current: currentUsage };
  }

  // ==================== 5. جدولة الانتهاء والتنبيهات ====================
  async runExpiryScheduler(client, now = Date.now()) {
    const cfg = await this.getGlobalConfig();
    const subs = (await this.db.getAllSubscriptions?.()) || [];

    for (const sub of subs) {
      if (!sub.expiresAt || sub.status === 'cancelled' || sub.status === 'suspended') continue;
      const expMs = new Date(sub.expiresAt).getTime();
      const remainingDays = Math.ceil((expMs - now) / 86400000);

      if (expMs <= now && sub.status !== 'expired') {
        sub.status = 'expired';
        if (cfg.autoDowngradeToFree) sub.planId = 'free';
        await this.db.saveSubscription?.(sub.guildId, sub);
        await this._notifyOwnerUser(client, sub.ownerUserId, `⚠️ انتهى اشتراك السيرفر \`${sub.guildId}\` وتم إيقاف المزايا المدفوعة تلقائياً.`);
      } else if (remainingDays > 0 && (cfg.expiryReminderDays || []).includes(remainingDays)) {
        if (!sub.remindersSent?.includes(remainingDays)) {
          sub.remindersSent = [...(sub.remindersSent || []), remainingDays];
          await this.db.saveSubscription?.(sub.guildId, sub);
          await this._notifyOwnerUser(client, sub.ownerUserId, `⏰ تذكير: اشتراك السيرفر \`${sub.guildId}\` سينتهي خلال ${remainingDays} يوم.`);
        }
      }
    }
  }

  async _notifyOwnerUser(client, userId, text) {
    if (!userId || !client?.users) return;
    const user = await client.users.fetch(userId).catch(() => null);
    if (user) await user.send(text).catch(() => null);
  }

  // ==================== 6. لوحة تحكم المالك (Owner Dashboard) ====================
  async getOwnerDashboardSummary() {
    const customers = (await this.db.getAllCustomers?.()) || [];
    const subscriptions = (await this.db.getAllSubscriptions?.()) || [];
    const payments = (await this.db.getAllPayments?.()) || [];

    const active = subscriptions.filter((s) => s.status === 'active' || s.status === 'trial');
    const expired = subscriptions.filter((s) => s.status === 'expired');
    const totalRevenue = payments
      .filter((p) => p.status === 'paid')
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);

    const planCounts = {};
    for (const s of active) planCounts[s.planId] = (planCounts[s.planId] || 0) + 1;

    return {
      totalCustomers: customers.length,
      subscribedGuilds: subscriptions.length,
      activeSubscriptions: active.length,
      expiredSubscriptions: expired.length,
      totalRevenue: Number(totalRevenue.toFixed(2)),
      planCounts,
      topUsedSystems: (await this.db.getTopUsedSystems?.(10)) || []
    };
  }

  async broadcastToCustomers(client, { title, message, type = 'announcement', actorId = 'owner' }) {
    const customers = (await this.db.getAllCustomers?.()) || [];
    let delivered = 0;
    for (const c of customers) {
      const user = await client.users?.fetch(c.userId).catch(() => null);
      if (!user) continue;
      const sent = await user.send(`**${title}**\n${message}`).catch(() => null);
      if (sent) delivered += 1;
    }
    await this._recordAdminAction(actorId, `BROADCAST_${type.toUpperCase()}`, 'all_customers', { title, delivered });
    return { totalCustomers: customers.length, delivered };
  }

  async createSupportTicket(userId, { guildId = null, subject, message }) {
    const ticket = {
      id: `csup_${Date.now()}`,
      userId,
      guildId,
      subject,
      message,
      status: 'open', // open | pending | closed
      replies: [],
      createdAt: new Date().toISOString()
    };
    await this.db.saveCustomerSupportTicket?.(ticket);
    return ticket;
  }

  async _recordAdminAction(actorId, action, target, details) {
    await this.db.recordBillingAudit?.({
      id: `baud_${Date.now()}`,
      actorId,
      action,
      target,
      details,
      at: new Date().toISOString()
    });
  }
}

module.exports = { SubscriptionSystem, DEFAULT_PLANS, DEFAULT_SUBSCRIPTION_CONFIG };
