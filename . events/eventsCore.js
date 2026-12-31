const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const DEFAULT_EVENTS_CONFIG = {
  enabled: true,
  announceChannelId: null,
  hostRoleIds: [],
  types: ['voice', 'text', 'group'] // صوتية، كتابية، جماعية
};

class EventsCore {
  constructor(dbAdapter, managementSystem, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.logging = loggingSystem;
  }

  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.events || {};
    return {
      ...structuredClone(DEFAULT_EVENTS_CONFIG),
      ...saved,
      types: Array.isArray(saved.types) && saved.types.length ? saved.types : DEFAULT_EVENTS_CONFIG.types
    };
  }

  isEventHost(config, member) {
    if (!member) return false;
    if (member.permissions.has('Administrator')) return true;
    return (config.hostRoleIds || []).some((roleId) => member.roles.cache.has(roleId));
  }

  async createEvent(guildId, payload) {
    const event = {
      id: payload.id || `evt_${Date.now()}`,
      guildId,
      title: payload.title,
      description: payload.description || '',
      type: DEFAULT_EVENTS_CONFIG.types.includes(payload.type) ? payload.type : 'text',
      hostId: payload.hostId,
      channelId: payload.channelId || null,
      voiceChannelId: payload.voiceChannelId || null,
      scheduledAt: new Date(payload.scheduledAt).toISOString(),
      maxSeats: payload.maxSeats ?? null, // null = غير محدود
      rewardPoints: payload.rewardPoints ?? 0,
      prizes: payload.prizes || [],
      status: 'scheduled', // scheduled | announced | active | ended | cancelled
      announcedMessageId: null,
      participants: [],
      waitlist: [],
      attendance: {}, // { [userId]: 'present' | 'absent' }
      winners: [],
      createdAt: new Date().toISOString()
    };

    await this.db.saveEvent(guildId, event);
    await this.management.recordAudit({
      guildId,
      actorId: payload.hostId,
      action: 'EVENT_CREATE',
      target: event.id,
      before: null,
      after: { title: event.title, type: event.type, scheduledAt: event.scheduledAt }
    });
    return event;
  }

  async publishAnnouncement(guild, event) {
    const config = await this.getConfig(guild.id);
    const channelId = event.channelId || config.announceChannelId;
    const channel = channelId ? guild.channels.cache.get(channelId) : null;
    if (!channel) return null;

    const embed = new EmbedBuilder()
      .setColor(0x6366f1)
      .setTitle(`🎉 فعالية: ${event.title}`)
      .setDescription(event.description || 'انضم الآن عبر الزر بالأسفل.')
      .addFields(
        { name: 'النوع', value: event.type, inline: true },
        { name: 'المسؤول (Host)', value: `<@${event.hostId}>`, inline: true },
        { name: 'الموعد', value: `<t:${Math.floor(new Date(event.scheduledAt).getTime() / 1000)}:F>`, inline: true },
        {
          name: 'المقاعد',
          value: event.maxSeats ? `${event.participants.length} / ${event.maxSeats}` : `${event.participants.length} (مفتوح)`,
          inline: true
        },
        { name: 'الانتظار', value: String(event.waitlist.length), inline: true }
      );

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`evt_join:${event.id}`).setLabel('تسجيل').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`evt_leave:${event.id}`).setLabel('انسحاب').setStyle(ButtonStyle.Secondary)
    );

    const msg = await channel.send({ embeds: [embed], components: [row] });
    event.status = 'announced';
    event.announcedMessageId = msg.id;
    await this.db.saveEvent(guild.id, event);
    return msg;
  }

  async assignHost(guildId, eventId, newHostId, actorId) {
    const event = await this.db.getEvent(guildId, eventId);
    if (!event) throw new Error('EVENT_NOT_FOUND');
    const prev = event.hostId;
    event.hostId = newHostId;
    await this.db.saveEvent(guildId, event);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'EVENT_HOST_CHANGE',
      target: eventId,
      before: prev,
      after: newHostId
    });
    return event;
  }

  async cancelEvent(guildId, eventId, actorId, reason = 'Cancelled') {
    const event = await this.db.getEvent(guildId, eventId);
    if (!event) throw new Error('EVENT_NOT_FOUND');
    event.status = 'cancelled';
    event.cancelReason = reason;
    await this.db.saveEvent(guildId, event);
    if (this.logging) {
      await this.logging.log(event.guild || { id: guildId }, 'adminActions', {
        executorId: actorId,
        details: `إلغاء الفعالية ${event.title}: ${reason}`
      }).catch(() => null);
    }
    return event;
  }

  async endEvent(guildId, eventId, actorId) {
    const event = await this.db.getEvent(guildId, eventId);
    if (!event) throw new Error('EVENT_NOT_FOUND');
    event.status = 'ended';
    event.endedAt = new Date().toISOString();
    await this.db.saveEvent(guildId, event);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'EVENT_END',
      target: eventId,
      before: null,
      after: { participantsCount: event.participants.length }
    });
    return event;
  }

  async processScheduledAnnouncements(client, now = Date.now()) {
    const due = await this.db.getDueScheduledEvents(now);
    for (const item of due) {
      const guild = client.guilds.cache.get(item.guildId);
      if (guild) await this.publishAnnouncement(guild, item).catch(() => null);
    }
  }
}

module.exports = { EventsCore, DEFAULT_EVENTS_CONFIG };
