const DEFAULT_APPLICATIONS_CONFIG = {
  enabled: true,
  reviewChannelId: null,
  types: {
    staff: { label: 'Staff', open: true, closesAt: null, minAgeDays: 14, minExperienceMonths: 0, questions: [] },
    moderator: { label: 'Moderator', open: true, closesAt: null, minAgeDays: 30, minExperienceMonths: 1, questions: [] },
    support: { label: 'Support', open: true, closesAt: null, minAgeDays: 7, minExperienceMonths: 0, questions: [] },
    event_host: { label: 'Event Host', open: true, closesAt: null, minAgeDays: 14, minExperienceMonths: 0, questions: [] },
    partnership: { label: 'Partnership', open: true, closesAt: null, minAgeDays: 30, minExperienceMonths: 0, questions: [] }
  }
};

class ApplicationsSystem {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
  }

  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.applications || {};
    return {
      ...structuredClone(DEFAULT_APPLICATIONS_CONFIG),
      ...saved,
      types: { ...DEFAULT_APPLICATIONS_CONFIG.types, ...(saved.types || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.applications = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  async setApplicationWindow(guildId, typeKey, { open, closesAt = null }, actorId) {
    const config = await this.getConfig(guildId);
    const typeCfg = config.types[typeKey];
    if (!typeCfg) throw new Error('UNKNOWN_APPLICATION_TYPE');

    typeCfg.open = Boolean(open);
    typeCfg.closesAt = closesAt ? new Date(closesAt).toISOString() : null;
    await this.saveConfig(guildId, config);

    await this.management.recordAudit({
      guildId,
      actorId,
      action: open ? 'APP_REOPEN' : 'APP_CLOSE',
      target: typeKey,
      before: null,
      after: { open: typeCfg.open, closesAt: typeCfg.closesAt }
    });
    return typeCfg;
  }

  checkRequirements(typeCfg, member, experienceMonths = 0) {
    const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
    if (typeCfg.minAgeDays && ageDays < typeCfg.minAgeDays) {
      return { ok: false, reason: 'ACCOUNT_TOO_NEW', requiredDays: typeCfg.minAgeDays };
    }
    if (typeCfg.minExperienceMonths && experienceMonths < typeCfg.minExperienceMonths) {
      return { ok: false, reason: 'INSUFFICIENT_EXPERIENCE', requiredMonths: typeCfg.minExperienceMonths };
    }
    return { ok: true };
  }

  async submitApplication(guild, member, typeKey, { answers = [], experienceMonths = 0, customForm = null }) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return { ok: false, reason: 'DISABLED' };

    const typeCfg = customForm || config.types[typeKey];
    if (!typeCfg) return { ok: false, reason: 'UNKNOWN_TYPE' };
    if (!typeCfg.open) return { ok: false, reason: 'CLOSED' };
    if (typeCfg.closesAt && Date.now() > new Date(typeCfg.closesAt).getTime()) {
      return { ok: false, reason: 'EXPIRED' };
    }

    const reqCheck = this.checkRequirements(typeCfg, member, experienceMonths);
    if (!reqCheck.ok) return { ok: false, ...reqCheck };

    const app = {
      id: `app_${Date.now()}`,
      guildId: guild.id,
      applicantId: member.id,
      type: typeKey,
      answers, // [{ question, answer, kind: 'text' | 'choice' }]
      status: 'pending', // pending | review | accepted | rejected
      reviewerId: null,
      notes: [], // [{ authorId, note, at }]
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    await this.db.saveApplication?.(guild.id, app);
    if (this.logging) {
      await this.logging.logApplication(guild, {
        userId: member.id,
        details: `تقديم جديد (${typeKey}) — ID: \`${app.id}\``
      }).catch(() => null);
    }

    return { ok: true, application: app };
  }

  async assignReviewer(guildId, appId, reviewerId, actorId) {
    const app = await this.db.getApplication?.(guildId, appId);
    if (!app) throw new Error('APPLICATION_NOT_FOUND');

    const prev = app.reviewerId;
    app.reviewerId = reviewerId;
    app.status = 'review';
    app.updatedAt = new Date().toISOString();

    await this.db.saveApplication?.(guildId, app);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: prev ? 'APP_TRANSFER' : 'APP_ASSIGN',
      target: appId,
      before: prev,
      after: reviewerId
    });
    return app;
  }

  async addNote(guildId, appId, authorId, note) {
    const app = await this.db.getApplication?.(guildId, appId);
    if (!app) throw new Error('APPLICATION_NOT_FOUND');
    app.notes.push({ authorId, note, at: new Date().toISOString() });
    app.updatedAt = new Date().toISOString();
    await this.db.saveApplication?.(guildId, app);
    return app.notes;
  }

  async decideApplication(guild, appId, { status, reason = '', actorId = 'system' }) {
    const app = await this.db.getApplication?.(guild.id, appId);
    if (!app) throw new Error('APPLICATION_NOT_FOUND');

    app.status = status; // 'accepted' | 'rejected' | 'review'
    app.decisionReason = reason;
    app.updatedAt = new Date().toISOString();
    await this.db.saveApplication?.(guild.id, app);

    const user = await guild.client?.users?.fetch(app.applicantId).catch(() => null);
    if (user && (status === 'accepted' || status === 'rejected')) {
      const msg = status === 'accepted'
        ? `🎉 تم قبول طلبك للتقديم (**${app.type}**).`
        : `تم رفض طلبك للتقديم (**${app.type}**)${reason ? ` — السبب: ${reason}` : ''}.`;
      await user.send(msg).catch(() => null);
    }

    return app;
  }

  async getApplicantsHistory(guildId, filterStatus = null) {
    const list = await this.db.getGuildApplications?.(guildId) || [];
    return filterStatus ? list.filter((a) => a.status === filterStatus) : list;
  }

  async getStats(guildId) {
    const list = await this.db.getGuildApplications?.(guildId) || [];
    const accepted = list.filter((a) => a.status === 'accepted').length;
    const rejected = list.filter((a) => a.status === 'rejected').length;
    const pending = list.filter((a) => a.status === 'pending' || a.status === 'review').length;
    const decided = accepted + rejected;
    return {
      total: list.length,
      accepted,
      rejected,
      pending,
      acceptanceRate: decided ? Number(((accepted / decided) * 100).toFixed(1)) : 0
    };
  }
}

module.exports = { ApplicationsSystem, DEFAULT_APPLICATIONS_CONFIG };
