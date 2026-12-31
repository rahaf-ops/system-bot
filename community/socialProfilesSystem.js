const { EmbedBuilder } = require('discord.js');

const DEFAULT_SOCIAL_CONFIG = {
  enabled: true,
  friendshipEnabled: false, // اختياري حسب السيرفر
  checkIn: {
    enabled: true,
    basePoints: 50,
    streakBonusPerDay: 10,
    maxStreakBonus: 100
  },
  badgesCatalog: {
    // { [badgeId]: { name, icon, description } }
  },
  achievementsCatalog: [
    // { id, name, description, metric: 'messages' | 'eventsAttended' | 'suggestionsCount' | 'checkInStreak', target, rewardBadgeId, rewardPoints }
  ],
  cardDefaults: {
    accentColor: '#6366f1',
    bannerUrl: null
  }
};

class SocialProfilesSystem {
  constructor(dbAdapter, managementSystem, levelingSystem = null, economySystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.leveling = levelingSystem;
    this.economy = economySystem;
  }

  // ==================== 1. الإعدادات والملف الشخصي ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.socialProfiles || {};
    return {
      ...structuredClone(DEFAULT_SOCIAL_CONFIG),
      ...saved,
      checkIn: { ...DEFAULT_SOCIAL_CONFIG.checkIn, ...(saved.checkIn || {}) },
      badgesCatalog: { ...(saved.badgesCatalog || {}) },
      achievementsCatalog: saved.achievementsCatalog || [],
      cardDefaults: { ...DEFAULT_SOCIAL_CONFIG.cardDefaults, ...(saved.cardDefaults || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.socialProfiles = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  async getProfile(guildId, userId) {
    const saved = await this.db.getSocialProfile?.(guildId, userId);
    return {
      userId,
      customAvatarUrl: saved?.customAvatarUrl || null,
      bio: saved?.bio || '',
      interests: saved?.interests || [],
      favoriteGames: saved?.favoriteGames || [],
      badges: saved?.badges || [],
      activeTitle: saved?.activeTitle || null,
      titles: saved?.titles || [],
      achievements: saved?.achievements || [], // [achievementId]
      eventsAttended: saved?.eventsAttended ?? 0,
      suggestionsCount: saved?.suggestionsCount ?? 0,
      activityStats: {
        messages: saved?.activityStats?.messages ?? 0,
        voiceMinutes: saved?.activityStats?.voiceMinutes ?? 0,
        reactions: saved?.activityStats?.reactions ?? 0
      },
      checkIn: {
        lastCheckInAt: saved?.checkIn?.lastCheckInAt || null,
        streak: saved?.checkIn?.streak ?? 0,
        totalCheckIns: saved?.checkIn?.totalCheckIns ?? 0
      },
      updatedAt: saved?.updatedAt || null
    };
  }

  async updateProfile(guildId, userId, patch = {}) {
    const profile = await this.getProfile(guildId, userId);

    if (typeof patch.customAvatarUrl === 'string' || patch.customAvatarUrl === null) {
      profile.customAvatarUrl = patch.customAvatarUrl;
    }
    if (typeof patch.bio === 'string') {
      profile.bio = patch.bio.slice(0, 240);
    }
    if (Array.isArray(patch.interests)) {
      profile.interests = patch.interests.slice(0, 12).map(String);
    }
    if (Array.isArray(patch.favoriteGames)) {
      profile.favoriteGames = patch.favoriteGames.slice(0, 12).map(String);
    }
    if (typeof patch.activeTitle === 'string' || patch.activeTitle === null) {
      if (!patch.activeTitle || profile.titles.includes(patch.activeTitle)) {
        profile.activeTitle = patch.activeTitle;
      }
    }

    profile.updatedAt = new Date().toISOString();
    await this.db.saveSocialProfile?.(guildId, userId, profile);
    return profile;
  }

  // ==================== 2. الشارات، الألقاب، والإنجازات ====================
  async grantBadge(guildId, userId, badgeId) {
    const profile = await this.getProfile(guildId, userId);
    if (!profile.badges.includes(badgeId)) {
      profile.badges.push(badgeId);
      profile.updatedAt = new Date().toISOString();
      await this.db.saveSocialProfile?.(guildId, userId, profile);
    }
    return profile.badges;
  }

  async grantTitle(guildId, userId, title, setActive = false) {
    const profile = await this.getProfile(guildId, userId);
    if (!profile.titles.includes(title)) profile.titles.push(title);
    if (setActive || !profile.activeTitle) profile.activeTitle = title;
    profile.updatedAt = new Date().toISOString();
    await this.db.saveSocialProfile?.(guildId, userId, profile);
    return profile;
  }

  async evaluateAchievements(guildId, userId) {
    const config = await this.getConfig(guildId);
    const profile = await this.getProfile(guildId, userId);
    const lvlStats = this.leveling ? await this.leveling.getUserStats(guildId, userId).catch(() => null) : null;

    const metrics = {
      messages: Math.max(profile.activityStats.messages, lvlStats?.messages || 0),
      voiceMinutes: Math.max(profile.activityStats.voiceMinutes, lvlStats?.voiceMinutes || 0),
      eventsAttended: Math.max(profile.eventsAttended, lvlStats?.eventsAttended || 0),
      suggestionsCount: profile.suggestionsCount,
      checkInStreak: profile.checkIn.streak,
      level: lvlStats?.level || 1
    };

    const unlocked = [];
    for (const ach of config.achievementsCatalog || []) {
      if (profile.achievements.includes(ach.id)) continue;
      const current = metrics[ach.metric] ?? 0;
      if (current >= ach.target) {
        profile.achievements.push(ach.id);
        unlocked.push(ach);
        if (ach.rewardBadgeId && !profile.badges.includes(ach.rewardBadgeId)) {
          profile.badges.push(ach.rewardBadgeId);
        }
        if (ach.rewardPoints && this.economy) {
          await this.economy.adminGrant(guildId, userId, ach.rewardPoints, 'system', `Achievement: ${ach.name}`).catch(() => null);
        }
      }
    }

    if (unlocked.length) {
      profile.updatedAt = new Date().toISOString();
      await this.db.saveSocialProfile?.(guildId, userId, profile);
    }

    return unlocked;
  }

  // ==================== 3. تسجيل الدخول اليومي (Daily Check-in) ====================
  async dailyCheckIn(guildId, userId) {
    const config = await this.getConfig(guildId);
    if (!config.enabled || !config.checkIn.enabled) {
      return { ok: false, reason: 'CHECKIN_DISABLED' };
    }

    const profile = await this.getProfile(guildId, userId);
    const now = Date.now();
    const dayMs = 86400000;
    const lastMs = profile.checkIn.lastCheckInAt ? new Date(profile.checkIn.lastCheckInAt).getTime() : 0;

    if (lastMs && now - lastMs < dayMs) {
      return { ok: false, reason: 'ALREADY_CHECKED_IN', remainingMs: dayMs - (now - lastMs) };
    }

    const withinStreakWindow = lastMs && now - lastMs < dayMs * 2;
    profile.checkIn.streak = withinStreakWindow ? profile.checkIn.streak + 1 : 1;
    profile.checkIn.totalCheckIns += 1;
    profile.checkIn.lastCheckInAt = new Date(now).toISOString();

    const bonus = Math.min(
      (profile.checkIn.streak - 1) * config.checkIn.streakBonusPerDay,
      config.checkIn.maxStreakBonus
    );
    const rewardPoints = config.checkIn.basePoints + bonus;

    if (this.economy) {
      await this.economy.adminGrant(guildId, userId, rewardPoints, 'system', 'Daily Check-in').catch(() => null);
    }

    profile.updatedAt = new Date().toISOString();
    await this.db.saveSocialProfile?.(guildId, userId, profile);
    const unlockedAchievements = await this.evaluateAchievements(guildId, userId);

    return {
      ok: true,
      streak: profile.checkIn.streak,
      totalCheckIns: profile.checkIn.totalCheckIns,
      rewardPoints,
      unlockedAchievements
    };
  }

  // ==================== 4. الصداقات داخل السيرفر (اختياري) ====================
  async sendFriendRequest(guildId, fromUserId, toUserId) {
    const config = await this.getConfig(guildId);
    if (!config.friendshipEnabled) return { ok: false, reason: 'FRIENDSHIP_DISABLED' };
    if (fromUserId === toUserId) return { ok: false, reason: 'SELF_REQUEST' };

    return this.db.createFriendRequest?.(guildId, fromUserId, toUserId) || { ok: true };
  }

  async respondFriendRequest(guildId, requestId, userId, accept = true) {
    const config = await this.getConfig(guildId);
    if (!config.friendshipEnabled) return { ok: false, reason: 'FRIENDSHIP_DISABLED' };
    return this.db.respondFriendRequest?.(guildId, requestId, userId, accept) || { ok: true };
  }

  async removeFriend(guildId, userId, friendId) {
    const config = await this.getConfig(guildId);
    if (!config.friendshipEnabled) return { ok: false, reason: 'FRIENDSHIP_DISABLED' };
    return this.db.removeFriendship?.(guildId, userId, friendId) || { ok: true };
  }

  async getFriends(guildId, userId) {
    const config = await this.getConfig(guildId);
    if (!config.friendshipEnabled) return [];
    return this.db.getFriends?.(guildId, userId) || [];
  }

  // ==================== 5. عرض البطاقة ====================
  async buildProfileCardEmbed(member, { cardRenderer = null } = {}) {
    const guild = member.guild;
    const config = await this.getConfig(guild.id);
    const profile = await this.getProfile(guild.id, member.id);
    const lvlStats = this.leveling ? await this.leveling.getUserStats(guild.id, member.id).catch(() => null) : null;

    const embed = new EmbedBuilder()
      .setColor(config.cardDefaults.accentColor || '#6366f1')
      .setTitle(`${profile.activeTitle ? `[${profile.activeTitle}] ` : ''}${member.user.username}`)
      .setDescription(profile.bio || 'لا توجد نبذة شخصية بعد.')
      .setThumbnail(profile.customAvatarUrl || member.user.displayAvatarURL())
      .addFields(
        {
          name: 'تاريخ الانضمام',
          value: member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : 'غير متوفر',
          inline: true
        },
        { name: 'المستوى', value: String(lvlStats?.level ?? 1), inline: true },
        { name: 'الـ Streak', value: `${profile.checkIn.streak} يوم`, inline: true },
        { name: 'الاهتمامات', value: profile.interests.length ? profile.interests.join(', ') : '—', inline: true },
        { name: 'الألعاب المفضلة', value: profile.favoriteGames.length ? profile.favoriteGames.join(', ') : '—', inline: true },
        { name: 'الشارات / الإنجازات', value: `${profile.badges.length} شارة | ${profile.achievements.length} إنجاز`, inline: true },
        { name: 'الفعاليات / الاقتراحات', value: `${profile.eventsAttended} فعالية | ${profile.suggestionsCount} اقتراح`, inline: true },
        {
          name: 'إحصائيات النشاط',
          value: `💬 ${profile.activityStats.messages} | 🎙️ ${profile.activityStats.voiceMinutes}m`,
          inline: true
        }
      );

    const files = [];
    if (typeof cardRenderer === 'function') {
      const buf = await cardRenderer({ member, profile, lvlStats, config });
      if (buf) files.push({ attachment: buf, name: 'social-profile.png' });
    }

    return { embed, files };
  }
}

module.exports = { SocialProfilesSystem, DEFAULT_SOCIAL_CONFIG };
