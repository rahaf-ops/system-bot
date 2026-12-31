const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_STAFF_CONFIG = {
  enabled: true,
  highAdminRoleIds: [], // رتب الإدارة العليا
  staffRoleIds: [],     // رتب الطاقم
  logChannelId: null,
  inactivityThresholdHours: 72, // تنبيه عدم النشاط بعد 72 ساعة
  promotionRules: [
    // { fromRoleId, toRoleId, minAttendanceMinutes, minCompletedTasks, minScore, maxWarnings }
  ],
  ranksOrder: [] // ترتيب الرتب من الأقل للأعلى
};

class StaffManagementSystem {
  constructor(dbAdapter, managementSystem, rolesSystem = null, applicationsSystem = null, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.roles = rolesSystem;
    this.applications = applicationsSystem;
    this.logging = loggingSystem;
  }

  // ==================== 1. الإعدادات والصلاحيات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.staffManagement || {};
    return {
      ...structuredClone(DEFAULT_STAFF_CONFIG),
      ...saved,
      highAdminRoleIds: saved.highAdminRoleIds || [],
      staffRoleIds: saved.staffRoleIds || [],
      promotionRules: saved.promotionRules || [],
      ranksOrder: saved.ranksOrder || []
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.staffManagement = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  isHighAdmin(config, member) {
    if (!member) return false;
    if (member.permissions?.has('Administrator')) return true;
    return (config.highAdminRoleIds || []).some((id) => member.roles?.cache?.has(id));
  }

  async getStaffRecord(guildId, userId) {
    const saved = await this.db.getStaffMember?.(guildId, userId);
    return {
      userId,
      roleId: saved?.roleId || null,
      responsibilities: saved?.responsibilities || [],
      status: saved?.status || 'off_duty', // on_duty | off_duty | on_leave
      currentShiftStart: saved?.currentShiftStart || null,
      lastActiveAt: saved?.lastActiveAt || null,
      totalMinutes: saved?.totalMinutes ?? 0,
      weeklyMinutes: saved?.weeklyMinutes ?? 0,
      shiftsCount: saved?.shiftsCount ?? 0,
      warnings: saved?.warnings || [],     // [{ id, reason, actorId, at }]
      notes: saved?.notes || [],           // [{ id, note, actorId, at }]
      tasks: saved?.tasks || [],           // [{ id, title, description, status: 'pending'|'done', assignedBy, assignedAt, completedAt }]
      reviews: saved?.reviews || [],       // [{ id, score, comment, reviewerId, at }]
      promotions: saved?.promotions || [], // [{ fromRoleId, toRoleId, actorId, reason, at }]
      demotions: saved?.demotions || [],   // [{ fromRoleId, toRoleId, actorId, reason, at }]
      joinedStaffAt: saved?.joinedStaffAt || new Date().toISOString()
    };
  }

  // ==================== 2. قائمة الموظفين والملف الشخصي ====================
  async getStaffList(guildId) {
    return (await this.db.getAllStaffMembers?.(guildId)) || [];
  }

  async getStaffProfile(guildId, userId) {
    const record = await this.getStaffRecord(guildId, userId);
    const completedTasks = record.tasks.filter((t) => t.status === 'done').length;
    const avgScore = record.reviews.length
      ? Number((record.reviews.reduce((s, r) => s + Number(r.score || 0), 0) / record.reviews.length).toFixed(1))
      : 0;

    return {
      ...record,
      metrics: {
        completedTasks,
        pendingTasks: record.tasks.length - completedTasks,
        warningsCount: record.warnings.length,
        avgScore
      }
    };
  }

  async setResponsibilities(guildId, userId, responsibilities = [], actorId) {
    const record = await this.getStaffRecord(guildId, userId);
    const before = record.responsibilities;
    record.responsibilities = responsibilities.map(String);
    await this.db.saveStaffMember?.(guildId, userId, record);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'STAFF_RESPONSIBILITIES_SET',
      target: userId,
      before,
      after: record.responsibilities
    });
    return record;
  }

  // ==================== 3. تسجيل الدخول/الخروج من الدوام والحضور ====================
  async clockIn(guildId, userId) {
    const record = await this.getStaffRecord(guildId, userId);
    if (record.status === 'on_duty') return { ok: false, reason: 'ALREADY_ON_DUTY' };
    if (record.status === 'on_leave') return { ok: false, reason: 'ON_LEAVE' };

    const now = new Date().toISOString();
    record.status = 'on_duty';
    record.currentShiftStart = now;
    record.lastActiveAt = now;
    await this.db.saveStaffMember?.(guildId, userId, record);
    return { ok: true, startedAt: now };
  }

  async clockOut(guildId, userId) {
    const record = await this.getStaffRecord(guildId, userId);
    if (record.status !== 'on_duty' || !record.currentShiftStart) {
      return { ok: false, reason: 'NOT_ON_DUTY' };
    }

    const startMs = new Date(record.currentShiftStart).getTime();
    const endMs = Date.now();
    const minutes = Math.max(1, Math.round((endMs - startMs) / 60000));

    record.status = 'off_duty';
    record.currentShiftStart = null;
    record.lastActiveAt = new Date(endMs).toISOString();
    record.totalMinutes += minutes;
    record.weeklyMinutes += minutes;
    record.shiftsCount += 1;

    await this.db.saveStaffMember?.(guildId, userId, record);
    await this.db.recordStaffAttendance?.(guildId, {
      userId,
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(endMs).toISOString(),
      minutes
    });

    return { ok: true, minutes, totalMinutes: record.totalMinutes };
  }

  async touchActivity(guildId, userId) {
    const record = await this.getStaffRecord(guildId, userId);
    record.lastActiveAt = new Date().toISOString();
    await this.db.saveStaffMember?.(guildId, userId, record);
  }

  async checkInactiveStaff(guild, now = Date.now()) {
    const config = await this.getConfig(guild.id);
    const list = await this.getStaffList(guild.id);
    const thresholdMs = (config.inactivityThresholdHours || 72) * 3600000;

    const inactive = [];
    for (const staff of list) {
      if (staff.status === 'on_leave') continue;
      const lastMs = staff.lastActiveAt ? new Date(staff.lastActiveAt).getTime() : 0;
      if (!lastMs || now - lastMs >= thresholdMs) {
        inactive.push({
          userId: staff.userId,
          lastActiveAt: staff.lastActiveAt,
          hoursInactive: lastMs ? Math.floor((now - lastMs) / 3600000) : null
        });
      }
    }

    if (inactive.length && config.logChannelId) {
      const ch = guild.channels.cache.get(config.logChannelId);
      if (ch?.isTextBased()) {
        const lines = inactive.map((i) => `• <@${i.userId}> — غير نشط منذ ${i.hoursInactive ?? 'مدة طويلة'} ساعة`);
        await ch.send(`⚠️ **تنبيه عدم نشاط الموظفين:**\n${lines.join('\n')}`).catch(() => null);
      }
    }

    return inactive;
  }

  // ==================== 4. طلبات الإجازة ====================
  async requestLeave(guildId, userId, { reason, fromDate, toDate }) {
    const leave = {
      id: `lve_${Date.now()}`,
      guildId,
      userId,
      reason,
      fromDate: new Date(fromDate).toISOString(),
      toDate: new Date(toDate).toISOString(),
      status: 'pending', // pending | approved | rejected
      reviewerId: null,
      reviewNote: null,
      createdAt: new Date().toISOString()
    };
    await this.db.saveStaffLeaveRequest?.(guildId, leave);
    return leave;
  }

  async decideLeaveRequest(guild, leaveId, { status, reviewerId, note = '' }) {
    const leave = await this.db.getStaffLeaveRequest?.(guild.id, leaveId);
    if (!leave) throw new Error('LEAVE_NOT_FOUND');

    leave.status = status; // 'approved' | 'rejected'
    leave.reviewerId = reviewerId;
    leave.reviewNote = note;
    await this.db.saveStaffLeaveRequest?.(guild.id, leave);

    if (status === 'approved') {
      const staff = await this.getStaffRecord(guild.id, leave.userId);
      staff.status = 'on_leave';
      await this.db.saveStaffMember?.(guild.id, leave.userId, staff);
    }

    await this.management.recordAudit({
      guildId: guild.id,
      actorId: reviewerId,
      action: `STAFF_LEAVE_${status.toUpperCase()}`,
      target: leave.userId,
      before: null,
      after: { leaveId, note }
    });

    const user = await guild.client?.users?.fetch(leave.userId).catch(() => null);
    if (user) {
      await user.send(`تم ${status === 'approved' ? 'قبول' : 'رفض'} طلب إجازتك${note ? ` — ملاحظة: ${note}` : ''}.`).catch(() => null);
    }

    return leave;
  }

  // ==================== 5. التحذيرات، الملاحظات، المهام، والتقييم ====================
  async addWarning(guildId, userId, reason, actorId) {
    const record = await this.getStaffRecord(guildId, userId);
    const entry = { id: `swarn_${Date.now()}`, reason, actorId, at: new Date().toISOString() };
    record.warnings.push(entry);
    await this.db.saveStaffMember?.(guildId, userId, record);
    await this.management.recordAudit({ guildId, actorId, action: 'STAFF_WARN', target: userId, before: null, after: entry });
    return entry;
  }

  async addNote(guildId, userId, note, actorId) {
    const record = await this.getStaffRecord(guildId, userId);
    const entry = { id: `snote_${Date.now()}`, note, actorId, at: new Date().toISOString() };
    record.notes.push(entry);
    await this.db.saveStaffMember?.(guildId, userId, record);
    return entry;
  }

  async assignTask(guildId, userId, { title, description = '' }, assignedBy) {
    const record = await this.getStaffRecord(guildId, userId);
    const task = {
      id: `stask_${Date.now()}`,
      title,
      description,
      status: 'pending',
      assignedBy,
      assignedAt: new Date().toISOString(),
      completedAt: null
    };
    record.tasks.push(task);
    await this.db.saveStaffMember?.(guildId, userId, record);
    return task;
  }

  async completeTask(guildId, userId, taskId) {
    const record = await this.getStaffRecord(guildId, userId);
    const task = record.tasks.find((t) => t.id === taskId);
    if (!task) throw new Error('TASK_NOT_FOUND');
    task.status = 'done';
    task.completedAt = new Date().toISOString();
    await this.db.saveStaffMember?.(guildId, userId, record);
    return task;
  }

  async evaluateStaff(guildId, userId, { score, comment = '' }, reviewerId) {
    const record = await this.getStaffRecord(guildId, userId);
    const review = {
      id: `srev_${Date.now()}`,
      score: Math.max(1, Math.min(10, Number(score))),
      comment,
      reviewerId,
      at: new Date().toISOString()
    };
    record.reviews.push(review);
    await this.db.saveStaffMember?.(guildId, userId, record);
    return review;
  }

  // ==================== 6. الترقيات، الترشيح، وسحب الرتب ====================
  async nominateForPromotion(guildId, userId, targetRoleId, nominatedBy, reason = '') {
    const nomination = {
      id: `snom_${Date.now()}`,
      guildId,
      userId,
      targetRoleId,
      nominatedBy,
      reason,
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    await this.db.savePromotionNomination?.(guildId, nomination);
    return nomination;
  }

  async promoteStaff(guild, userId, toRoleId, actorId, reason = 'Promotion') {
    const record = await this.getStaffRecord(guild.id, userId);
    const fromRoleId = record.roleId;
    record.roleId = toRoleId;
    record.promotions.push({ fromRoleId, toRoleId, actorId, reason, at: new Date().toISOString() });
    await this.db.saveStaffMember?.(guild.id, userId, record);

    if (this.roles) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) {
        if (fromRoleId) await this.roles.revokeRole(member, fromRoleId, { actorId, reason }).catch(() => null);
        await this.roles.grantRole(member, toRoleId, { actorId, reason }).catch(() => null);
      }
    }

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'STAFF_PROMOTE',
      target: userId,
      before: fromRoleId,
      after: toRoleId
    });
    return record;
  }

  async demoteStaff(guild, userId, toRoleId, actorId, reason = 'Demotion / Role Revoked') {
    const record = await this.getStaffRecord(guild.id, userId);
    const fromRoleId = record.roleId;
    record.roleId = toRoleId || null;
    record.demotions.push({ fromRoleId, toRoleId: toRoleId || null, actorId, reason, at: new Date().toISOString() });
    await this.db.saveStaffMember?.(guild.id, userId, record);

    if (this.roles) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) {
        if (fromRoleId) await this.roles.revokeRole(member, fromRoleId, { actorId, reason }).catch(() => null);
        if (toRoleId) await this.roles.grantRole(member, toRoleId, { actorId, reason }).catch(() => null);
      }
    }

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'STAFF_DEMOTE',
      target: userId,
      before: fromRoleId,
      after: toRoleId || null
    });
    return record;
  }

  async runAutoPromotions(guild) {
    const config = await this.getConfig(guild.id);
    const list = await this.getStaffList(guild.id);
    const promoted = [];

    for (const staff of list) {
      const profile = await this.getStaffProfile(guild.id, staff.userId);
      const rule = (config.promotionRules || []).find((r) => r.fromRoleId === staff.roleId);
      if (!rule) continue;

      const ok =
        staff.totalMinutes >= (rule.minAttendanceMinutes || 0) &&
        profile.metrics.completedTasks >= (rule.minCompletedTasks || 0) &&
        profile.metrics.avgScore >= (rule.minScore || 0) &&
        profile.metrics.warningsCount <= (rule.maxWarnings ?? 99);

      if (ok) {
        await this.promoteStaff(guild, staff.userId, rule.toRoleId, 'system', 'Auto promotion');
        promoted.push({ userId: staff.userId, toRoleId: rule.toRoleId });
      }
    }
    return promoted;
  }

  // ==================== 7. التقارير الأسبوعية، Staff Applications، ولوحة الإدارة العليا ====================
  async generateWeeklyReport(guildId, resetWeekly = false) {
    const list = await this.getStaffList(guildId);
    const rows = [];

    for (const staff of list) {
      const profile = await this.getStaffProfile(guildId, staff.userId);
      rows.push({
        userId: staff.userId,
        weeklyMinutes: staff.weeklyMinutes || 0,
        completedTasks: profile.metrics.completedTasks,
        warningsCount: profile.metrics.warningsCount,
        avgScore: profile.metrics.avgScore
      });

      if (resetWeekly) {
        staff.weeklyMinutes = 0;
        await this.db.saveStaffMember?.(guildId, staff.userId, staff);
      }
    }

    return {
      guildId,
      generatedAt: new Date().toISOString(),
      staffCount: rows.length,
      rows: rows.sort((a, b) => b.weeklyMinutes - a.weeklyMinutes)
    };
  }

  async submitStaffApplication(guild, member, payload) {
    if (!this.applications) throw new Error('APPLICATIONS_SYSTEM_NOT_CONNECTED');
    return this.applications.submitApplication(guild, member, 'staff', payload);
  }

  buildHighAdminPanel(guildId) {
    const embed = new EmbedBuilder()
      .setColor(0x0f172a)
      .setTitle('🛡️ لوحة تحكم الإدارة العليا (Staff Management)')
      .setDescription('إدارة الدوام، الإجازات، الترقيات، التقييم، والتقارير الأسبوعية للطاقم.');

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`staff_list:${guildId}`).setLabel('قائمة الطاقم').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`staff_leaves:${guildId}`).setLabel('طلبات الإجازة').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`staff_report:${guildId}`).setLabel('التقرير الأسبوعي').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`staff_inactive:${guildId}`).setLabel('غير النشطين').setStyle(ButtonStyle.Danger)
    );

    return { embeds: [embed], components: [row] };
  }
}

module.exports = { StaffManagementSystem, DEFAULT_STAFF_CONFIG };
