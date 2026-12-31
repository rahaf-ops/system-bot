const { ChannelType, PermissionFlagsBits, EmbedBuilder } = require('discord.js');

const DEFAULT_VOICE_CONFIG = {
  enabled: true,
  autoVoice: {
    enabled: true,
    generatorChannelId: null, // روم الدخول الذي ينشئ روم صوتي مؤقت
    categoryId: null,
    defaultUserLimit: 0,
    nameTemplate: '🔊 {username} Room',
    deleteWhenEmpty: true,
    temporaryDefault: true
  },
  afk: {
    enabled: false,
    channelId: null,
    timeoutMs: 5 * 60 * 1000,
    moveToAfk: true
  },
  watchAlerts: {
    // { [targetUserId]: { channelId, message } }
    users: {}
  },
  activity: {
    trackTime: true,
    trackJoinsLeaves: true,
    voiceTimeRoles: [] // [{ minMinutes, roleId }]
  }
};

class VoiceSystem {
  constructor(dbAdapter, managementSystem, rolesSystem = null, loggingSystem = null, levelingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.roles = rolesSystem;
    this.logging = loggingSystem;
    this.leveling = levelingSystem;

    // ذاكرة مؤقتة للرومات المؤقتة وجلسات الصوت
    this.tempRooms = new Map();       // channelId -> { guildId, ownerId, createdAt }
    this.activeSessions = new Map();  // `${guildId}:${userId}` -> { channelId, joinedAt, lastTickAt }
    this.afkTimers = new Map();       // `${guildId}:${userId}` -> timeoutId
  }

