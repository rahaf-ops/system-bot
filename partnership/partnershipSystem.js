const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_PARTNERSHIP_CONFIG = {
  enabled: true,
  panelChannelId: null,
  reviewChannelId: null,
  publishChannelId: null,
  managerRoleId: null,
  defaultDurationDays: 30,
  reminderBeforeDays: 3,
  requirements: {
    minMembers: 100,
    requireInviteLink: true,
    requireDescription: true,
    allowedCategories: ['gaming', 'community', 'tech', 'events']
  },
  blacklist: {
    guildIds: [],
    userIds: [],
    domains: []
  }
};

class PartnershipSystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
  }

  // ==================== 1. الإعدادات والـ Blacklist ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.partnerships || {};
    return {
      ...structuredClone(DEFAULT_PARTNERSHIP_CONFIG),
      ...saved,
      requirements: { ...DEFAULT_PARTNERSHIP_CONFIG.requirements, ...(saved.requirements || {}) },
      blacklist: { ...DEFAULT_PARTNERSHIP_CONFIG.blacklist, ...(saved.blacklist || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.partnerships = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  isManager(config, member) {
    if (!member) return false;
    if (member.permissions?.has('Administrator')) return true;
    return Boolean(config.managerRoleId && member.roles?.cache?.has(config.managerRoleId));
  }

  isBlacklisted(config, { partnerGuildId = null, applicantId = null, inviteUrl = '' } = {}) {
    const bl = config.blacklist || {};
    if (partnerGuildId && bl.guildIds?.includes(String(partnerGuildId))) {
      return { blocked: true, reason: 'GUILD_BLACKLISTED' };
    }
    if (applicantId && bl.userIds?.includes(String(applicantId))) {
      return { blocked: true, reason: 'USER_BLACKLISTED' };
    }
    if (inviteUrl && bl.domains?.some((d) => inviteUrl.toLowerCase().includes(String(d).toLowerCase()))) {
      return { blocked: true, reason: 'DOMAIN_BLACKLISTED' };
    }
    return { blocked: false };
  }

  async addToBlacklist(guildId, { guildIds = [], userIds = [], domains = [] }, actorId) {
    const config = await this.getConfig(guildId);
    config.blacklist.guildIds = [...new Set([...(config.blacklist.guildIds || []), ...guildIds.map(String)])];
    config.blacklist.userIds = [...new Set([...(config.blacklist.userIds || []), ...userIds.map(String)])];
    config.blacklist.domains = [
      ...new Set([...(config.blacklist.domains || []), ...domains.map((d) => d.toLowerCase())])
    ];
    await this.saveConfig(guildId, config);

    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'PARTNERSHIP_BLACKLIST_ADD',
      target: guildId,
      before: null,
      after: { guildIds, userIds, domains }
    });
    return config.blacklist;
  }

  // ==================== 2. لوحة الشراكات والتقديم ====================
  buildPartnershipPanel(guildId, config = null) {
    const req = config?.requirements || DEFAULT_PARTNERSHIP_CONFIG.requirements;
    const embed = new EmbedBuilder()
      .setColor(0x6366f1)
      .setTitle('🤝 نظام الشراكات (Partnership Panel)')
      .setDescription('لتقديم طلب شراكة مع السيرفر، اضغط على الزر بالأسفل وتأكد من استيفاء الشروط.')
      .addFields(
        { name: 'الحد الأدنى للأعضاء', value: String(req.minMembers || 0), inline: true },
        { name: 'المدة الافتراضية', value: `${config?.defaultDurationDays || 30} يوم`, inline: true },
        { name: 'رابط دعوة مطلوب', value: req.requireInviteLink ? 'نعم' : 'لا', inline: true }
      );

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`partner_apply:${guildId}`)
        .setLabel('طلب شراكة')
        .setStyle(ButtonStyle.Primary)
    );

    return { embeds: [embed], components: [row] };
  }

  async publishPanel(guild, channelId = null) {
    const config = await this.getConfig(guild.id);
    const targetId = channelId || config.panelChannelId;
    const ch = targetId
      ? guild.channels.cache.get(targetId) || await guild.channels.fetch(targetId).catch(() => null)
      : null;
    if (!ch?.isTextBased()) return null;
    return ch.send(this.buildPartnershipPanel(guild.id, config));
  }

  async submitRequest(guildId, applicantId, form) {
    const config = await this.getConfig(guildId);
    if (!config.enabled) return { ok: false, reason: 'DISABLED' };

    const partnerGuildId = form.partnerGuildId ? String(form.partnerGuildId) : null;
    const inviteLink = (form.inviteLink || '').trim();

    const blocked = this.isBlacklisted(config, { partnerGuildId, applicantId, inviteUrl: inviteLink });
    if (blocked.blocked) return { ok: false, reason: blocked.reason };

    const memberCount = Number(form.memberCount || 0);
    if (config.requirements.minMembers && memberCount < config.requirements.minMembers) {
      return { ok: false, reason: 'MIN_MEMBERS_NOT_MET', required: config.requirements.minMembers };
    }
    if (config.requirements.requireInviteLink && !inviteLink) {
      return { ok: false, reason: 'INVITE_REQUIRED' };
    }
    if (config.requirements.requireDescription && !(form.description || '').trim()) {
      return { ok: false, reason: 'DESCRIPTION_REQUIRED' };
    }

    const request = {
      id: `ptr_${Date.now()}`,
      guildId,
      applicantId,
      partnerGuildId,
      partnerName: form.partnerName,
      category: form.category || 'community',
      memberCount,
      inviteLink,
      description: form.description,
      repContact: form.repContact || null,
      status: 'pending', // pending | review | accepted | rejected
      reviewerId: null,
      reviewNote: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.db.savePartnershipRequest?.(guildId, request);

    if (this.logging) {
      await this.logging.log({ id: guildId }, 'adminActions', {
        executorId: applicantId,
        details: `طلب شراكة جديد من **${request.partnerName}** (${request.id})`
      }).catch(() => null);
    }

    return { ok: true, request };
  }

  // ==================== 3. المراجعة، القبول، والرفض ====================
  async reviewRequest(guildId, requestId, reviewerId, note = null) {
    const req = await this.db.getPartnershipRequest?.(guildId, requestId);
    if (!req) throw new Error('REQUEST_NOT_FOUND');

    req.status = 'review';
    req.reviewerId = reviewerId;
    if (note !== null) req.reviewNote = note;
    req.updatedAt = new Date().toISOString();

    await this.db.savePartnershipRequest?.(guildId, req);
    return req;
  }

  async rejectRequest(guild, requestId, reviewerId, reason = 'لم يستوفِ الشروط') {
    const req = await this.db.getPartnershipRequest?.(guild.id, requestId);
    if (!req) throw new Error('REQUEST_NOT_FOUND');

    req.status = 'rejected';
    req.reviewerId = reviewerId;
    req.reviewNote = reason;
    req.updatedAt = new Date().toISOString();

    await this.db.savePartnershipRequest?.(guild.id, req);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId: reviewerId,
      action: 'PARTNERSHIP_REJECT',
      target: requestId,
      before: null,
      after: { reason }
    });

    const user = await guild.client?.users?.fetch(req.applicantId).catch(() => null);
    if (user) {
      await user.send(`تم رفض طلب الشراكة لسيرفر **${req.partnerName}** — السبب: ${reason}`).catch(() => null);
    }

    return req;
  }

  async acceptRequest(guild, requestId, reviewerId, { durationDays = null, publishChannelId = null, note = null } = {}) {
    const config = await this.getConfig(guild.id);
    const req = await this.db.getPartnershipRequest?.(guild.id, requestId);
    if (!req) throw new Error('REQUEST_NOT_FOUND');

    const days = Number(durationDays ?? config.defaultDurationDays ?? 30);
    const now = Date.now();
    const expiresAt = new Date(now + days * 86400000).toISOString();

    req.status = 'accepted';
    req.reviewerId = reviewerId;
    if (note !== null) req.reviewNote = note;
    req.updatedAt = new Date().toISOString();
    await this.db.savePartnershipRequest?.(guild.id, req);

    const partnership = {
      id: `prt_${Date.now()}`,
      requestId: req.id,
      guildId: guild.id,
      partnerGuildId: req.partnerGuildId,
      partnerName: req.partnerName,
      category: req.category,
      inviteLink: req.inviteLink,
      description: req.description,
      applicantId: req.applicantId,
      approvedBy: reviewerId,
      status: 'active', // active | expired | renewed
      startedAt: new Date(now).toISOString(),
      expiresAt,
      renewalsCount: 0,
      expiryAlertSent: false,
      announcementMessageId: null
    };

    await this.db.savePartnership?.(guild.id, partnership);
    await this.publishPartnershipAnnouncement(guild, partnership, publishChannelId || config.publishChannelId);

    await this.management.recordAudit({
      guildId: guild.id,
      actorId: reviewerId,
      action: 'PARTNERSHIP_ACCEPT',
      target: partnership.id,
      before: null,
      after: { partnerName: partnership.partnerName, expiresAt }
    });

    const user = await guild.client?.users?.fetch(req.applicantId).catch(() => null);
    if (user) {
      await user.send(`🎉 تم قبول شراكة سيرفر **${req.partnerName}** لمدة ${days} يوم.`).catch(() => null);
    }

    return partnership;
  }

  async publishPartnershipAnnouncement(guild, partnership, channelId = null) {
    const config = await this.getConfig(guild.id);
    const targetId = channelId || config.publishChannelId;
    const ch = targetId
      ? guild.channels.cache.get(targetId) || await guild.channels.fetch(targetId).catch(() => null)
      : null;
    if (!ch?.isTextBased()) return null;

    const embed = new EmbedBuilder()
      .setColor(0x10b981)
      .setTitle(`🤝 شراكة جديدة: ${partnership.partnerName}`)
      .setDescription(partnership.description || 'سيرفر شريك معتمد.')
      .addFields(
        { name: 'الفئة', value: partnership.category || 'community', inline: true },
        { name: 'تنتهي', value: `<t:${Math.floor(new Date(partnership.expiresAt).getTime() / 1000)}:R>`, inline: true },
        { name: 'رابط الدعوة', value: partnership.inviteLink || 'غير متوفر', inline: false }
      )
      .setTimestamp();

    const msg = await ch.send({ embeds: [embed] }).catch(() => null);
    if (msg) {
      partnership.announcementMessageId = msg.id;
      await this.db.savePartnership?.(guild.id, partnership);
    }
    return msg;
  }

  // ==================== 4. التجديد، الانتهاء، والتنبيهات ====================
  async renewPartnership(guildId, partnershipId, actorId, extraDays = null) {
    const config = await this.getConfig(guildId);
    const prt = await this.db.getPartnership?.(guildId, partnershipId);
    if (!prt) throw new Error('PARTNERSHIP_NOT_FOUND');

    const days = Number(extraDays ?? config.defaultDurationDays ?? 30);
    const baseMs = Math.max(Date.now(), new Date(prt.expiresAt).getTime());
    prt.expiresAt = new Date(baseMs + days * 86400000).toISOString();
    prt.status = 'renewed';
    prt.renewalsCount = (prt.renewalsCount || 0) + 1;
    prt.expiryAlertSent = false;

    await this.db.savePartnership?.(guildId, prt);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'PARTNERSHIP_RENEW',
      target: partnershipId,
      before: null,
      after: { expiresAt: prt.expiresAt, renewalsCount: prt.renewalsCount }
    });
    return prt;
  }

  async runExpiryScheduler(client, now = Date.now()) {
    const list = await this.db.getAllPartnerships?.() || [];

    for (const prt of list) {
      if (prt.status === 'expired') continue;
      const guild = client.guilds.cache.get(prt.guildId);
      if (!guild) continue;

      const config = await this.getConfig(prt.guildId);
      const expMs = new Date(prt.expiresAt).getTime();
      const alertThresholdMs = (config.reminderBeforeDays || 3) * 86400000;

      if (expMs <= now) {
        prt.status = 'expired';
        await this.db.savePartnership?.(prt.guildId, prt);
        await this._notifyExpiry(guild, config, prt, true);
      } else if (!prt.expiryAlertSent && expMs - now <= alertThresholdMs) {
        prt.expiryAlertSent = true;
        await this.db.savePartnership?.(prt.guildId, prt);
        await this._notifyExpiry(guild, config, prt, false);
      }
    }
  }

  async _notifyExpiry(guild, config, partnership, isExpired) {
    const text = isExpired
      ? `⚠️ انتهت صلاحية الشراكة مع سيرفر **${partnership.partnerName}** (${partnership.id}).`
      : `⏰ تنبيه: شراكة سيرفر **${partnership.partnerName}** ستنتهي <t:${Math.floor(new Date(partnership.expiresAt).getTime() / 1000)}:R>.`;

    const chId = config.reviewChannelId || config.publishChannelId;
    const ch = chId ? guild.channels.cache.get(chId) : null;
    if (ch?.isTextBased()) {
      await ch.send(text).catch(() => null);
    }

    const user = await guild.client?.users?.fetch(partnership.applicantId).catch(() => null);
    if (user) await user.send(text).catch(() => null);
  }

  // ==================== 5. السجل والإحصائيات ====================
  async getPartnersHistory(guildId, status = null) {
    const list = await this.db.getGuildPartnerships?.(guildId) || [];
    return status ? list.filter((p) => p.status === status) : list;
  }

  async getStats(guildId) {
    const partnerships = await this.db.getGuildPartnerships?.(guildId) || [];
    const requests = await this.db.getGuildPartnershipRequests?.(guildId) || [];

    const active = partnerships.filter((p) => p.status === 'active' || p.status === 'renewed').length;
    const expired = partnerships.filter((p) => p.status === 'expired').length;
    const pendingRequests = requests.filter((r) => r.status === 'pending' || r.status === 'review').length;
    const totalRenewals = partnerships.reduce((sum, p) => sum + (p.renewalsCount || 0), 0);

    return {
      totalPartnerships: partnerships.length,
      active,
      expired,
      pendingRequests,
      totalRenewals
    };
  }
}

module.exports = { PartnershipSystem, DEFAULT_PARTNERSHIP_CONFIG };
