const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  EmbedBuilder,
  PermissionFlagsBits
} = require('discord.js');

const DEFAULT_ROLES_CONFIG = {
  enabled: true,
  alertChannelId: null,
  protectedRoleIds: [], // رتب حساسة لا تُعدّل أو تُسحب إلا بصلاحية/استثناء
  autoCreate: {
    enabled: true,
    templates: [] // [{ key, name, color, hoist, mentionable }]
  },
  rules: {
    levelRoles: [],       // [{ level, roleId, stack }]
    activityRoles: [],    // [{ minMessages, minVoiceMinutes, roleId }]
    inviteRoles: [],      // [{ minInvites, roleId }]
    subscriptionRoles: {} // { [planKey]: roleId }
  },
  events: {
    activeEventRoles: [] // [{ id, name, roleId, expiresAt }]
  },
  interactive: {
    selfRoleIds: [],
    reactionRoles: [], // [{ messageId, emoji, roleId }]
    buttonRoles: [],   // [{ id, label, roleId, style }]
    selectMenus: []    // [{ id, placeholder, maxValues, options: [{ label, value, roleId, description }] }]
  },
  tempRoles: {} // { [guildId]: [{ userId, roleId, expiresAt }] }
};

class RolesSystem {
  constructor(dbAdapter, managementSystem) {
    this.db = dbAdapter;
    this.management = managementSystem;
  }

  // ==================== 1. الإعدادات وحماية التسلسل ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.roles || {};
    return {
      ...structuredClone(DEFAULT_ROLES_CONFIG),
      ...saved,
      autoCreate: { ...DEFAULT_ROLES_CONFIG.autoCreate, ...(saved.autoCreate || {}) },
      rules: {
        ...DEFAULT_ROLES_CONFIG.rules,
        ...(saved.rules || {}),
        subscriptionRoles: { ...(saved.rules?.subscriptionRoles || {}) }
      },
      events: { ...DEFAULT_ROLES_CONFIG.events, ...(saved.events || {}) },
      interactive: {
        ...DEFAULT_ROLES_CONFIG.interactive,
        ...(saved.interactive || {})
      },
      tempRoles: { ...(saved.tempRoles || {}) }
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.roles = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  checkHierarchy(guild, role, actorMember = null) {
    const botMember = guild.members.me;
    if (!botMember) return { ok: false, reason: 'BOT_MEMBER_MISSING' };
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
      return { ok: false, reason: 'BOT_MISSING_MANAGE_ROLES' };
    }
    if (role.managed) return { ok: false, reason: 'ROLE_MANAGED_BY_INTEGRATION' };
    if (role.position >= botMember.roles.highest.position) {
      return { ok: false, reason: 'ROLE_ABOVE_BOT' };
    }
    if (actorMember && actorMember.id !== guild.ownerId) {
      if (role.position >= actorMember.roles.highest.position) {
        return { ok: false, reason: 'ROLE_ABOVE_ACTOR' };
      }
    }
    return { ok: true };
  }

  isProtectedRole(config, roleId) {
    return Array.isArray(config.protectedRoleIds) && config.protectedRoleIds.includes(roleId);
  }