  // ==================== 1. الإعدادات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.voice || {};
    return {
      ...structuredClone(DEFAULT_VOICE_CONFIG),
      ...saved,
      autoVoice: { ...DEFAULT_VOICE_CONFIG.autoVoice, ...(saved.autoVoice || {}) },
      afk: { ...DEFAULT_VOICE_CONFIG.afk, ...(saved.afk || {}) },
      watchAlerts: {
        ...DEFAULT_VOICE_CONFIG.watchAlerts,
        ...(saved.watchAlerts || {}),
        users: { ...(saved.watchAlerts?.users || {}) }
      },
      activity: {
        ...DEFAULT_VOICE_CONFIG.activity,
        ...(saved.activity || {}),
        voiceTimeRoles: saved.activity?.voiceTimeRoles || []
      }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.voice = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  // ==================== 2. أحداث الدخول، الخروج، والانتقال ====================
  async handleVoiceStateUpdate(oldState, newState) {
    const guild = newState.guild || oldState.guild;
    const member = newState.member || oldState.member;
    if (!guild || !member || member.user?.bot) return;

    const config = await this.getConfig(guild.id);
    if (!config.enabled) return;

    const oldChId = oldState.channelId;
    const newChId = newState.channelId;

    // دخول روم صوتي لأول مرة
    if (!oldChId && newChId) {
      await this._onJoinChannel(guild, member, newState.channel, config);
    }
    // خروج من روم صوتي
    else if (oldChId && !newChId) {
      await this._onLeaveChannel(guild, member, oldState.channel, config);
    }
    // انتقال بين رومات صوتية
    else if (oldChId && newChId && oldChId !== newChId) {
      await this._onLeaveChannel(guild, member, oldState.channel, config, { isMove: true, toChannel: newState.channel });
      await this._onJoinChannel(guild, member, newState.channel, config, { isMove: true, fromChannel: oldState.channel });
    }

    // إنشاء روم تلقائي (Auto Voice / Temporary Room)
    if (config.autoVoice.enabled && newChId === config.autoVoice.generatorChannelId) {
      await this.createTempVoiceRoom(guild, member, config);
    }

    // حذف الروم المؤقت عند خلوه
    if (oldChId && this.tempRooms.has(oldChId)) {
      const oldCh = guild.channels.cache.get(oldChId);
      if (oldCh && oldCh.members.size === 0 && config.autoVoice.deleteWhenEmpty) {
        await this.deleteTempVoiceRoom(guild, oldChId);
      }
    }

    // مراقبة الميوت/الديفن لنظام AFK
    this._resetAfkTimer(guild, member, newState, config);
  }

  async _onJoinChannel(guild, member, channel, config, { isMove = false, fromChannel = null } = {}) {
    const key = `${guild.id}:${member.id}`;
    this.activeSessions.set(key, {
      channelId: channel.id,
      joinedAt: Date.now(),
      lastTickAt: Date.now()
    });

    if (config.activity.trackJoinsLeaves) {
      await this.db.recordVoiceEvent?.(guild.id, {
        userId: member.id,
        channelId: channel.id,
        type: isMove ? 'move' : 'join',
        fromChannelId: fromChannel?.id || null,
        at: new Date().toISOString()
      });
    }

    if (this.logging) {
      if (isMove) {
        await this.logging.logVoiceMove(guild, {
          userId: member.id,
          fromChannelId: fromChannel?.id,
          toChannelId: channel.id
        }).catch(() => null);
      } else {
        await this.logging.logVoiceJoin(guild, { userId: member.id, channelId: channel.id }).catch(() => null);
      }
    }

    // تنبيه عند دخول عضو معين
    const alertCfg = config.watchAlerts.users?.[member.id];
    if (alertCfg?.channelId) {
      const alertCh = guild.channels.cache.get(alertCfg.channelId);
      if (alertCh?.isTextBased()) {
        const text = (alertCfg.message || 'دخل {user} إلى روم {channel}.')
          .replaceAll('{user}', `<@${member.id}>`)
          .replaceAll('{channel}', `<#${channel.id}>`);
        await alertCh.send(text).catch(() => null);
      }
    }
  }

  async _onLeaveChannel(guild, member, channel, config, { isMove = false, toChannel = null } = {}) {
    const key = `${guild.id}:${member.id}`;
    const session = this.activeSessions.get(key);
    this.activeSessions.delete(key);
    this._clearAfkTimer(key);

    if (session && config.activity.trackTime) {
      const elapsedMinutes = Math.max(0, Math.round((Date.now() - session.joinedAt) / 60000));
      if (elapsedMinutes > 0) {
        await this.addVoiceMinutes(guild, member, elapsedMinutes, config);
      }
    }

    if (config.activity.trackJoinsLeaves) {
      await this.db.recordVoiceEvent?.(guild.id, {
        userId: member.id,
        channelId: channel?.id || null,
        type: isMove ? 'move_out' : 'leave',
        toChannelId: toChannel?.id || null,
        at: new Date().toISOString()
      });
    }

    if (!isMove && this.logging) {
      await this.logging.logVoiceLeave(guild, { userId: member.id, channelId: channel?.id }).catch(() => null);
    }
  }

  // ==================== 3. الرومات الصوتية التلقائية والتحكم بالمالك ====================
  async createTempVoiceRoom(guild, member, config = null) {
    const cfg = config || (await this.getConfig(guild.id));
    const name = (cfg.autoVoice.nameTemplate || '🔊 {username} Room')
      .replaceAll('{username}', member.user.username);

    const channel = await guild.channels.create({
      name,
      type: ChannelType.GuildVoice,
      parent: cfg.autoVoice.categoryId || member.voice?.channel?.parentId || null,
      userLimit: cfg.autoVoice.defaultUserLimit || 0,
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          allow: [PermissionFlagsBits.Connect, PermissionFlagsBits.ViewChannel]
        },
        {
          id: member.id,
          allow: [
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.MuteMembers
          ]
        }
      ]
    });

    this.tempRooms.set(channel.id, {
      guildId: guild.id,
      ownerId: member.id,
      createdAt: Date.now()
    });

