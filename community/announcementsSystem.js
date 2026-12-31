const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_ANNOUNCEMENTS_CONFIG = {
  enabled: true,
  defaultChannelIds: [],
  templates: {
    event: { title: '🎉 إعلان فعالية', color: 0x6366f1, body: '{message}' },
    update: { title: '🚀 إعلان تحديث', color: 0x0ea5e9, body: '{message}' },
    role: { title: '🎖️ إعلان مهم', color: 0xf59e0b, body: '{message}' }
  }
};

class AnnouncementsSystem {
  constructor(dbAdapter, managementSystem) {
    this.db = dbAdapter;
    this.management = managementSystem;
  }

  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.announcements || {};
    return {
      ...structuredClone(DEFAULT_ANNOUNCEMENTS_CONFIG),
      ...saved,
      templates: { ...DEFAULT_ANNOUNCEMENTS_CONFIG.templates, ...(saved.templates || {}) }
    };
  }

  buildPayload({ title, message, color = 0x3b82f6, roleIds = [], buttons = [], vars = {} }) {
    const replaceVars = (str = '') => {
      let out = str;
      for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
      return out;
    };

    const embed = new EmbedBuilder()
      .setColor(color)
      .setTitle(replaceVars(title))
      .setDescription(replaceVars(message))
      .setTimestamp();

    const mentions = (roleIds || []).map((id) => `<@&${id}>`).join(' ');
    const components = [];

    if (buttons.length) {
      const row = new ActionRowBuilder();
      for (const btn of buttons.slice(0, 5)) {
        const b = new ButtonBuilder().setLabel(btn.label);
        if (btn.url) b.setStyle(ButtonStyle.Link).setURL(btn.url);
        else b.setCustomId(btn.customId || `ann_btn:${Date.now()}`).setStyle(btn.style || ButtonStyle.Primary);
        row.addComponents(b);
      }
      components.push(row);
    }

    return { content: mentions || null, embeds: [embed], components };
  }

  async publishNow(guild, { channelIds = [], templateKey = null, title, message, color, roleIds = [], buttons = [], vars = {} }) {
    const config = await this.getConfig(guild.id);
    const targets = channelIds.length ? channelIds : config.defaultChannelIds;
    const tpl = templateKey ? config.templates?.[templateKey] : null;

    const payload = this.buildPayload({
      title: title || tpl?.title || 'إعلان',
      message: message || tpl?.body || '',
      color: color ?? tpl?.color ?? 0x3b82f6,
      roleIds,
      buttons,
      vars: { message: message || '', ...vars }
    });

    const sentMessageIds = [];
    for (const channelId of targets) {
      const ch = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
      if (!ch?.isTextBased()) continue;
      const sent = await ch.send(payload).catch(() => null);
      if (sent) sentMessageIds.push({ channelId, messageId: sent.id });
    }

    return sentMessageIds;
  }

  async scheduleAnnouncement(guildId, {
    channelIds = [],
    templateKey = null,
    title,
    message,
    color,
    roleIds = [],
    buttons = [],
    runAt,
    repeatIntervalMs = null, // مثلاً 7 أيام للتكرار الدوري
    createdBy
  }) {
    const job = {
      id: `ann_${Date.now()}`,
      guildId,
      channelIds,
      templateKey,
      title,
      message,
      color,
      roleIds,
      buttons,
      runAt: new Date(runAt).toISOString(),
      repeatIntervalMs,
      createdBy,
      status: 'scheduled' // scheduled | sent | cancelled
    };

    await this.db.saveAnnouncementJob?.(guildId, job);
    return job;
  }

  async createReminder(guildId, { channelId = null, userId = null, text, remindAt, repeatIntervalMs = null }) {
    const reminder = {
      id: `rem_${Date.now()}`,
      guildId,
      channelId,
      userId,
      text,
      remindAt: new Date(remindAt).toISOString(),
      repeatIntervalMs,
      status: 'pending'
    };
    await this.db.saveReminder?.(guildId, reminder);
    return reminder;
  }

  async runScheduler(client, now = Date.now()) {
    const jobs = await this.db.getDueAnnouncementJobs?.(now) || [];
    for (const job of jobs) {
      const guild = client.guilds.cache.get(job.guildId);
      if (!guild) continue;
      await this.publishNow(guild, job).catch(() => null);

      if (job.repeatIntervalMs) {
        job.runAt = new Date(now + job.repeatIntervalMs).toISOString();
      } else {
        job.status = 'sent';
      }
      await this.db.saveAnnouncementJob?.(job.guildId, job);
    }

    const reminders = await this.db.getDueReminders?.(now) || [];
    for (const rem of reminders) {
      const guild = client.guilds.cache.get(rem.guildId);
      if (rem.channelId && guild) {
        const ch = guild.channels.cache.get(rem.channelId);
        if (ch?.isTextBased()) {
          await ch.send(`⏰ تذكير${rem.userId ? ` <@${rem.userId}>` : ''}: ${rem.text}`).catch(() => null);
        }
      } else if (rem.userId) {
        const user = await client.users.fetch(rem.userId).catch(() => null);
        if (user) await user.send(`⏰ تذكير: ${rem.text}`).catch(() => null);
      }

      if (rem.repeatIntervalMs) {
        rem.remindAt = new Date(now + rem.repeatIntervalMs).toISOString();
      } else {
        rem.status = 'done';
      }
      await this.db.saveReminder?.(rem.guildId, rem);
    }
  }
}

module.exports = { AnnouncementsSystem, DEFAULT_ANNOUNCEMENTS_CONFIG };