  // ==================== 2. إنشاء وحذف وإعطاء/سحب الرتب ====================
  async createRoleAuto(guild, { name, color = null, hoist = false, mentionable = false, permissions = null, reason = 'Auto role create', actorId = 'system' }) {
    const role = await guild.roles.create({
      name,
      color,
      hoist,
      mentionable,
      permissions,
      reason
    });

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'ROLE_CREATE',
      target: role.id,
      before: null,
      after: { name: role.name }
    });

    return role;
  }

  async deleteRoleByBot(guild, roleId, { actorId = 'system', reason = 'Role deleted by bot' } = {}) {
    const config = await this.getConfig(guild.id);
    if (this.isProtectedRole(config, roleId)) {
      return { ok: false, reason: 'ROLE_PROTECTED' };
    }

    const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
    if (!role) return { ok: false, reason: 'ROLE_NOT_FOUND' };

    const actorMember = actorId !== 'system' ? await guild.members.fetch(actorId).catch(() => null) : null;
    const check = this.checkHierarchy(guild, role, actorMember);
    if (!check.ok) return check;

    await role.delete(reason);
    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'ROLE_DELETE',
      target: roleId,
      before: { name: role.name },
      after: null
    });

    return { ok: true };
  }

  async grantRole(member, roleId, { actorId = 'system', reason = 'Role granted', bypassProtected = false } = {}) {
    const config = await this.getConfig(member.guild.id);
    if (this.isProtectedRole(config, roleId) && !bypassProtected) {
      return { ok: false, reason: 'ROLE_PROTECTED' };
    }

    const role = member.guild.roles.cache.get(roleId);
    if (!role) return { ok: false, reason: 'ROLE_NOT_FOUND' };

    const actorMember = actorId !== 'system' ? await member.guild.members.fetch(actorId).catch(() => null) : null;
    const check = this.checkHierarchy(member.guild, role, actorMember);
    if (!check.ok) return check;

    await member.roles.add(roleId, reason);
    await this._recordRoleChange(member.guild.id, member.id, actorId, 'ROLE_GRANT', roleId, reason);
    return { ok: true };
  }

  async revokeRole(member, roleId, { actorId = 'system', reason = 'Role revoked', bypassProtected = false } = {}) {
    const config = await this.getConfig(member.guild.id);
    if (this.isProtectedRole(config, roleId) && !bypassProtected) {
      return { ok: false, reason: 'ROLE_PROTECTED' };
    }

    const role = member.guild.roles.cache.get(roleId);
    if (!role) return { ok: false, reason: 'ROLE_NOT_FOUND' };

    const actorMember = actorId !== 'system' ? await member.guild.members.fetch(actorId).catch(() => null) : null;
    const check = this.checkHierarchy(member.guild, role, actorMember);
    if (!check.ok) return check;

    await member.roles.remove(roleId, reason);
    await this._recordRoleChange(member.guild.id, member.id, actorId, 'ROLE_REVOKE', roleId, reason);
    return { ok: true };
  }

  // ==================== 3. الرتب المؤقتة ورتب المناسبات ====================
  async grantTempRole(member, roleId, durationMs, { actorId = 'system', reason = 'Temporary role' } = {}) {
    const granted = await this.grantRole(member, roleId, { actorId, reason });
    if (!granted.ok) return granted;

    const expiresAt = Date.now() + durationMs;
    if (this.db?.saveTempRole) {
      await this.db.saveTempRole({ guildId: member.guild.id, userId: member.id, roleId, expiresAt });
    } else {
      const config = await this.getConfig(member.guild.id);
      const list = config.tempRoles[member.guild.id] || [];
      list.push({ userId: member.id, roleId, expiresAt });
      config.tempRoles[member.guild.id] = list;
      await this.saveConfig(member.guild.id, config);
    }

    return { ok: true, expiresAt };
  }

  async processExpiredTempRoles(client) {
    const now = Date.now();
    if (this.db?.getExpiredTempRoles) {
      const expired = await this.db.getExpiredTempRoles(now);
      for (const item of expired) {
        const guild = client.guilds.cache.get(item.guildId);
        const member = guild ? await guild.members.fetch(item.userId).catch(() => null) : null;
        if (member) await this.revokeRole(member, item.roleId, { actorId: 'system', reason: 'Temp role expired' });
        if (this.db.deleteTempRole) await this.db.deleteTempRole(item.id);
      }
    }
  }

  async grantEventRole(guild, eventId, { roleId, name, durationMs, actorId = 'system' }) {
    const config = await this.getConfig(guild.id);
    const expiresAt = durationMs ? Date.now() + durationMs : null;
    config.events.activeEventRoles.push({ id: eventId, name, roleId, expiresAt });
    await this.saveConfig(guild.id, config);

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'EVENT_ROLE_REGISTER',
      target: roleId,
      before: null,
      after: { eventId, name, expiresAt }
    });
    return { eventId, roleId, expiresAt };
  }

  // ==================== 4. الرتب التلقائية (مستوى، نشاط، دعوات، اشتراك) ====================
  async syncConditionalRoles(member, { level = 0, messages = 0, voiceMinutes = 0, invites = 0, subscriptionPlan = null } = {}) {
    const config = await this.getConfig(member.guild.id);
    if (!config.enabled) return [];
    const applied = [];

    // رتب المستوى
    const eligibleLevels = (config.rules.levelRoles || []).filter((r) => level >= r.level);
    if (eligibleLevels.length) {
      const targets = eligibleLevels.some((r) => r.stack === false)
        ? [eligibleLevels.sort((a, b) => b.level - a.level)[0]]
        : eligibleLevels;
      for (const item of targets) {
        const res = await this.grantRole(member, item.roleId, { actorId: 'system', reason: `Level ${level}` });
        if (res.ok) applied.push(item.roleId);
      }
    }

    // رتب النشاط
    for (const item of config.rules.activityRoles || []) {
      const msgOk = !item.minMessages || messages >= item.minMessages;
      const voiceOk = !item.minVoiceMinutes || voiceMinutes >= item.minVoiceMinutes;
      if (msgOk && voiceOk && item.roleId) {
        const res = await this.grantRole(member, item.roleId, { actorId: 'system', reason: 'Activity milestone' });
        if (res.ok) applied.push(item.roleId);
      }
    }

    // رتب الدعوات
    for (const item of config.rules.inviteRoles || []) {
      if (invites >= item.minInvites && item.roleId) {
        const res = await this.grantRole(member, item.roleId, { actorId: 'system', reason: `Invites ${invites}` });
        if (res.ok) applied.push(item.roleId);
      }
    }

    // رتب الاشتراك
    const subMap = config.rules.subscriptionRoles || {};
    for (const [planKey, roleId] of Object.entries(subMap)) {
      if (!roleId) continue;
      if (planKey === subscriptionPlan) {
        const res = await this.grantRole(member, roleId, { actorId: 'system', reason: `Subscription ${planKey}`, bypassProtected: true });
        if (res.ok) applied.push(roleId);
      } else if (member.roles.cache.has(roleId)) {
        await this.revokeRole(member, roleId, { actorId: 'system', reason: 'Subscription changed', bypassProtected: true });
      }
    }

    return applied;
  }

  // ==================== 5. الرتب التفاعلية (Self / Reaction / Button / Menu) ====================
  async toggleSelfRole(member, roleId) {
    const config = await this.getConfig(member.guild.id);
    if (!config.interactive.selfRoleIds?.includes(roleId)) {
      return { ok: false, reason: 'NOT_SELF_ROLE' };
    }
    if (member.roles.cache.has(roleId)) {
      await this.revokeRole(member, roleId, { actorId: member.id, reason: 'Self role removed' });
      return { ok: true, action: 'removed', roleId };
    }
    await this.grantRole(member, roleId, { actorId: member.id, reason: 'Self role added' });
    return { ok: true, action: 'added', roleId };
  }

  async handleReactionRole(guild, userId, messageId, emoji, add = true) {
    const config = await this.getConfig(guild.id);
    const rule = (config.interactive.reactionRoles || []).find(
      (r) => r.messageId === messageId && r.emoji === emoji
    );
    if (!rule) return { ok: false, reason: 'RULE_NOT_FOUND' };
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return { ok: false, reason: 'MEMBER_NOT_FOUND' };

    return add
      ? this.grantRole(member, rule.roleId, { actorId: userId, reason: 'Reaction role' })
      : this.revokeRole(member, rule.roleId, { actorId: userId, reason: 'Reaction role removed' });
  }

  buildRoleButtons(buttons = []) {
    const row = new ActionRowBuilder();
    for (const btn of buttons.slice(0, 5)) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`role_btn:${btn.id}`)
          .setLabel(btn.label)
          .setStyle(btn.style || ButtonStyle.Secondary)
      );
    }
    return row;
  }

  buildRoleSelectMenu(menuCfg) {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`role_menu:${menuCfg.id}`)
      .setPlaceholder(menuCfg.placeholder || 'اختر رتبك')
      .setMinValues(0)
      .setMaxValues(Math.min(menuCfg.maxValues || 1, (menuCfg.options || []).length || 1))
      .addOptions(
        (menuCfg.options || []).slice(0, 25).map((opt) => ({
          label: opt.label,
          value: opt.value,
          description: opt.description
        }))
      );
    return new ActionRowBuilder().addComponents(select);
  }

  // ==================== 6. مراقبة تغيير صلاحيات الرتب والسجل ====================
  async handleRoleUpdate(oldRole, newRole, actorId = 'unknown') {
    const guild = newRole.guild;
    const config = await this.getConfig(guild.id);

    const permsChanged = oldRole.permissions.bitfield !== newRole.permissions.bitfield;
    if (!permsChanged) return { changed: false };

    await this.management.recordAudit({
      guildId: guild.id,
      actorId,
      action: 'ROLE_PERMISSIONS_UPDATE',
      target: newRole.id,
      before: { permissions: oldRole.permissions.bitfield.toString() },
      after: { permissions: newRole.permissions.bitfield.toString() }
    });

    if (config.alertChannelId) {
      const ch = guild.channels.cache.get(config.alertChannelId);
      if (ch) {
        const embed = new EmbedBuilder()
          .setColor(0xf59e0b)
          .setTitle('تنبيه: تغيير صلاحيات رتبة')
          .addFields(
            { name: 'الرتبة', value: `<@&${newRole.id}>`, inline: true },
            { name: 'المنفذ', value: actorId !== 'unknown' ? `<@${actorId}>` : 'غير معروف', inline: true },
            {
              name: 'حماية رتبة مهمة',
              value: this.isProtectedRole(config, newRole.id) ? 'نعم (محمية)' : 'لا',
              inline: true
            }
          )
          .setTimestamp();
        await ch.send({ embeds: [embed] }).catch(() => null);
      }
    }

    return { changed: true };
  }

  async _recordRoleChange(guildId, userId, actorId, action, roleId, reason) {
    return this.management.recordAudit({
      guildId,
      actorId,
      action,
      target: userId,
      before: null,
      after: { roleId, reason }
    });
  }
}

module.exports = { RolesSystem, DEFAULT_ROLES_CONFIG };