    if (member.voice?.channel) {
      await member.voice.setChannel(channel.id).catch(() => null);
    }
    return channel;
  }

  async deleteTempVoiceRoom(guild, channelId) {
    this.tempRooms.delete(channelId);
    const ch = guild.channels.cache.get(channelId);
    if (ch) await ch.delete('Temporary voice room empty').catch(() => null);
  }

  async setRoomName(channel, requesterId, newName) {
    this._assertOwnerOrAdmin(channel, requesterId);
    await channel.setName(newName.slice(0, 100));
  }

  async setRoomUserLimit(channel, requesterId, limit) {
    this._assertOwnerOrAdmin(channel, requesterId);
    await channel.setUserLimit(Math.max(0, Math.min(99, Number(limit))));
  }

  async setRoomLock(channel, requesterId, locked) {
    this._assertOwnerOrAdmin(channel, requesterId);
    await channel.permissionOverwrites.edit(channel.guild.roles.everyone.id, {
      Connect: locked ? false : null
    });
  }

  async setRoomPrivacy(channel, requesterId, { isPrivate, allowedUserIds = [] }) {
    this._assertOwnerOrAdmin(channel, requesterId);
    await channel.permissionOverwrites.edit(channel.guild.roles.everyone.id, {
      ViewChannel: isPrivate ? false : null,
      Connect: isPrivate ? false : null
    });
    for (const uid of allowedUserIds) {
      await channel.permissionOverwrites.edit(uid, {
        ViewChannel: true,
        Connect: true
      });
    }
  }

  async transferRoomOwnership(channel, currentOwnerId, newOwnerId) {
    this._assertOwnerOrAdmin(channel, currentOwnerId);
    const meta = this.tempRooms.get(channel.id);
    if (meta) meta.ownerId = newOwnerId;

    await channel.permissionOverwrites.edit(newOwnerId, {
      ManageChannels: true,
      MoveMembers: true,
      Connect: true
    });
    return meta;
  }

  async moveMember(guild, userId, targetChannelId) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member?.voice?.channel) return false;
    await member.voice.setChannel(targetChannelId).catch(() => null);
    return true;
  }

  _assertOwnerOrAdmin(channel, requesterId) {
    const meta = this.tempRooms.get(channel.id);
    const member = channel.guild.members.cache.get(requesterId);
    const isAdmin = member?.permissions?.has(PermissionFlagsBits.Administrator);
    if (meta?.ownerId !== requesterId && !isAdmin) {
      throw new Error('NOT_ROOM_OWNER');
    }
  }

  // ==================== 4. النشاط الصوتي، الرتب، و AFK ====================
  async addVoiceMinutes(guild, member, minutes, config = null) {
    const cfg = config || (await this.getConfig(guild.id));
    const totalMinutes = await this.db.addVoiceMinutes?.(guild.id, member.id, minutes) ?? minutes;

    if (this.leveling) {
      await this.leveling.grantVoiceXp(guild, member, minutes).catch(() => null);
    }

    if (this.roles && cfg.activity.voiceTimeRoles?.length) {
      for (const rule of cfg.activity.voiceTimeRoles) {
        if (totalMinutes >= rule.minMinutes && rule.roleId) {
          await this.roles.grantRole(member, rule.roleId, {
            actorId: 'system',
            reason: `Voice time ${rule.minMinutes}m`
          }).catch(() => null);
        }
      }
    }

    return totalMinutes;
  }

  async getVoiceStats(guildId, userId) {
    return (await this.db.getVoiceStats?.(guildId, userId)) || {
      userId,
      totalMinutes: 0,
      joins: 0,
      leaves: 0,
      moves: 0
    };
  }

  _clearAfkTimer(key) {
    const timer = this.afkTimers.get(key);
    if (timer) clearTimeout(timer);
    this.afkTimers.delete(key);
  }

  _resetAfkTimer(guild, member, state, config) {
    const key = `${guild.id}:${member.id}`;
    this._clearAfkTimer(key);

    if (!config.afk.enabled || !state.channelId) return;
    if (state.channelId === config.afk.channelId) return;

    const isInactive = Boolean(state.selfMute || state.selfDeaf || state.serverMute || state.serverDeaf);
    if (!isInactive) return;

    const timer = setTimeout(async () => {
      if (config.afk.moveToAfk && config.afk.channelId && member.voice?.channelId) {
        await member.voice.setChannel(config.afk.channelId, 'AFK auto move').catch(() => null);
      }
    }, config.afk.timeoutMs || 300000);

    this.afkTimers.set(key, timer);
  }

  buildActivityEmbed(member, stats) {
    return new EmbedBuilder()
      .setColor(0x06b6d4)
      .setTitle(`إحصائيات الصوت — ${member.user.username}`)
      .addFields(
        { name: 'إجمالي الوقت', value: `${stats.totalMinutes || 0} دقيقة`, inline: true },
        { name: 'مرات الدخول', value: String(stats.joins || 0), inline: true },
        { name: 'مرات الخروج', value: String(stats.leaves || 0), inline: true },
        { name: 'الانتقالات', value: String(stats.moves || 0), inline: true }
      );
  }
}

module.exports = { VoiceSystem, DEFAULT_VOICE_CONFIG };
