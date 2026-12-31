const {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');

const DEFAULT_CUSTOM_SYSTEMS_CONFIG = {
  enabled: true,
  defaultPrefix: '!',
  commands: [],        // [{ id, name, aliases, enabled, prefix, requiredRoleIds, allowedChannelIds, cooldownSec, conditions, response, embed, components }]
  autoMessages: [],    // [{ id, name, enabled, trigger, matchType: 'exact'|'includes'|'regex', channelIds, cooldownSec, response, embed, components }]
  components: {
    buttons: [],       // [{ id, customId, label, style, url, requiredRoleIds, action, response, embed }]
    selectMenus: [],   // [{ id, customId, placeholder, minValues, maxValues, options: [{ label, value, description, action, roleId, response }] }]
    modals: []         // [{ id, customId, title, fields: [{ customId, label, style: 'short'|'paragraph', required, placeholder, maxLength }], onSubmitAction }]
  },
  automations: []      // [{ id, name, enabled, event: 'memberJoin'|'memberLeave'|'messageCreate'|'voiceJoin'|'roleAdd', conditions, actions: [{ type, ... }] }]
};

class CustomSystemsSystem {
  constructor(dbAdapter, managementSystem, rolesSystem = null, loggingSystem = null) {
    this.db = dbAdapter;
    this.management = managementSystem;
    this.roles = rolesSystem;
    this.logging = loggingSystem;
    this.cooldowns = new Map(); // `${guildId}:${scope}:${id}:${userId}` -> expiresAt
  }

  // ==================== 1. الإعدادات والـ CRUD ====================
  async getConfig(guildId) {
    const guildConfig = await this.management.getConfig(guildId);
    const saved = guildConfig.systems?.customSystems || {};
    return {
      ...structuredClone(DEFAULT_CUSTOM_SYSTEMS_CONFIG),
      ...saved,
      commands: saved.commands || [],
      autoMessages: saved.autoMessages || [],
      components: {
        buttons: saved.components?.buttons || [],
        selectMenus: saved.components?.selectMenus || [],
        modals: saved.components?.modals || []
      },
      automations: saved.automations || []
    };
  }

  async saveConfig(guildId, nextConfig) {
    const guildConfig = await this.management.getConfig(guildId);
    guildConfig.systems.customSystems = nextConfig;
    return this.management.saveConfig(guildId, guildConfig);
  }

  async upsertCommand(guildId, commandDef, actorId = 'dashboard') {
    const config = await this.getConfig(guildId);
    const id = commandDef.id || `cmd_${Date.now()}`;
    const normalized = {
      id,
      name: String(commandDef.name).trim().toLowerCase(),
      aliases: (commandDef.aliases || []).map((a) => String(a).trim().toLowerCase()),
      enabled: commandDef.enabled ?? true,
      prefix: commandDef.prefix || null,
      requiredRoleIds: commandDef.requiredRoleIds || [],
      allowedChannelIds: commandDef.allowedChannelIds || [],
      cooldownSec: Number(commandDef.cooldownSec || 0),
      conditions: commandDef.conditions || {}, // { minAccountAgeDays, minMemberDays, requireArgs, matchRegex }
      response: commandDef.response || '',
      embed: commandDef.embed || null,
      components: commandDef.components || []
    };

    const idx = config.commands.findIndex((c) => c.id === id || c.name === normalized.name);
    if (idx >= 0) config.commands[idx] = normalized;
    else config.commands.push(normalized);

    await this.saveConfig(guildId, config);
    await this.management.recordAudit({
      guildId,
      actorId,
      action: 'CUSTOM_COMMAND_UPSERT',
      target: normalized.name,
      before: null,
      after: normalized
    });
    return normalized;
  }

  async upsertAutomation(guildId, rule, actorId = 'dashboard') {
    const config = await this.getConfig(guildId);
    const id = rule.id || `auto_${Date.now()}`;
    const normalized = {
      id,
      name: rule.name || id,
      enabled: rule.enabled ?? true,
      event: rule.event,
      conditions: rule.conditions || {},
      actions: rule.actions || []
    };

    const idx = config.automations.findIndex((a) => a.id === id);
    if (idx >= 0) config.automations[idx] = normalized;
    else config.automations.push(normalized);

    await this.saveConfig(guildId, config);
    return normalized;
  }

  // ==================== 2. المتغيرات والـ Embeds ====================
  renderVariables(template = '', ctx = {}) {
    const member = ctx.member || null;
    const user = member?.user || ctx.user || null;
    const guild = ctx.guild || member?.guild || null;
    const channel = ctx.channel || null;
    const highestRole = member?.roles?.highest || null;

    const vars = {
      user: user ? `<@${user.id}>` : '',
      userId: user?.id || '',
      username: user?.username || '',
      tag: user?.tag || '',
      role: highestRole ? `<@&${highestRole.id}>` : '',
      roleId: highestRole?.id || '',
      roleName: highestRole?.name || '',
      guild: guild?.name || '',
      guildId: guild?.id || '',
      memberCount: String(guild?.memberCount ?? ''),
      channel: channel ? `<#${channel.id}>` : '',
      channelId: channel?.id || '',
      args: ctx.argsText || '',
      ...(ctx.extraVars || {})
    };

    let output = String(template);
    for (const [key, value] of Object.entries(vars)) {
      output = output.replaceAll(`{${key}}`, value);
    }
    return output;
  }

  buildCustomEmbed(embedCfg, ctx = {}) {
    if (!embedCfg) return null;
    const embed = new EmbedBuilder();
    if (embedCfg.color) embed.setColor(embedCfg.color);
    if (embedCfg.title) embed.setTitle(this.renderVariables(embedCfg.title, ctx).slice(0, 256));
    if (embedCfg.description) embed.setDescription(this.renderVariables(embedCfg.description, ctx).slice(0, 4096));
    if (embedCfg.thumbnail) embed.setThumbnail(this.renderVariables(embedCfg.thumbnail, ctx));
    if (embedCfg.image) embed.setImage(this.renderVariables(embedCfg.image, ctx));
    if (embedCfg.footer) embed.setFooter({ text: this.renderVariables(embedCfg.footer, ctx).slice(0, 2048) });
    if (Array.isArray(embedCfg.fields) && embedCfg.fields.length) {
      embed.addFields(
        embedCfg.fields.slice(0, 25).map((f) => ({
          name: this.renderVariables(f.name, ctx).slice(0, 256),
          value: this.renderVariables(f.value, ctx).slice(0, 1024),
          inline: Boolean(f.inline)
        }))
      );
    }
    return embed;
  }

  // ==================== 3. بناء المكونات التفاعلية (أزرار / قوائم / نماذج) ====================
  buildButtonRow(buttonDefs = [], ctx = {}) {
    const row = new ActionRowBuilder();
    for (const def of buttonDefs.slice(0, 5)) {
      const btn = new ButtonBuilder().setLabel(this.renderVariables(def.label, ctx).slice(0, 80));
      if (def.url) {
        btn.setStyle(ButtonStyle.Link).setURL(this.renderVariables(def.url, ctx));
      } else {
        btn
          .setCustomId(def.customId || `cs_btn:${def.id}`)
          .setStyle(def.style || ButtonStyle.Primary);
      }
      row.addComponents(btn);
    }
    return row;
  }

  buildSelectMenuRow(menuDef, ctx = {}) {
    const menu = new StringSelectMenuBuilder()
      .setCustomId(menuDef.customId || `cs_menu:${menuDef.id}`)
      .setPlaceholder(this.renderVariables(menuDef.placeholder || 'اختر خياراً', ctx).slice(0, 150))
      .setMinValues(menuDef.minValues ?? 1)
      .setMaxValues(menuDef.maxValues ?? 1)
      .addOptions(
        (menuDef.options || []).slice(0, 25).map((opt) => ({
          label: this.renderVariables(opt.label, ctx).slice(0, 100),
          value: String(opt.value).slice(0, 100),
          description: opt.description ? this.renderVariables(opt.description, ctx).slice(0, 100) : undefined
        }))
      );
    return new ActionRowBuilder().addComponents(menu);
  }

  buildModal(modalDef, ctx = {}) {
    const modal = new ModalBuilder()
      .setCustomId(modalDef.customId || `cs_modal:${modalDef.id}`)
      .setTitle(this.renderVariables(modalDef.title || 'نموذج مخصص', ctx).slice(0, 45));

    const rows = (modalDef.fields || []).slice(0, 5).map((f) => {
      const input = new TextInputBuilder()
        .setCustomId(f.customId)
        .setLabel(this.renderVariables(f.label, ctx).slice(0, 45))
        .setStyle(f.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(f.required ?? true);

      if (f.placeholder) input.setPlaceholder(this.renderVariables(f.placeholder, ctx).slice(0, 100));
      if (f.maxLength) input.setMaxLength(Number(f.maxLength));
      return new ActionRowBuilder().addComponents(input);
    });

    modal.addComponents(...rows);
    return modal;
  }

  // ==================== 4. الشروط والـ Cooldown ====================
  _checkCooldown(guildId, scope, id, userId, cooldownSec) {
    if (!cooldownSec || cooldownSec <= 0) return { ok: true };
    const key = `${guildId}:${scope}:${id}:${userId}`;
    const now = Date.now();
    const expiresAt = this.cooldowns.get(key) || 0;
    if (expiresAt > now) {
      return { ok: false, reason: 'COOLDOWN', remainingMs: expiresAt - now };
    }
    this.cooldowns.set(key, now + cooldownSec * 1000);
    return { ok: true };
  }

  _checkConditions(def, message, args = []) {
    const member = message.member;
    const cond = def.conditions || {};

    if (Array.isArray(def.allowedChannelIds) && def.allowedChannelIds.length) {
      if (!def.allowedChannelIds.includes(message.channel.id)) {
        return { ok: false, reason: 'CHANNEL_NOT_ALLOWED' };
      }
    }

    if (Array.isArray(def.requiredRoleIds) && def.requiredRoleIds.length) {
      const hasRole = def.requiredRoleIds.some((roleId) => member?.roles?.cache?.has(roleId));
      if (!hasRole && !member?.permissions?.has('Administrator')) {
        return { ok: false, reason: 'MISSING_ROLE' };
      }
    }

    if (cond.requireArgs && args.length < Number(cond.requireArgs)) {
      return { ok: false, reason: 'MISSING_ARGS' };
    }

    if (cond.minAccountAgeDays && message.author) {
      const ageDays = (Date.now() - message.author.createdTimestamp) / 86400000;
      if (ageDays < Number(cond.minAccountAgeDays)) return { ok: false, reason: 'ACCOUNT_TOO_NEW' };
    }

    if (cond.minMemberDays && member?.joinedTimestamp) {
      const memberDays = (Date.now() - member.joinedTimestamp) / 86400000;
      if (memberDays < Number(cond.minMemberDays)) return { ok: false, reason: 'MEMBER_TOO_NEW' };
    }

    if (cond.matchRegex) {
      try {
        if (!new RegExp(cond.matchRegex, 'i').test(message.content || '')) {
          return { ok: false, reason: 'REGEX_MISMATCH' };
        }
      } catch {
        return { ok: false, reason: 'INVALID_REGEX' };
      }
    }

    return { ok: true };
  }

  // ==================== 5. تنفيذ الأوامر، الرسائل التلقائية، والأتمتة ====================
  async handleMessage(message, guildPrefix = null) {
    if (!message.guild || message.author?.bot) return { handled: false };
    const config = await this.getConfig(message.guild.id);
    if (!config.enabled) return { handled: false };

    const basePrefix = guildPrefix || config.defaultPrefix || '!';
    const content = (message.content || '').trim();

    // 1. الأوامر المخصصة
    for (const cmd of config.commands || []) {
      if (!cmd.enabled) continue;
      const prefix = cmd.prefix || basePrefix;
      if (!content.startsWith(prefix)) continue;

      const parts = content.slice(prefix.length).trim().split(/\s+/);
      const invoked = (parts.shift() || '').toLowerCase();
      const names = [cmd.name, ...(cmd.aliases || [])].map((n) => String(n).toLowerCase());
      if (!names.includes(invoked)) continue;

      const check = this._checkConditions(cmd, message, parts);
      if (!check.ok) return { handled: true, ok: false, reason: check.reason };

      const cd = this._checkCooldown(message.guild.id, 'cmd', cmd.id, message.author.id, cmd.cooldownSec);
      if (!cd.ok) return { handled: true, ok: false, reason: cd.reason, remainingMs: cd.remainingMs };

      const ctx = {
        guild: message.guild,
        channel: message.channel,
        member: message.member,
        user: message.author,
        argsText: parts.join(' ')
      };

      const payload = this._buildReplyPayload(cmd, ctx);
      await message.channel.send(payload).catch(() => null);
      return { handled: true, ok: true, commandId: cmd.id };
    }

    // 2. الرسائل التلقائية
    for (const rule of config.autoMessages || []) {
      if (!rule.enabled) continue;
      if (rule.channelIds?.length && !rule.channelIds.includes(message.channel.id)) continue;

      const matched = this._matchTrigger(content, rule.trigger, rule.matchType);
      if (!matched) continue;

      const cd = this._checkCooldown(message.guild.id, 'auto', rule.id, message.author.id, rule.cooldownSec);
      if (!cd.ok) continue;

      const ctx = { guild: message.guild, channel: message.channel, member: message.member, user: message.author };
      await message.channel.send(this._buildReplyPayload(rule, ctx)).catch(() => null);
    }

    // 3. Automations لحدث messageCreate
    await this.runAutomations(message.guild, 'messageCreate', {
      channel: message.channel,
      member: message.member,
      user: message.author,
      messageContent: content
    });

    return { handled: false };
  }

  _matchTrigger(text, trigger, matchType = 'includes') {
    if (!trigger) return false;
    if (matchType === 'exact') return text.toLowerCase() === String(trigger).toLowerCase();
    if (matchType === 'regex') {
      try {
        return new RegExp(trigger, 'i').test(text);
      } catch {
        return false;
      }
    }
    return text.toLowerCase().includes(String(trigger).toLowerCase());
  }

  _buildReplyPayload(def, ctx) {
    const payload = {};
    if (def.response) payload.content = this.renderVariables(def.response, ctx).slice(0, 2000);
    const embed = this.buildCustomEmbed(def.embed, ctx);
    if (embed) payload.embeds = [embed];
    if (Array.isArray(def.components) && def.components.length) {
      payload.components = [this.buildButtonRow(def.components, ctx)];
    }
    return payload;
  }

  async handleInteraction(interaction) {
    if (!interaction.guild) return false;
    const config = await this.getConfig(interaction.guild.id);
    if (!config.enabled) return false;

    const ctx = {
      guild: interaction.guild,
      channel: interaction.channel,
      member: interaction.member,
      user: interaction.user
    };

    if (interaction.isButton()) {
      const btn = (config.components.buttons || []).find((b) => b.customId === interaction.customId);
      if (!btn) return false;

      if (btn.requiredRoleIds?.length) {
        const ok = btn.requiredRoleIds.some((id) => interaction.member?.roles?.cache?.has(id));
        if (!ok) {
          await interaction.reply({ content: 'لا تملك الرتبة المطلوبة.', ephemeral: true }).catch(() => null);
          return true;
        }
      }

      if (btn.action?.type === 'open_modal' && btn.action.modalId) {
        const modalDef = (config.components.modals || []).find((m) => m.id === btn.action.modalId || m.customId === btn.action.modalId);
        if (modalDef) {
          await interaction.showModal(this.buildModal(modalDef, ctx)).catch(() => null);
          return true;
        }
      }

      await this._executeActionList(interaction.guild, btn.action ? [btn.action] : [], ctx);
      const payload = this._buildReplyPayload(btn, ctx);
      if (payload.content || payload.embeds?.length) {
        await interaction.reply({ ...payload, ephemeral: true }).catch(() => null);
      }
      return true;
    }

    if (interaction.isStringSelectMenu()) {
      const menu = (config.components.selectMenus || []).find((m) => m.customId === interaction.customId);
      if (!menu) return false;

      const selected = interaction.values || [];
      const matchedOpts = (menu.options || []).filter((o) => selected.includes(String(o.value)));
      for (const opt of matchedOpts) {
        await this._executeActionList(interaction.guild, opt.action ? [opt.action] : [], {
          ...ctx,
          extraVars: { selectedValue: opt.value, selectedLabel: opt.label }
        });
      }
      await interaction.reply({ content: `تم تسجيل اختيارك: ${selected.join(', ')}`, ephemeral: true }).catch(() => null);
      return true;
    }

    if (interaction.isModalSubmit()) {
      const modal = (config.components.modals || []).find((m) => m.customId === interaction.customId);
      if (!modal) return false;

      const values = {};
      for (const f of modal.fields || []) {
        values[f.customId] = interaction.fields.getTextInputValue(f.customId);
      }

      await this.db.saveCustomModalSubmission?.(interaction.guild.id, {
        id: `msub_${Date.now()}`,
        modalId: modal.id,
        userId: interaction.user.id,
        values,
        submittedAt: new Date().toISOString()
      });

      await this._executeActionList(interaction.guild, modal.onSubmitAction ? [modal.onSubmitAction] : [], {
        ...ctx,
        extraVars: values
      });
      await interaction.reply({ content: 'تم استلام نموذجك بنجاح.', ephemeral: true }).catch(() => null);
      return true;
    }

    return false;
  }

  async runAutomations(guild, eventName, ctx = {}) {
    const config = await this.getConfig(guild.id);
    if (!config.enabled) return;

    const rules = (config.automations || []).filter((r) => r.enabled && r.event === eventName);
    for (const rule of rules) {
      if (rule.conditions?.channelId && ctx.channel?.id !== rule.conditions.channelId) continue;
      await this._executeActionList(guild, rule.actions || [], { ...ctx, guild });
    }
  }

  async _executeActionList(guild, actions = [], ctx = {}) {
    for (const act of actions) {
      if (act.type === 'send_message' && act.channelId) {
        const ch = guild.channels.cache.get(act.channelId);
        if (ch?.isTextBased()) {
          await ch.send(this._buildReplyPayload(act, { ...ctx, channel: ch })).catch(() => null);
        }
      } else if (act.type === 'grant_role' && act.roleId && ctx.member) {
        if (this.roles) {
          await this.roles.grantRole(ctx.member, act.roleId, { actorId: 'custom_system', reason: 'Automation' }).catch(() => null);
        } else {
          await ctx.member.roles.add(act.roleId).catch(() => null);
        }
      } else if (act.type === 'dm_user' && ctx.user) {
        await ctx.user.send(this.renderVariables(act.response || '', ctx)).catch(() => null);
      } else if (act.type === 'log' && this.logging) {
        await this.logging.log(guild, 'adminActions', {
          executorId: ctx.user?.id || 'system',
          details: this.renderVariables(act.message || 'Custom automation executed', ctx)
        }).catch(() => null);
      }
    }
  }
}

module.exports = { CustomSystemsSystem, DEFAULT_CUSTOM_SYSTEMS_CONFIG };
