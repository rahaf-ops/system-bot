const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');

const DEFAULT_SECURITY_CONFIG = {
  enabled: true,
  alertChannelId: null,
  whitelist: {
    userIds: [],
    roleIds: [],
    channelIds: [],
    domains: []
  },
  blacklist: {
    userIds: [],
    domains: [],
    words: [],
    phishingDomains: [
      'discord-nitro.gift',
      'steamcommunity.ru',
      'free-nitro-drop.com'
    ]
  },
  modules: {
    antiRaid: { enabled: true, joinThreshold: 8, windowSec: 15, action: 'lockdown' }, // 'lockdown' | 'kick' | 'ban'
    massJoinGuard: { enabled: true, minAccountAgeHours: 24, action: 'kick' },
    antiBotJoin: { enabled: true, action: 'kick' },
    antiAlt: { enabled: true, minAccountAgeDays: 7, action: 'quarantine' },
    antiSpam: { enabled: true, maxMessages: 6, windowSec: 7, action: 'timeout', durationMs: 10 * 60 * 1000 },
    antiFlood: { enabled: true, maxLines: 12, action: 'delete' },
    antiDuplicate: { enabled: true, maxRepeats: 3, windowSec: 30, action: 'delete' },
    antiMassMention: { enabled: true, maxMentions: 5, action: 'timeout', durationMs: 15 * 60 * 1000 },
    antiLink: { enabled: true, blockInvites: true, blockScam: true, blockPhishing: true, action: 'delete' },
    antiCaps: { enabled: true, minLength: 10, ratio: 0.75, action: 'delete' },
    antiEmojiSpam: { enabled: true, maxEmojis: 10, action: 'delete' },
    wordFilter: { enabled: true, action: 'delete' },
    antiWebhookAbuse: { enabled: true, maxPerWindow: 3, windowSec: 20, deleteWebhooks: true },
    sensitiveAudit: {
      enabled: true,
      roleCreateThreshold: 3,
      roleDeleteThreshold: 2,
      windowSec: 60,
      revertOnAbuse: true
    }
  },
  channelOverrides: {}, // { [channelId]: { antiLink, antiSpam, wordFilter, antiCaps, antiEmojiSpam, locked } }
  snapshots: {} // { [snapshotId]: { createdAt, roles, channels } }
};

