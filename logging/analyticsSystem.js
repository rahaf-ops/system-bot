const { EmbedBuilder } = require('discord.js');

const DEFAULT_ANALYTICS_CONFIG = {
  enabled: true,
  reportChannelId: null,
  autoReports: {
    daily: false,
    weekly: true,
    monthly: false
  },
  chartStyle: {
    theme: 'dark', // 'dark' | 'emerald'
    accentColor: '#10b981',
    width: 900,
    height: 360
  },
  retentionDays: 90
};

class AnalyticsSystem {
  constructor(dbAdapter, managementSystem, deps = {}) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.deps = deps; // { leveling, invites, suggestions, moderation, staff, tickets, events }
  }

  // ==================== 1. الإعدادات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.analytics || {};
    return {
      ...structuredClone(DEFAULT_ANALYTICS_CONFIG),
      ...saved,
      autoReports: { ...DEFAULT_ANALYTICS_CONFIG.autoReports, ...(saved.autoReports || {}) },
      chartStyle: { ...DEFAULT_ANALYTICS_CONFIG.chartStyle, ...(saved.chartStyle || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.analytics = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  _dateKey(ts = Date.now()) {
    return new Date(ts).toISOString().slice(0, 10); // YYYY-MM-DD
  }

  // ==================== 2. تسجيل الأحداث والنشاط ====================
  async recordMessage(message) {
    if (!message.guild || message.author?.bot) return;
    const guildId = message.guild.id;
    const day = this._dateKey();

    await this.db.incrementAnalyticsCounter?.(guildId, day, {
      messages: 1,
      [`channels.${message.channel.id}`]: 1,
      [`users.${message.author.id}`]: 1
    });
  }

  async recordMembershipChange(guildId, type, userId) {
    // type: 'join' | 'leave'
    const day = this._dateKey();
    await this.db.incrementAnalyticsCounter?.(guildId, day, {
      joins: type === 'join' ? 1 : 0,
      leaves: type === 'leave' ? 1 : 0
    });
  }

  async recordVoiceActivity(guildId, userId, minutes = 1) {
    const day = this._dateKey();
    await this.db.incrementAnalyticsCounter?.(guildId, day, {
      voiceMinutes: Number(minutes || 0),
      [`voiceUsers.${userId}`]: Number(minutes || 0)
    });
  }

  async recordModuleEvent(guildId, moduleKey, delta = 1) {
    // moduleKey: 'tickets' | 'events' | 'invites' | 'suggestions' | 'punishments'
    const day = this._dateKey();
    await this.db.incrementAnalyticsCounter?.(guildId, day, {
      [`modules.${moduleKey}`]: Number(delta || 1)
    });
  }

  // ==================== 3. تجميع الإحصائيات والـ Snapshot ====================
  async _sumBuckets(guildId, daysCount) {
    const buckets = (await this.db.getAnalyticsBuckets?.(guildId, daysCount)) || [];
    const total = {
      messages: 0,
      joins: 0,
      leaves: 0,
      voiceMinutes: 0,
      channels: {},
      users: {},
      modules: {
        tickets: 0,
        events: 0,
        invites: 0,
        suggestions: 0,
        punishments: 0
      }
    };

    for (const b of buckets) {
      total.messages += b.messages || 0;
      total.joins += b.joins || 0;
      total.leaves += b.leaves || 0;
      total.voiceMinutes += b.voiceMinutes || 0;

      for (const [chId, cnt] of Object.entries(b.channels || {})) {
        total.channels[chId] = (total.channels[chId] || 0) + cnt;
      }
      for (const [uId, cnt] of Object.entries(b.users || {})) {
        total.users[uId] = (total.users[uId] || 0) + cnt;
      }
      for (const [mKey, cnt] of Object.entries(b.modules || {})) {
        total.modules[mKey] = (total.modules[mKey] || 0) + cnt;
      }
    }

    return { total, buckets };
  }

  async getSnapshot(guild, { period = 'weekly' } = {}) {
    const guildId = guild.id;
    const daysMap = { daily: 1, weekly: 7, monthly: 30 };
    const days = daysMap[period] || 7;

    const currentMembers = guild.memberCount ?? guild.members?.cache?.size ?? 0;
    const { total: daily } = await this._sumBuckets(guildId, 1);
    const { total: weekly } = await this._sumBuckets(guildId, 7);
    const { total: monthly, buckets } = await this._sumBuckets(guildId, 30);
    const activePeriod = period === 'daily' ? daily : period === 'monthly' ? monthly : weekly;

    const netGrowth = activePeriod.joins - activePeriod.leaves;
    const growthRatePercent = currentMembers
      ? Number(((netGrowth / currentMembers) * 100).toFixed(2))
      : 0;

    const topChannels = Object.entries(activePeriod.channels)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([channelId, messages]) => ({ channelId, messages }));

    const topMembers = this.deps.leveling
      ? await this.deps.leveling.getLeaderboard(guildId, period === 'daily' ? 'all' : period, 5).catch(() => [])
      : Object.entries(activePeriod.users)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([userId, score], i) => ({ rank: i + 1, userId, score }));

    const staffList = this.deps.staff ? await this.deps.staff.getStaffList(guildId).catch(() => []) : [];
    const topStaff = [...staffList]
      .sort((a, b) => (b.weeklyMinutes || 0) - (a.weeklyMinutes || 0))
      .slice(0, 5)
      .map((s, i) => ({ rank: i + 1, userId: s.userId, minutes: s.weeklyMinutes || 0 }));

    // دمج بيانات الأنظمة الفرعية إذا كانت متوفرة
    const invitesStats = this.deps.invites
      ? await this.deps.invites.getTrackingStatistics(guildId).catch(() => null)
      : null;
    const suggestionsList = this.deps.suggestions
      ? await this.deps.suggestions.getHistory(guildId, 500).catch(() => null)
      : null;
    const ticketsStats = this.db.getTicketsStats
      ? await this.db.getTicketsStats(guildId).catch(() => null)
      : null;
    const eventsStats = this.db.getEventsStats
      ? await this.db.getEventsStats(guildId).catch(() => null)
      : null;
    const moderationStats = this.db.getModerationStats
      ? await this.db.getModerationStats(guildId).catch(() => null)
      : null;

    return {
      guildId,
      period,
      generatedAt: new Date().toISOString(),
      members: {
        current: currentMembers,
        newJoins: activePeriod.joins,
        leaves: activePeriod.leaves,
        netGrowth,
        growthRatePercent
      },
      messages: {
        daily: daily.messages,
        weekly: weekly.messages,
        monthly: monthly.messages
      },
      voice: {
        minutes: activePeriod.voiceMinutes
      },
      topChannels,
      topMembers,
      topStaff,
      modules: {
        tickets: ticketsStats ?? { total: activePeriod.modules.tickets },
        events: eventsStats ?? { total: activePeriod.modules.events },
        invites: invitesStats ?? { total: activePeriod.modules.invites },
        suggestions: suggestionsList ? { total: suggestionsList.length } : { total: activePeriod.modules.suggestions },
        punishments: moderationStats ?? { total: activePeriod.modules.punishments }
      },
      series: buckets.map((b) => ({
        date: b.date,
        messages: b.messages || 0,
        joins: b.joins || 0,
        leaves: b.leaves || 0,
        voiceMinutes: b.voiceMinutes || 0
      }))
    };
  }

  // ==================== 4. مقارنة الفترات والرسوم البيانية ====================
  async comparePeriods(guild, periodA = 'weekly', periodB = 'monthly') {
    const a = await this.getSnapshot(guild, { period: periodA });
    const b = await this.getSnapshot(guild, { period: periodB });

    const delta = (x, y) => ({
      a: x,
      b: y,
      diff: x - y,
      percent: y ? Number((((x - y) / y) * 100).toFixed(1)) : 0
    });

    return {
      periodA,
      periodB,
      joins: delta(a.members.newJoins, b.members.newJoins),
      leaves: delta(a.members.leaves, b.members.leaves),
      messages: delta(a.messages[periodA] ?? a.messages.weekly, b.messages[periodB] ?? b.messages.monthly),
      voiceMinutes: delta(a.voice.minutes, b.voice.minutes)
    };
  }

  async buildReportPayload(guild, { period = 'weekly', chartRenderer = null } = {}) {
    const config = await this.getConfig(guild.id);
    const snap = await this.getSnapshot(guild, { period });

    const titleMap = {
      daily: '📊 التقرير اليومي للإحصائيات',
      weekly: '📈 التقرير الأسبوعي للإحصائيات',
      monthly: '📉 التقرير الشهري للإحصائيات'
    };

    const embed = new EmbedBuilder()
      .setColor(config.chartStyle.accentColor || '#10b981')
      .setTitle(titleMap[period] || '📊 تقرير الإحصائيات')
      .addFields(
        {
          name: 'الأعضاء',
          value: `الحالي: **${snap.members.current}** | جدد: **+${snap.members.newJoins}** | مغادرون: **-${snap.members.leaves}** | النمو: **${snap.members.growthRatePercent}%**`,
          inline: false
        },
        {
          name: 'الرسائل',
          value: `يومي: **${snap.messages.daily}** | أسبوعي: **${snap.messages.weekly}** | شهري: **${snap.messages.monthly}**`,
          inline: false
        },
        { name: 'نشاط الفويس', value: `${snap.voice.minutes} دقيقة`, inline: true },
        { name: 'التذاكر', value: String(snap.modules.tickets?.total ?? 0), inline: true },
        { name: 'الفعاليات', value: String(snap.modules.events?.total ?? 0), inline: true },
        { name: 'الدعوات', value: String(snap.modules.invites?.total ?? 0), inline: true },
        { name: 'الاقتراحات', value: String(snap.modules.suggestions?.total ?? 0), inline: true },
        { name: 'العقوبات', value: String(snap.modules.punishments?.total ?? 0), inline: true },
        {
          name: 'أكثر الرومات نشاطاً',
          value: snap.topChannels.length
            ? snap.topChannels.map((c, i) => `${i + 1}. <#${c.channelId}> (${c.messages})`).join('\n')
            : 'لا توجد بيانات',
          inline: true
        },
        {
          name: 'أكثر الموظفين نشاطاً',
          value: snap.topStaff.length
            ? snap.topStaff.map((s, i) => `${i + 1}. <@${s.userId}> (${s.minutes}m)`).join('\n')
            : 'لا توجد بيانات',
          inline: true
        }
      )
      .setTimestamp();

    const files = [];
    if (typeof chartRenderer === 'function') {
      const buf = await chartRenderer({ guild, snapshot: snap, style: config.chartStyle });
      if (buf) {
        files.push({ attachment: buf, name: `analytics-${period}.png` });
        embed.setImage(`attachment://analytics-${period}.png`);
      }
    }

    return { snapshot: snap, embed, files };
  }

  // ==================== 5. الإرسال التلقائي للإدارة ====================
  async sendAutomatedReport(guild, period = 'weekly', chartRenderer = null) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled || !config.reportChannelId) return null;

    const ch =
      guild.channels.cache.get(config.reportChannelId) ||
      await guild.channels.fetch(config.reportChannelId).catch(() => null);
    if (!ch?.isTextBased()) return null;

    const payload = await this.buildReportPayload(guild, { period, chartRenderer });
    return ch.send({ embeds: [payload.embed], files: payload.files }).catch(() => null);
  }

  async runReportScheduler(client, now = Date.now(), chartRenderer = null) {
    const date = new Date(now);
    const isNewDay = date.getUTCHours() === 0 && date.getUTCMinutes() < 15;
    const isNewWeek = isNewDay && date.getUTCDay() === 0;
    const isNewMonth = isNewDay && date.getUTCDate() === 1;

    for (const guild of client.guilds.cache.values()) {
      const config = await this.getConfig(guild.id).catch(() => null);
      if (!config?.enabled) continue;

      if (isNewDay && config.autoReports.daily) {
        await this.sendAutomatedReport(guild, 'daily', chartRenderer).catch(() => null);
      }
      if (isNewWeek && config.autoReports.weekly) {
        await this.sendAutomatedReport(guild, 'weekly', chartRenderer).catch(() => null);
      }
      if (isNewMonth && config.autoReports.monthly) {
        await this.sendAutomatedReport(guild, 'monthly', chartRenderer).catch(() => null);
      }
    }
  }
}

module.exports = { AnalyticsSystem, DEFAULT_ANALYTICS_CONFIG };