const INVITE_REGEX = /(discord\.gg|discordapp\.com\/invite|discord\.com\/invite)\/[a-zA-Z0-9-]+/i;
const URL_REGEX = /https?:\/\/([^\s/$.?#].[^\s]*)/gi;

class SecuritySystem {
  constructor(dbAdapter, managementSystem, moderationSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.moderation = moderationSystem;

    // ذاكرة مؤقتة للمراقبة الزمنية (تُحدّث تلقائياً)
    this.joinTracker = new Map();       // guildId -> timestamps[]
    this.messageTracker = new Map();    // `${guildId}:${userId}` -> timestamps[]
    this.dupTracker = new Map();        // `${guildId}:${userId}` -> { text, count, ts }
    this.webhookTracker = new Map();    // guildId -> timestamps[]
    this.roleActionTracker = new Map(); // `${guildId}:create|delete` -> timestamps[]
    this.lockdownState = new Map();     // guildId -> { active, reason, since, previousOverwrites }
  }

  // ==================== 1. الإعدادات والاستثناءات ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.security || {};
    return {
      ...structuredClone(DEFAULT_SECURITY_CONFIG),
      ...saved,
      whitelist: { ...DEFAULT_SECURITY_CONFIG.whitelist, ...(saved.whitelist || {}) },
      blacklist: { ...DEFAULT_SECURITY_CONFIG.blacklist, ...(saved.blacklist || {}) },
      modules: this._mergeModules(saved.modules),
      channelOverrides: { ...(saved.channelOverrides || {}) },
      snapshots: { ...(saved.snapshots || {}) }
    };
  }

  _mergeModules(savedModules = {}) {
    const merged = {};
    for (const [key, def] of Object.entries(DEFAULT_SECURITY_CONFIG.modules)) {
      merged[key] = { ...def, ...(savedModules[key] || {}) };
    }
    return merged;
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.security = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  isWhitelisted(config, { userId, member, channelId, domain } = {}) {
    const wl = config.whitelist || {};
    if (userId && wl.userIds?.includes(userId)) return true;
    if (channelId && wl.channelIds?.includes(channelId)) return true;
    if (member?.roles?.cache && wl.roleIds?.some((r) => member.roles.cache.has(r))) return true;
    if (domain && wl.domains?.some((d) => domain.toLowerCase().includes(d.toLowerCase()))) return true;
    return false;
  }

  getChannelRule(config, channelId, moduleKey) {
    const override = config.channelOverrides?.[channelId];
    if (override && typeof override[moduleKey] === 'boolean') {
      return override[moduleKey];
    }
    return Boolean(config.modules?.[moduleKey]?.enabled);
  }

  // ==================== 2. Anti-Raid, الدخول الجماعي، والبوتات ====================
  async handleGuildMemberAdd(member) {
    const guild = member.guild;
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return { flagged: false };

    const findings = [];

    // Blacklist فوري
    if (config.blacklist.userIds?.includes(member.id)) {
      await guild.members.ban(member.id, { reason: 'Security Blacklist' }).catch(() => null);
      findings.push('BLACKLIST_BAN');
    }

    // Anti-Bot Join
    if (member.user.bot && config.modules.antiBotJoin.enabled) {
      if (!this.isWhitelisted(config, { userId: member.id, member })) {
        findings.push('BOT_JOIN');
        await this._applyMemberAction(member, config.modules.antiBotJoin.action, 'Anti-Bot Join');
      }
    }

    // كشف الحسابات الحديثة / Anti-Alt
    const ageHours = (Date.now() - member.user.createdTimestamp) / 3600000;
    const ageDays = ageHours / 24;
    if (config.modules.antiAlt.enabled && ageDays < config.modules.antiAlt.minAccountAgeDays) {
      findings.push(`ALT_ACCOUNT_${ageDays.toFixed(1)}d`);
      if (config.modules.antiAlt.action === 'quarantine' && this.moderation) {
        await this.moderation.jailMember(member, 'system', 'Alt account detected').catch(() => null);
      } else {
        await this._applyMemberAction(member, config.modules.antiAlt.action, 'Anti-Alt Account');
      }
    }

    // مراقبة الدخول الجماعي المفاجئ (Mass Join Guard)
    if (config.modules.massJoinGuard.enabled && ageHours < config.modules.massJoinGuard.minAccountAgeHours) {
      findings.push('NEW_ACCOUNT_RAID_RISK');
      await this._applyMemberAction(member, config.modules.massJoinGuard.action, 'Mass Join Guard');
    }

    // Anti-Raid (عدد دخول ضمن نافذة زمنية)
    const raidCfg = config.modules.antiRaid;
    if (raidCfg.enabled) {
      const now = Date.now();
      const windowMs = raidCfg.windowSec * 1000;
      const list = (this.joinTracker.get(guild.id) || []).filter((t) => now - t < windowMs);
      list.push(now);
      this.joinTracker.set(guild.id, list);

      if (list.length >= raidCfg.joinThreshold) {
        findings.push(`RAID_DETECTED_${list.length}`);
        if (raidCfg.action === 'lockdown') {
          await this.activateEmergencyLockdown(guild, 'system', `Anti-Raid: ${list.length} joins in ${raidCfg.windowSec}s`);
        } else {
          await this._applyMemberAction(member, raidCfg.action, 'Anti-Raid');
        }
      }
    }

    if (findings.length) {
      await this.sendSecurityAlert(guild, config, 'تنبيه دخول مشبوه / Anti-Raid', {
        userId: member.id,
        findings: findings.join(', ')
      });
    }

    return { flagged: findings.length > 0, findings };
  }

  // ==================== 3. فحص الرسائل والروابط والسبام ====================
  async inspectMessage(message) {
    if (!message.guild || message.author?.bot) return { flagged: false };
    const guild = message.guild;
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return { flagged: false };

    const member = message.member;
    if (this.isWhitelisted(config, { userId: message.author.id, member, channelId: message.channel.id })) {
      return { flagged: false };
    }

    const content = message.content || '';
    const triggers = [];

    // الكلمات الممنوعة
    if (this.getChannelRule(config, message.channel.id, 'wordFilter')) {
      const badWords = config.blacklist.words || [];
      if (badWords.some((w) => w && content.toLowerCase().includes(w.toLowerCase()))) {
        triggers.push({ key: 'wordFilter', reason: 'Blocked word' });
      }
    }

    // الروابط / الدعوات / التصيد والاحتيال
    if (this.getChannelRule(config, message.channel.id, 'antiLink')) {
      const linkCfg = config.modules.antiLink;
      const matches = [...content.matchAll(URL_REGEX)].map((m) => m[1]);
      const hasInvite = linkCfg.blockInvites && INVITE_REGEX.test(content);

      const hasBlockedDomain = matches.some((url) => {
        const domain = url.split('/')[0].toLowerCase();
        if (this.isWhitelisted(config, { domain })) return false;
        const inBlack = config.blacklist.domains?.some((d) => domain.includes(d.toLowerCase()));
        const inPhish = linkCfg.blockPhishing && config.blacklist.phishingDomains?.some((d) => domain.includes(d.toLowerCase()));
        return inBlack || inPhish;
      });

      if (hasInvite || hasBlockedDomain || (matches.length > 0 && !linkCfg.blockInvites && !linkCfg.blockPhishing)) {
        triggers.push({ key: 'antiLink', reason: hasBlockedDomain ? 'Phishing/Scam link' : 'Disallowed link/invite' });
      }
    }

    // Anti-Mass Mention
    if (config.modules.antiMassMention.enabled) {
      const mentionCount = message.mentions.users.size + message.mentions.roles.size;
      if (mentionCount >= config.modules.antiMassMention.maxMentions) {
        triggers.push({ key: 'antiMassMention', reason: `Mass mention (${mentionCount})` });
      }
    }

    // Anti-Flood
    if (this.getChannelRule(config, message.channel.id, 'antiFlood')) {
      const lines = content.split('\n').length;
      if (lines >= config.modules.antiFlood.maxLines) {
        triggers.push({ key: 'antiFlood', reason: `Flood (${lines} lines)` });
      }
    }

    // Anti-Caps
    if (this.getChannelRule(config, message.channel.id, 'antiCaps')) {
      const letters = content.replace(/[^a-zA-Z]/g, '');
      if (letters.length >= config.modules.antiCaps.minLength) {
        const upperCount = letters.replace(/[^A-Z]/g, '').length;
        if (upperCount / letters.length >= config.modules.antiCaps.ratio) {
          triggers.push({ key: 'antiCaps', reason: 'Excessive CAPS' });
        }
      }
    }

    // Anti-Emoji Spam
    if (this.getChannelRule(config, message.channel.id, 'antiEmojiSpam')) {
      const customEmojis = (content.match(/<a?:\w+:\d+>/g) || []).length;
      const unicodeEmojis = (content.match(/\p{Extended_Pictographic}/gu) || []).length;
      if (customEmojis + unicodeEmojis >= config.modules.antiEmojiSpam.maxEmojis) {
        triggers.push({ key: 'antiEmojiSpam', reason: 'Emoji spam' });
      }
    }

    // Anti-Duplicate Messages
    if (this.getChannelRule(config, message.channel.id, 'antiDuplicate')) {
      const key = `${guild.id}:${message.author.id}`;
      const dupCfg = config.modules.antiDuplicate;
      const now = Date.now();
      const prev = this.dupTracker.get(key);
      if (prev && prev.text === content.trim() && now - prev.ts < dupCfg.windowSec * 1000) {
        prev.count += 1;
        prev.ts = now;
        if (prev.count >= dupCfg.maxRepeats) {
          triggers.push({ key: 'antiDuplicate', reason: 'Duplicate message spam' });
        }
      } else {
        this.dupTracker.set(key, { text: content.trim(), count: 1, ts: now });
      }
    }

    // Anti-Spam
    if (this.getChannelRule(config, message.channel.id, 'antiSpam')) {
      const key = `${guild.id}:${message.author.id}`;
      const spamCfg = config.modules.antiSpam;
      const now = Date.now();
      const list = (this.messageTracker.get(key) || []).filter((t) => now - t < spamCfg.windowSec * 1000);
      list.push(now);
      this.messageTracker.set(key, list);
      if (list.length >= spamCfg.maxMessages) {
        triggers.push({ key: 'antiSpam', reason: `Spam (${list.length} msgs)` });
      }
    }

    if (!triggers.length) return { flagged: false };

    await message.delete().catch(() => null);

    for (const tr of triggers) {
      const modCfg = config.modules[tr.key] || {};
      if (modCfg.action === 'timeout' && member) {
        await member.timeout(modCfg.durationMs || 600000, tr.reason).catch(() => null);
      } else if (modCfg.action === 'kick' && member) {
        await member.kick(tr.reason).catch(() => null);
      } else if (modCfg.action === 'ban') {
        await guild.members.ban(message.author.id, { reason: tr.reason }).catch(() => null);
      }
    }

    await this.sendSecurityAlert(guild, config, 'مخالفة أمنية تم التصدي لها', {
      userId: message.author.id,
      channelId: message.channel.id,
      findings: triggers.map((t) => t.reason).join(' | ')
    });

    return { flagged: true, triggers };
  }

  // ==================== 4. Webhook Abuse ومراقبة التغييرات الحساسة ====================
  async handleWebhookUpdate(channel) {
    const guild = channel.guild;
    const config = await this.getConfig(guild.id);
    const cfg = config.modules.antiWebhookAbuse;
    if (!config.enabled || !cfg.enabled) return;

    const now = Date.now();
    const list = (this.webhookTracker.get(guild.id) || []).filter((t) => now - t < cfg.windowSec * 1000);
    list.push(now);
    this.webhookTracker.set(guild.id, list);

    if (list.length >= cfg.maxPerWindow) {
      if (cfg.deleteWebhooks) {
        const hooks = await guild.fetchWebhooks().catch(() => null);
        if (hooks) {
          for (const [, hook] of hooks) {
            if (hook.channelId === channel.id) await hook.delete('Anti-Webhook Abuse').catch(() => null);
          }
        }
      }
      await this.sendSecurityAlert(guild, config, 'تحذير Webhook Abuse', {
        channelId: channel.id,
        findings: `${list.length} webhook changes in ${cfg.windowSec}s`
      });
    }
  }

  async handleSensitiveChange(guild, { type, targetId, actorId = 'unknown', details = '' }) {
    const config = await this.getConfig(guild.id);
    const cfg = config.modules.sensitiveAudit;
    if (!config.enabled || !cfg.enabled) return;

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: `SEC_${type}`,
      target: targetId,
      before: null,
      after: { details }
    });

    if (type === 'ROLE_CREATE' || type === 'ROLE_DELETE') {
      const bucket = type === 'ROLE_CREATE' ? 'create' : 'delete';
      const threshold = type === 'ROLE_CREATE' ? cfg.roleCreateThreshold : cfg.roleDeleteThreshold;
      const key = `${guild.id}:${bucket}`;
      const now = Date.now();
      const list = (this.roleActionTracker.get(key) || []).filter((t) => now - t < cfg.windowSec * 1000);
      list.push(now);
      this.roleActionTracker.set(key, list);

      if (list.length >= threshold) {
        if (cfg.revertOnAbuse && actorId !== guild.ownerId) {
          const member = await guild.members.fetch(actorId).catch(() => null);
          if (member) {
            const stripRoles = member.roles.cache.filter((r) => r.permissions.has(PermissionFlagsBits.ManageRoles) || r.permissions.has(PermissionFlagsBits.Administrator));
            await member.roles.remove(stripRoles, 'Anti-Role-Abuse').catch(() => null);
          }
        }
        await this.sendSecurityAlert(guild, config, 'نشاط غير معتاد على الرتب', {
          userId: actorId,
          findings: `${type} x${list.length} in ${cfg.windowSec}s`
        });
      }
    }
  }

  // ==================== 5. Emergency Lockdown والنسخ الاحتياطي ====================
  async activateEmergencyLockdown(guild, actorId, reason = 'Emergency Lockdown') {
    const previousOverwrites = [];
    for (const [, channel] of guild.channels.cache) {
      if (!channel.permissionOverwrites) continue;
      const current = channel.permissionOverwrites.cache.get(guild.roles.everyone.id);
      previousOverwrites.push({
        channelId: channel.id,
        sendMessages: current?.allow.has(PermissionFlagsBits.SendMessages) ? true : null
      });
      await channel.permissionOverwrites.edit(guild.roles.everyone.id, {
        SendMessages: false
      }, reason).catch(() => null);
    }

    this.lockdownState.set(guild.id, {
      active: true,
      reason,
      since: new Date().toISOString(),
      previousOverwrites
    });

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'EMERGENCY_LOCKDOWN_ON',
      target: guild.id,
      before: null,
      after: { reason }
    });
  }

  async liftEmergencyLockdown(guild, actorId) {
    const state = this.lockdownState.get(guild.id);
    if (!state) return false;

    for (const item of state.previousOverwrites) {
      const channel = guild.channels.cache.get(item.channelId);
      if (!channel) continue;
      await channel.permissionOverwrites.edit(guild.roles.everyone.id, {
        SendMessages: item.sendMessages
      }, 'Lockdown lifted').catch(() => null);
    }

    this.lockdownState.delete(guild.id);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'EMERGENCY_LOCKDOWN_OFF',
      target: guild.id,
      before: { active: true },
      after: { active: false }
    });
    return true;
  }

  async createServerSnapshot(guild, actorId, label = 'backup') {
    const config = await this.getConfig(guild.id);
    const snapshotId = `${Date.now()}`;

    config.snapshots[snapshotId] = {
      label,
      createdAt: new Date().toISOString(),
      roles: guild.roles.cache
        .filter((r) => r.id !== guild.roles.everyone.id)
        .map((r) => ({ id: r.id, name: r.name, color: r.color, permissions: r.permissions.bitfield.toString(), position: r.position })),
      channels: guild.channels.cache.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        parentId: c.parentId,
        rateLimitPerUser: c.rateLimitPerUser || 0
      }))
    };

    await this.saveConfig(guild.id, config);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'SNAPSHOT_CREATE',
      target: snapshotId,
      before: null,
      after: { label }
    });
    return snapshotId;
  }

  async restoreServerSnapshot(guild, snapshotId, actorId) {
    const config = await this.getConfig(guild.id);
    const snap = config.snapshots?.[snapshotId];
    if (!snap) throw new Error('SNAPSHOT_NOT_FOUND');

    for (const chData of snap.channels || []) {
      const ch = guild.channels.cache.get(chData.id);
      if (ch && typeof ch.setRateLimitPerUser === 'function') {
        await ch.setRateLimitPerUser(chData.rateLimitPerUser || 0, 'Restore snapshot').catch(() => null);
      }
    }

    for (const rData of snap.roles || []) {
      const role = guild.roles.cache.get(rData.id);
      if (role && role.editable) {
        await role.edit({ name: rData.name, color: rData.color }, 'Restore snapshot').catch(() => null);
      }
    }

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'SNAPSHOT_RESTORE',
      target: snapshotId,
      before: null,
      after: { label: snap.label }
    });
    return true;
  }

  // ==================== 6. مساعدات التنبيهات ====================
  async _applyMemberAction(member, action, reason) {
    if (action === 'ban') return member.guild.members.ban(member.id, { reason }).catch(() => null);
    if (action === 'kick') return member.kick(reason).catch(() => null);
    if (action === 'timeout') return member.timeout(15 * 60 * 1000, reason).catch(() => null);
  }

  async sendSecurityAlert(guild, config, title, { userId, channelId, findings }) {
    if (!config.alertChannelId) return;
    const channel = guild.channels.cache.get(config.alertChannelId);
    if (!channel) return;

    const embed = new EmbedBuilder()
      .setColor(0xd9383a)
      .setTitle(title)
      .addFields(
        { name: 'التفاصيل', value: findings || 'غير محدد' },
        ...(userId ? [{ name: 'العضو', value: `<@${userId}>`, inline: true }] : []),
        ...(channelId ? [{ name: 'الروم', value: `<#${channelId}>`, inline: true }] : [])
      )
      .setTimestamp();

    await channel.send({ embeds: [embed] }).catch(() => null);
  }
}

module.exports = { SecuritySystem, DEFAULT_SECURITY_CONFIG };
